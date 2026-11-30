// api/routes/observatory-routes.js — HIVV-OBSERVATORY's machine surface.
//
// Mounted at /api/observatory. Plan: HIVV_OBSERVATORY_PLAN.md.
//
// WHAT THIS FILE IS
// The five capability doors — SEE · UNDERSTAND · PREDICT · IMPROVE ·
// CONTROL — plus the manifest that tells an agent how to ask them. The
// human page (/observatory/) and every AI agent read the SAME assembly
// code, so the two can never publish different numbers about one hive.
//
// WHY IT ASSEMBLES FROM LIBS, NOT BY HTTP SELF-FETCH
// A loopback request is an operator (proposal-routes.js:169 says so out
// loud). A door that fetched its own endpoints would quietly upgrade every
// public read into an admin read. So each source is called directly and
// then projected down to exactly what that source's PUBLIC view exposes.
//
// THE LAWS (HIVV_OBSERVATORY_PLAN.md §0)
//   law 6  GET only, assemble only. Nothing here can mutate anything.
//   law 8  a door never leaks MORE than the public doors it aggregates:
//          guard drops `worst` (node ids) exactly as ?view=public does,
//          incidents are COUNTS ONLY, memory/mind run with empty scopes.
//   law 9  per-source degradation — one dead source becomes a `sources`
//          entry and a null field, NEVER a 500. Partial truth beats none.
//   null   means no data. -1 from pendingCount() is an error, so it is
//          mapped to null — an error is not a measurement either.
//
// Local-first: every source below has been probed with pool === null and
// degrades honestly (guard → {ok:false,reason:'no database'}, memory/mind →
// empty local stores, pulse → file or 'absent').

const express = require('express');
const router = express.Router();

// Singletons. Their own routes call init(pool) at boot, so requiring them
// here yields the SAME initialized instance — no second pool, no drift.
const honeyRoutes = require('./honey-routes');
const honey = require('../lib/honey');
const guard = require('../lib/guard');
const mem = require('../lib/hivv-mem');
const mind = require('../lib/mind');
const proposal = require('../lib/proposal');
const policy = require('../lib/policy');
const pulse = require('../lib/hivv-pulse');
const telemetry = require('../lib/telemetry');

// The two that are NOT singletons: the roster and the router.
let orchestrator = null;
let aiRouter = null;
let keyScopesOf = null;
let pool = null;          // for the system-health probes (CENTER A)
const obsHealth = require('../lib/obs-health');
// keyScopes is resolved PER REQUEST, never cached: memory law 2 says a
// caller sees exactly what their verified scopes allow. Freezing scopes at
// boot would either show one visitor another's records or hide a
// signed-in user's own from them.
router.inject = (orch, rt, ks, pgPool) => {
  orchestrator = orch; aiRouter = rt; keyScopesOf = ks || null; pool = pgPool || null;
};

// The caller's verified scopes — [] for an anonymous visitor, which is
// precisely the public projection (never a widening: unverified headers are
// not consulted here).
async function _scopesOf(req) {
  if (typeof keyScopesOf !== 'function') return [];
  try { return (await keyScopesOf(req)) || []; } catch (_e) { return []; }
}

// ── per-IP limiter (mind-routes pattern) ───────────────────────────────────
// These doors fan out to several libs, so they get their own window rather
// than leaning on each source's limiter (we bypass the route-level ones by
// calling the libs directly).
const WINDOW_MS = 60 * 1000;
const READ_MAX = 60;
const hits = new Map();
function _limit(key, max) {
  const now = Date.now();
  const w = hits.get(key);
  if (!w || now - w.t > WINDOW_MS) { hits.set(key, { t: now, n: 1 }); return true; }
  w.n++;
  if (hits.size > 2000) {
    for (const [k, v] of hits) if (now - v.t > WINDOW_MS) hits.delete(k);
  }
  return w.n <= max;
}
// Returns a BOOLEAN. `return res.status(429).json(...)` returns the res
// OBJECT — truthy — so every `if (!_readDoor(...)) return;` would have
// fallen through and written headers a second time (ERR_HTTP_HEADERS_SENT,
// caught by tests/observatory.test.js). A helper that answers "may I
// proceed?" must answer with a boolean, never with a response object.
function _readDoor(req, res) {
  if (!_limit('obs:' + req.ip, READ_MAX)) {
    res.set('Retry-After', '60');
    res.status(429).json({ error: 'observatory read rate limit — 60/min' });
    return false;
  }
  return true;
}

// ── law 9: one dead source never 500s a door ───────────────────────────────
// Records health under `sources[name]` and returns the value, or null.
// A source that answers {ok:false,…} is ABSENT (it said so honestly) rather
// than degraded — the distinction is what lets a panel say "not installed"
// instead of "broken".
async function source(map, name, fn) {
  try {
    const v = await fn();
    if (v && typeof v === 'object' && v.ok === false) {
      map[name] = (v.reason || v.error) ? 'absent' : 'degraded';
      return v;
    }
    if (v === null || v === undefined) { map[name] = 'absent'; return null; }
    map[name] = 'ok';
    return v;
  } catch (e) {
    // A null pool throws a TypeError, not a domain error. That is "not
    // installed here", not "broken" — and a local-first box (no PostgreSQL)
    // must not wear a red badge for a configuration that is legal by law
    // (local-mode.md). Anything else really is degraded.
    const msg = String((e && e.message) || e);
    // Only the signatures a null pool actually produces. A bare 'undefined'
    // would swallow genuine bugs — those must stay 'degraded' and be seen.
    const noPool = /properties of null|pool is not|no database|database_unavailable|has not been injected/i.test(msg);
    map[name] = noPool ? 'absent' : 'degraded';
    return null;
  }
}

function _num(v, lo, hi, dflt) {
  const n = parseInt(v, 10);
  if (!Number.isFinite(n)) return dflt;
  return Math.max(lo, Math.min(hi, n));
}

// ── the coarse roster (law 8: an explicit allow-list, not a passthrough) ───
// /api/control/nodes publishes more than an observatory glance needs. This
// is a projection: node identity + liveness + geography + model count, and
// NOTHING else — no ip, no lan_ip, no metrics, no gpus, no credentials.
function rosterCoarse() {
  if (!orchestrator || !orchestrator.nodes) return null;
  const isLive = typeof orchestrator.isLive === 'function'
    ? (n) => orchestrator.isLive(n)
    : (n) => n.status !== 'offline';
  return Array.from(orchestrator.nodes.values()).map((n) => ({
    node_id: n.node_id,
    name: n.name,
    status: isLive(n) ? 'online' : 'offline',
    city: (n.location && n.location.city) || null,
    country_code: (n.location && n.location.country_code) || null,
    models: Array.isArray(n.local_models) ? n.local_models.length : 0,
    volunteer: n.volunteer === true || (n.volunteer && n.volunteer.on === true),
  }));
}

// ══════════════════════════════════════════════════════════════════════════
// MANIFEST — the contract. An agent reads this once and knows how to ask.
// ══════════════════════════════════════════════════════════════════════════
const CAPABILITIES = [
  {
    id: 'see', question: 'what is happening?', icon: '👁',
    door: 'GET /api/observatory/see?hours=24',
    params: { hours: '1…336 — the traffic window (default 24)' },
    interval_s: 60,
    answers: ['vitals', 'traffic', 'roster', 'contribution'],
    sources: ['/api/hivv/stats (shared _buildStats)', '/api/hive/timeline (shared buildTimeline)', 'orchestrator roster (coarse)', '/api/hive/{leaderboard,goal,events} (shared)'],
  },
  {
    id: 'understand', question: 'why, and what does it affect?', icon: '🧩',
    door: 'GET /api/observatory/understand',
    params: {},
    interval_s: 120,
    answers: ['trust', 'knowledge', 'routing'],
    sources: ['/api/guard/overview?view=public', '/api/memory/stats (anonymous)', '/api/mind/cards (public)', '/api/capabilities/route/dry-run'],
  },
  {
    id: 'predict', question: 'what is coming?', icon: '🔮',
    door: 'GET /api/observatory/predict?horizon=24',
    params: { horizon: 'forecast hours (default 24)' },
    interval_s: 300,
    answers: ['status', 'forecast', 'schedule'],
    sources: ['/api/pulse/status', '/api/pulse/forecast', '/api/pulse/schedule'],
  },
  {
    id: 'improve', question: 'what should change, and what already is?', icon: '🛠',
    door: 'GET /api/observatory/improve',
    params: {},
    interval_s: 120,
    answers: ['proposals', 'attention'],
    sources: ['/api/proposals/stats (non-red-team)', '/api/telemetry/slo', '/api/guard/overview?view=public', 'incident counts (aggregate only)'],
  },
  {
    id: 'system', question: 'is HIVV healthy, fast, reliable and functioning correctly?', icon: '🩺',
    door: 'GET /api/observatory/system',
    params: {},
    interval_s: 30,
    answers: ['health'],
    sources: ['the component registry + probes (api/lib/obs-health.js)',
              '/api/health (database)', '/api/health/redis', 'os metrics'],
    law: 'unknown is never healthy — no signal means no signal, not wellbeing',
  },
  {
    id: 'control', question: 'what may I do, and where?', icon: '🎛',
    door: 'GET /api/observatory/control',
    params: {},
    interval_s: 120,
    answers: ['policy', 'audit', 'actions'],
    sources: ['/api/policy/ (defaults)', '/api/policy/stats', '/api/policy/audit/verify', 'a static deep-link inventory'],
  },
];

router.get('/manifest', (req, res) => {
  // Limited like every other door: the manifest is the discovery doc, but
  // "free to flood" is not a property any endpoint here should have.
  if (!_readDoor(req, res)) return;
  res.set('Cache-Control', 'public, max-age=60');
  res.json({
    ok: true,
    name: 'HIVV-OBSERVATORY',
    page: '/observatory/',
    law: 'read-only · every number measured · null means no data, never 0 · '
      + 'a door never leaks more than the public doors it aggregates',
    capabilities: CAPABILITIES,
    ts: Date.now(),
  });
});

// ══════════════════════════════════════════════════════════════════════════
// 1 · SEE — what is happening?
// ══════════════════════════════════════════════════════════════════════════
router.get('/see', async (req, res) => {
  if (!_readDoor(req, res)) return;
  const sources = {};
  const hours = _num(req.query.hours, 1, 336, 24);

  // Both of these are the SAME functions /api/hivv/stats and
  // /api/hive/timeline serve — one assembly, two consumers.
  // buildStatsCached, not _buildStats: the /api/hivv/stats door caches for
  // 10s and the page binds to it via hivv-live. Reading through the same
  // cache keeps the two surfaces on one number.
  const vitals = await source(sources, 'vitals', () => honeyRoutes.buildStatsCached());
  const traffic = await source(sources, 'traffic', () => honeyRoutes.buildTimeline(hours));
  const roster = await source(sources, 'roster', async () => rosterCoarse());

  // Contribution sits under SEE (HIVV_OBSERVATORY_PLAN §4): who is carrying
  // the hive right now IS part of what is happening.
  const contribution = {};
  contribution.leaderboard = await source(sources, 'leaderboard', async () => {
    const rows = await honey.leaderboard({ window: 'week', limit: 10 });
    return { ok: true, bees: rows };
  });
  contribution.goal = await source(sources, 'goal', () => honey.hiveGoal());
  contribution.events = await source(sources, 'events', () => honeyRoutes.buildEvents());

  res.set('Cache-Control', 'public, max-age=10');
  res.json({
    ok: true, capability: 'see', hours,
    vitals, traffic, roster, contribution, sources, ts: Date.now(),
  });
});

// ══════════════════════════════════════════════════════════════════════════
// 2 · UNDERSTAND — why, and what does it affect?
// ══════════════════════════════════════════════════════════════════════════
router.get('/understand', async (req, res) => {
  if (!_readDoor(req, res)) return;
  const sources = {};
  // Resolved here, not at boot — see _scopesOf. Empty for a stranger, which
  // is exactly what /api/memory/stats would hand that same stranger.
  const scopes = await _scopesOf(req);

  // guard's PUBLIC projection: bands + counts + the law, and NO `worst`
  // (node ids). This mirrors /api/guard/overview?view=public field for
  // field — law 8.
  const trust = await source(sources, 'trust', async () => {
    const d = await guard.overview();
    if (!d || d.ok === false) return d || null;
    return { ok: true, bands: d.bands, active_signals: d.active_signals, law: d.law };
  });

  // memory/mind with EMPTY scopes = the anonymous projection, which is
  // exactly what an unauthenticated visitor to their own doors receives.
  const knowledge = {};
  knowledge.memory = await source(sources, 'memory', () => mem.stats({ scopes, admin: false }));
  knowledge.cards = await source(sources, 'cards', async () => {
    const d = await mind.list({ scopes, admin: false, limit: 8 });
    return { cards: (d && d.cards) || [], count: d ? d.cards.length : 0, identified: d ? d.identified : false };
  });
  knowledge.topics = await source(sources, 'topics', () => mind.topics({ scopes, admin: false, days: 30, limit: 12 }));
  knowledge.emerging = await source(sources, 'emerging', () => mind.emerging({ scopes, admin: false, days: 30, limit: 8 }));

  // routing explainability — the 11 factors, unauthenticated keyScopes,
  // which is what /api/capabilities/route/dry-run already returns to any
  // anonymous caller. `absent` when the router is not injected.
  const routing = await source(sources, 'routing', async () => {
    if (!aiRouter || typeof aiRouter.routePreview !== 'function') {
      return { ok: false, reason: 'router not injected' };
    }
    const p = await aiRouter.routePreview({
      capability: 'reasoning', mode: 'balanced', keyScopes: [],
    });
    return {
      ok: true, capability: p.capability, mode: p.mode, policy: p.policy,
      routing: p.routing, guard: p.guard, order: p.order,
      candidates: (p.transports && p.transports.direct) || [],
      relay: (p.transports && p.transports.relay) || [],
      cloud: (p.transports && p.transports.cloud) || [],
      ts: p.ts,
    };
  });

  res.set('Cache-Control', 'public, max-age=15');
  res.json({
    ok: true, capability: 'understand',
    trust, knowledge, routing, sources, ts: Date.now(),
  });
});

// ══════════════════════════════════════════════════════════════════════════
// 3 · PREDICT — what is coming?
// ══════════════════════════════════════════════════════════════════════════
router.get('/predict', async (req, res) => {
  if (!_readDoor(req, res)) return;
  const sources = {};
  const horizon = _num(req.query.horizon, 1, 336, 24);

  // Pulse refuses honestly when the dated forecast has expired — that
  // refusal IS the answer, so it passes through untouched (law 9: an
  // honest refusal is not a failure).
  const status = await source(sources, 'status', async () => ({ ok: true, ...pulse.state() }));
  const forecast = await source(sources, 'forecast', async () => {
    const f = pulse.forecast({ horizon });
    return f && f.valid ? { ok: true, ...f } : { ok: false, ...(f || {}) };
  });
  const schedule = await source(sources, 'schedule', async () => {
    const s = pulse.schedule({ horizon, duration_min: 60, top: 3 });
    return { ok: !!(s && s.ok), ...(s || {}) };
  });

  res.set('Cache-Control', 'public, max-age=60');
  res.json({ ok: true, capability: 'predict', horizon, status, forecast, schedule, sources, ts: Date.now() });
});

// ══════════════════════════════════════════════════════════════════════════
// 4 · IMPROVE — what should change, and what already is?
// ══════════════════════════════════════════════════════════════════════════
// Incident COUNTS ONLY. /api/control/incidents/summary publishes node ips
// and heartbeat ages; none of that belongs on a public page, so this
// aggregates to (type, severity) and stops — law 8.
function incidentCounts() {
  let pool = null;
  try { pool = require('../server').pool; } catch (_e) { pool = null; }
  if (!pool) return Promise.resolve({ ok: false, reason: 'no database' });
  return pool.query(
    `SELECT incident_type, severity, COUNT(*)::int AS n
       FROM hivv_incidents WHERE state IN ('active','investigating')
      GROUP BY incident_type, severity ORDER BY n DESC`)
    .then((r) => ({ ok: true, by_type: r.rows, total: r.rows.reduce((s, x) => s + x.n, 0) }))
    .catch(() => ({ ok: false, reason: 'incidents unavailable' }));
}

router.get('/improve', async (req, res) => {
  if (!_readDoor(req, res)) return;
  const sources = {};

  // The SAME population /api/proposals/stats publishes: hostile-testing
  // rows recorded but never counted, or the two doors disagree about how
  // many proposals exist.
  const proposals = await source(sources, 'proposals', async () => {
    const wantRedTeam = req.query.red_team === '1' || req.query.red_team === 'true';
    const all = proposal.list({ limit: 500 }).filter((p) => wantRedTeam || !p.red_team);
    const counts = {};
    for (const p of all) counts[p.state] = (counts[p.state] || 0) + 1;
    return {
      ok: true, counts, total: all.length,
      red_team_excluded: wantRedTeam ? 0
        : proposal.list({ limit: 500 }).filter((p) => p.red_team).length,
      gates: proposal.GATE_ORDER,
      open: all.filter((p) => p.state !== 'merged' && p.state !== 'rejected')
        .slice(0, 10)
        .map((p) => ({ id: p.id, state: p.state, title: p.title, gates_passed: p.gates_passed })),
    };
  });

  const attention = {};
  attention.slo = await source(sources, 'slo', async () => {
    const rows = telemetry.slo() || [];
    return {
      ok: true, slo: rows,
      breaching: rows.filter((s) => s.status === 'breach').length,
      unknown: rows.filter((s) => s.status === 'unknown').length,
    };
  });
  attention.signals = await source(sources, 'signals', async () => {
    const d = await guard.overview();
    if (!d || d.ok === false) return d || null;
    // counts by kind+severity only — the public projection, no node ids
    return { ok: true, active_signals: d.active_signals, law: d.law };
  });
  attention.incidents = await source(sources, 'incidents', incidentCounts);

  res.set('Cache-Control', 'public, max-age=15');
  res.json({ ok: true, capability: 'improve', proposals, attention, sources, ts: Date.now() });
});

// ══════════════════════════════════════════════════════════════════════════
// 5 · CONTROL — what may I do, and where?
// ══════════════════════════════════════════════════════════════════════════
// READ-ONLY (law 6). This door is an INVENTORY of the actions an authorized
// human may take and WHERE each one lives. It performs none of them, and it
// hands back no credential, no token and no grant id that could be replayed.
// Every source below is already a public door (/api/policy/,
// /api/policy/stats, /api/policy/audit/verify — none carry auth).
const ACTIONS = [
  { id: 'approve', label: 'Answer a MAYBE', href: '/command-center.html#policy',
    requires: 'policy grant approval', why: 'a pending grant blocks the request that asked for it',
    cli: 'hivv approve <grant>' },
  { id: 'proposals', label: 'Review a change to the source', href: '/proposals/',
    requires: 'human signature on protected paths', why: 'G4 needs a reviewer who is not the author',
    cli: 'hivv propose' },
  { id: 'incidents', label: 'Resolve or dismiss an incident', href: '/command-center.html#health',
    requires: 'operator', why: 'an open incident keeps a bee flagged',
    cli: 'hivv incidents resolve <id>' },
  { id: 'signals', label: 'Dismiss a false-positive signal', href: '/command-center.html#guard',
    requires: 'operator', why: 'trust recovers the moment a signal is dismissed',
    cli: 'hivv guard dismiss <id>' },
  { id: 'route', label: 'See why a bee would answer', href: '/command-center.html#route',
    requires: 'none', why: 'the 11 factors, scored, before anything runs',
    cli: 'hivv route' },
  { id: 'policy', label: 'Read the policy defaults and audit chain', href: '/security/',
    requires: 'none', why: 'what the gate will say before you ask it',
    cli: 'hivv policy' },
  { id: 'volunteer', label: 'Offer or withdraw this box', href: '/connect.html',
    requires: 'node owner', why: 'capacity the hive can see is capacity it can use',
    cli: 'hivv volunteer on|off' },
];

router.get('/control', async (req, res) => {
  if (!_readDoor(req, res)) return;
  const sources = {};

  const policyDefaults = await source(sources, 'defaults', async () => {
    const d = await policy.defaults();
    return { ok: true, capabilities: d };
  });

  const stats = await source(sources, 'stats', async () => {
    const st = policy.stats() || {};
    const pending = await policy.pendingCount();
    // -1 is pendingCount()'s error sentinel. An error is not a measurement,
    // so it becomes null — never -1, never 0 (law: null = no data).
    return {
      ok: true, allow: st.allow, ask: st.ask, deny: st.deny,
      fast_allow: st.fast_allow, pending: (pending === -1 || pending == null) ? null : pending,
    };
  });

  const audit = await source(sources, 'audit', () => policy.verifyChain());

  res.set('Cache-Control', 'public, max-age=15');
  res.json({
    ok: true, capability: 'control', read_only: true,
    policy: policyDefaults, stats, audit,
    actions: ACTIONS,
    note: 'this door performs nothing — every action below happens where it is linked, by someone authorized to take it',
    sources, ts: Date.now(),
  });
});

// ══════════════════════════════════════════════════════════════════════════
// 6 · SYSTEM — is HIVV healthy? (CENTER A, plan §8 phase 2)
// ══════════════════════════════════════════════════════════════════════════
// The operational heart. Every component of the live map — host, database,
// redis, gateway, chat/tools/tasks, router/toolkit/queue, orchestrator,
// bees — with a five-state verdict: healthy · degraded · failed · unknown ·
// maintenance.
//
// THE LAW it exists to keep: **unknown is never presented as healthy.** A
// component with no probe reports unknown and says why; a component whose
// probe threw reports unknown; a component resting on a FAILED dependency
// cannot claim healthy. Absence of a signal is not a signal of wellbeing —
// the same rule as null ≠ 0, applied to health.
router.get('/system', async (req, res) => {
  if (!_readDoor(req, res)) return;
  const sources = {};
  const health = await source(sources, 'health', () =>
    obsHealth.evaluate({ pool, router: aiRouter, orchestrator }));

  res.set('Cache-Control', 'public, max-age=10');
  res.json({
    ok: true,
    capability: 'system',
    question: 'is HIVV healthy, fast, reliable and functioning correctly?',
    health,
    sources,
    ts: Date.now(),
  });
});

// ── an unknown door lists the real ones (a 404 an agent can act on) ────────
router.use((req, res) => {
  res.status(404).json({
    ok: false,
    error: 'unknown observatory door',
    doors: ['/manifest', ...CAPABILITIES.map((c) => c.door.replace('GET ', '').split('?')[0])],
  });
});

module.exports = router;
