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
// MEASURE's four measuring sticks — all stateful singletons, so requiring
// them HERE yields the same instances their own routes initialize (no
// second pool, no drift), exactly like honey/guard above.
const perf = require('../lib/perf');
const provenance = require('../lib/request-provenance');
const relay = require('../lib/relay');
const { RateLimiter } = require('../lib/rate-limiter');

// The two that are NOT singletons: the roster and the router.
let orchestrator = null;
let aiRouter = null;
let keyScopesOf = null;
let pool = null;          // for the system-health probes (CENTER A)
const obsHealth = require('../lib/obs-health');
// PRIVACY (A9.5): the same resolvers the router and the installer enforce —
// assembled HERE rather than by HTTP self-fetching /api/privacy/*, because a
// loopback request is an operator (proposal-routes.js:169) and a self-fetching
// door would silently turn a public read into an admin read.
const privacyMode = require('../lib/privacy-mode');
const egressPolicy = require('../lib/egress-policy');
// C9 — encryption status + key expiry. secret-store reports WHERE keys
// actually live (S1: never claim a store that isn't holding the key);
// identity reports the signing key's public half + the freshness window.
const secretStore = require('../lib/crypto/secret-store');
const identity = require('../lib/identity');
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
    id: 'measure', question: 'how fast, how much, and how reliably?', icon: '📊',
    door: 'GET /api/observatory/measure',
    params: { days: '1…365 — the provenance window (default 7)' },
    interval_s: 60,
    answers: ['latency', 'ttft', 'throughput', 'tokens', 'errors',
              'usage', 'quota', 'models', 'reliability'],
    sources: ['telemetry histograms + error taxonomy (in-process)',
              'request provenance stats (windowed, durable)',
              'perf EWMA snapshot (hivv_model_perf)',
              'honey stats (usage today + bridge allowance)',
              'rate-limiter DEFAULT_LIMITS + the quota429 counter',
              'circuit breakers + relay job counters'],
    law: 'two windows, always named — in-process counters reset on restart, provenance rows do not',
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
    id: 'privacy', question: 'may anything leave this box?', icon: '🔒',
    door: 'GET /api/observatory/privacy',
    params: {},
    interval_s: 60,
    answers: ['verdict', 'gates', 'destinations', 'blocked', 'mesh'],
    sources: ['privacy-mode.status() (the contract)', 'egress-policy (the classifier)',
              'egress-policy.blockedAttempts() (locally recorded)', 'the bound socket'],
    law: 'assembled from libs, never by HTTP self-fetch — and a gate that is '
      + 'claimed but not wired reports itself as unwired, never as PASS',
  },
  {
    id: 'crypto', question: 'is our data actually protected?', icon: '🔑',
    door: 'GET /api/observatory/crypto',
    params: {},
    interval_s: 300,
    answers: ['keystore', 'protection', 'algorithms', 'rotation', 'expiry'],
    sources: ['secret-store.which() (the honest backend)',
              'secret-store.meta() (per-key provenance, aggregated)',
              'identity.hubKeyInfo() (public half only)',
              'job-envelope + key-exchange constants'],
    law: 'reports the BACKEND and counts, never key names, paths or material — '
      + 'and a key that fell back to the file floor is counted, not hidden',
  },
  {
    id: 'network', question: 'what is happening across the independent homes?', icon: '🌐',
    door: 'GET /api/observatory/network',
    params: {},
    interval_s: 30,
    answers: ['homes', 'peers', 'edges'],
    sources: ['orchestrator roster', 'bridge registry', 'proposal co-review + live job pairs'],
    law: 'exists != reachable != willing — three states, never one green dot',
  },
  {
    id: 'code', question: 'what is being built, by whom, and is it proven yet?', icon: '🧬',
    door: 'GET /api/observatory/code',
    params: {},
    interval_s: 60,
    answers: ['proposals', 'repo', 'file_claims'],
    sources: ['proposal funnel (gates: study/authorize/test/approve/merge)', '.git/HEAD'],
    law: 'gates are evidence, not a badge — file claims are null, never a guessed zero',
  },
  {
    id: 'workflow', question: 'how is work moving through the system?', icon: '⚙️',
    door: 'GET /api/observatory/workflow',
    params: {},
    interval_s: 30,
    answers: ['queue', 'router', 'tools', 'traces'],
    sources: ['task-queue stats', 'router endpoints', 'toolkit catalog', 'telemetry traces'],
  },
  {
    id: 'governance', question: 'who may do what, and what does the audit say?', icon: '⚖️',
    door: 'GET /api/observatory/governance',
    params: {},
    interval_s: 60,
    answers: ['policy', 'audit', 'trust', 'delegations'],
    sources: ['policy defaults + stats', 'audit chain verify', 'guard public projection'],
    law: 'trust is intelligence, never authorization — the policy gate is the only door',
  },
  {
    id: 'intelligence', question: 'what does it know, and what has it learned?', icon: '🧠',
    door: 'GET /api/observatory/intelligence',
    params: {},
    interval_s: 120,
    answers: ['memory', 'knowledge', 'models'],
    sources: ['hivv-mem stats', 'MIND cards + topics', 'HIVV-NET + HIVV-PULSE state'],
    law: 'absent is a state with a reason, never a zero',
  },
  {
    id: 'models', question: 'how well does each intelligent component actually perform?', icon: '🧬',
    door: 'GET /api/observatory/models',
    params: { days: '1…365 — the evaluation window (default 14)' },
    interval_s: 300,
    answers: ['rows', 'sources'],
    sources: ['HIVV-NET state + serving quality', 'MATCH settleStats', 'GUARD dismissStats',
              'MEMORY stats (feedback + health)', 'PULSE state + realized backtest',
              'provenance routeOutcomes', 'proposal funnel stats', 'telemetry percentiles'],
    law: 'predictions inform, never authorize — policy.gate() reads none of this',
  },
  {
    id: 'recommendations', question: 'what should change, and what is already in flight?', icon: '💡',
    door: 'GET /api/observatory/recommendations',
    params: {},
    interval_s: 60,
    answers: ['advice', 'in_flight'],
    sources: ['telemetry SLOs', 'guard signals', 'policy pending',
              'pulse schedule + freshness', 'roster liveness', 'latency histograms'],
    law: 'advisory only — evidence and a deep link, never a verdict, never an action',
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

  // What SHOULD change — the phase-8 advisory half, read through the same
  // function /recommendations uses so the two doors can never disagree.
  const advice = await source(sources, 'advice',
    () => require('../lib/obs-advice').advise({ orchestrator }));

  // K3.3 — THE CORRELATION PASS. Five findings that describe one incident
  // are ONE story with its evidence, not five alerts. Pure function over the
  // advice findings (they are computed fresh, so their window is THIS
  // moment); groups cite shared ids / same component / dependency paths —
  // similarity alone never merges (obs-correlate law).
  let groups = null;
  try {
    const { correlate } = require('../lib/obs-correlate');
    const obsDeps = require('../lib/obs-deps');
    if (advice && advice.ok && Array.isArray(advice.findings) && advice.findings.length) {
      const now = Date.now();
      const items = advice.findings.map((f) => Object.assign({}, f, {
        component: obsDeps.componentOfFinding(f),
        ts: now,
      }));
      const c = correlate(items);
      groups = {
        groups: c.groups,
        ungrouped_count: c.ungrouped.length,
        total_findings: items.length,
        law: c.law,
      };
    } else {
      groups = { groups: [], ungrouped_count: 0, total_findings: 0,
                 law: 'no findings to correlate' };
    }
  } catch (e) {
    // Correlation is an EXPLANATION layer — its failure must never take
    // the attention list down with it.
    groups = { groups: [], ungrouped_count: null, total_findings: null,
               error: e.message };
  }

  res.set('Cache-Control', 'public, max-age=15');
  res.json({ ok: true, capability: 'improve', proposals, attention, advice,
             groups, sources, ts: Date.now() });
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


// ══════════════════════════════════════════════════════════════════════════
// 7 · NETWORK — what is happening across the independent homes?
//    (CENTER B, plan §8 phase 3 + phase 9 federation)
// ══════════════════════════════════════════════════════════════════════════
//
// THE THREE STATES THAT MUST NEVER BE CONFLATED:
//   exists      — it is registered somewhere
//   reachable   — it is answering right now
//   willing     — it is ALSO willing AND authorized to take work
// A home can be online but unavailable for new tasks, or reachable but not
// trusted for a particular operation. Collapsing these into one green dot
// is the lie this door exists to prevent: each is its own boolean, and a
// node counts as "willing" only when ALL THREE hold.
async function networkStates() {
  const nodes = (orchestrator && orchestrator.nodes)
    ? Array.from(orchestrator.nodes.values()) : [];
  const isLive = (orchestrator && typeof orchestrator.isLive === 'function')
    ? (n) => orchestrator.isLive(n) : (n) => n.status !== 'offline';
  return nodes.map((n) => {
    const exists = true;                                   // it is in the roster
    const reachable = Boolean(isLive(n));
    const volunteer = n.volunteer === true || (n.volunteer && n.volunteer.on === true);
    const quarantined = Boolean(n.quarantined);
    // willing = alive AND offering AND not isolated. The policy gate still
    // decides any particular request — this is CAPACITY, never a grant.
    const willing = reachable && volunteer && !quarantined;
    return {
      node_id: n.node_id, name: n.name,
      exists, reachable, willing,
      volunteer, quarantined,
      state: willing ? 'willing' : (reachable ? 'reachable' : 'exists'),
      city: (n.location && n.location.city) || null,
      country_code: (n.location && n.location.country_code) || null,
      models: Array.isArray(n.local_models) ? n.local_models.length : 0,
      last_heartbeat_age_s: n.last_heartbeat
        ? Math.round((Date.now() - n.last_heartbeat) / 1000) : null,
      trust: (n.trust == null ? null : n.trust),
    };
  });
}

// summarisePeerState() in bridge-routes counts whatever shape the remote
// publishes, so a peer's pulse arrives in MORE THAN ONE vocabulary:
//   model_reports  -> { models, server_rows, online_rows }   (kwaai)
//   total/online   -> { declared_total, declared_online }
//   nodes[]        -> { declared_total, declared_online }
// Reading only one of them made every peer look unsampled while the data
// sat in the other. This is the single place that translation happens.
function peerFederation(p) {
  if (!p || typeof p !== 'object') {
    return { pulse: null, declared_online: null, declared_total: null,
             models: null, pulse_age_ms: null };
  }
  const online = p.declared_online != null ? p.declared_online
    : (p.online_rows != null ? p.online_rows : null);
  const total = p.declared_total != null ? p.declared_total
    : (p.server_rows != null ? p.server_rows : null);
  return {
    pulse: p,
    declared_online: online,
    declared_total: total,
    models: p.models != null ? p.models : null,
    pulse_age_ms: p.ts ? Date.now() - p.ts : null,
  };
}
router._peerFederation = peerFederation;   // exported for the tests

router.get('/network', async (req, res) => {
  if (!_readDoor(req, res)) return;
  const sources = {};

  const homes = await source(sources, 'homes', async () => {
    const nodes = await networkStates();
    const counts = {
      exists: nodes.length,
      reachable: nodes.filter((n) => n.reachable).length,
      willing: nodes.filter((n) => n.willing).length,
    };
    return { ok: true, nodes, counts,
      law: 'exists != reachable != willing — three states, never one green dot' };
  });

  // Peer hives from the bridge registry. Latency and allowance are the
  // reachability signal; a bridge checked within the hour counts reachable.
  const peers = await source(sources, 'peers', async () => {
    if (!pool) return { ok: false, reason: 'no database' };
    const { rows } = await pool.query(
      "SELECT remote_hive, remote_url, protocol, latency_ms, allowance_percent, last_check_at " +
      "FROM hivv_bridges WHERE scope='hive' AND status='verified' ORDER BY remote_hive");
    // The peer PULSE is the federation half: bridge-routes samples each
    // peer's published state endpoint off the request path, so this is what
    // tells us how many nodes that hive actually has ONLINE right now.
    // Without it a peer reads as reachable and willing while its fleet is
    // invisible — half the distinction missing.
    let pulse = {};
    try {
      const br = require('./bridge-routes');
      const snap = typeof br.peerPulseSnapshot === 'function'
        ? br.peerPulseSnapshot() : null;
      pulse = (snap && snap.byHive) || {};
    } catch (_e) { pulse = {}; }   // bridge not loaded → no pulse, not an error

    return { ok: true, peers: rows.map((r) => {
      const p = pulse[r.remote_hive] || null;
      return {
        remote_hive: r.remote_hive, protocol: r.protocol,
        latency_ms: r.latency_ms, allowance_percent: r.allowance_percent,
        exists: true,
        reachable: r.last_check_at != null
          && (Date.now() - new Date(r.last_check_at).getTime()) < 3600000,
        willing: r.allowance_percent != null && Number(r.allowance_percent) > 0,
        age_ms: r.last_check_at ? Date.now() - new Date(r.last_check_at).getTime() : null,
        // FEDERATION: what that hive reports about itself, in whichever
        // vocabulary it published (see peerFederation above). null = not
        // sampled yet — never a zero: "unknown" and "no nodes" differ.
        ...peerFederation(p),
      };
    }) };
  });

  // Real bee-to-bee edges: proposal co-review plus live job pairs. The
  // demo-only hivv_relationships table is deliberately NOT read — it holds
  // 13 is_demo rows and would fake a social graph that does not exist.
  const edges = await source(sources, 'edges', async () => {
    if (!pool) return { ok: false, reason: 'no database' };
    const m = new Map();
    const bump = (a, b, f) => {
      if (!a || !b || a === b) return;
      const k = [a, b].sort().join('|');
      const e = m.get(k) || { votes: 0, jobs: 0 };
      e[f]++; m.set(k, e);
    };
    try {
      const r = await pool.query(
        'SELECT node_id, votes FROM hivv_proposals WHERE votes IS NOT NULL ' +
        'AND jsonb_array_length(votes) > 0 ORDER BY created_at DESC LIMIT 500');
      for (const row of r.rows) {
        const ids = new Set();
        if (row.node_id) ids.add(String(row.node_id));
        for (const v of (Array.isArray(row.votes) ? row.votes : [])) {
          if (v && v.node_id) ids.add(String(v.node_id));
        }
        const l = [...ids];
        for (let i = 0; i < l.length; i++) {
          for (let j = i + 1; j < l.length; j++) bump(l[i], l[j], 'votes');
        }
      }
    } catch (_e) { /* local-first: no db */ }
    try {
      const tq = require('../lib/task-queue');
      if (tq && typeof tq.list === 'function') {
        for (const t of (tq.list({ limit: 500 }) || [])) {
          if (t.origin && t.lease_worker) {
            bump(String(t.origin), String(t.lease_worker), 'jobs');
          }
        }
      }
    } catch (_e) { /* queue not available */ }
    const list = [...m.entries()].map(([k, v]) => {
      const pair = k.split('|');
      return { a: pair[0], b: pair[1], votes: v.votes, jobs: v.jobs };
    }).sort((x, y) => (y.votes + y.jobs) - (x.votes + x.jobs)).slice(0, 100);
    return { ok: true, edges: list, count: list.length };
  });

  res.set('Cache-Control', 'public, max-age=15');
  res.json({ ok: true, capability: 'network', homes, peers, edges, sources, ts: Date.now() });
});

// ══════════════════════════════════════════════════════════════════════════
// 8 · CODE — what is being built, by whom, and is it proven yet?
//    (CENTER C)
// ══════════════════════════════════════════════════════════════════════════
// The counterpart to NETWORK: that one is the network of machines, this is
// the network of CHANGES. Reviews, tests and approvals are read as GATES a
// change has actually cleared in the proposal funnel — evidence, not a
// status badge someone painted on.
router.get('/code', async (req, res) => {
  if (!_readDoor(req, res)) return;
  const sources = {};

  const proposals = await source(sources, 'proposals', async () => {
    const wantRedTeam = req.query.red_team === '1';
    const all = proposal.list({ limit: 500 }).filter((p) => wantRedTeam || !p.red_team);
    const counts = {};
    for (const p of all) counts[p.state] = (counts[p.state] || 0) + 1;
    return {
      ok: true, total: all.length, counts, gates: proposal.GATE_ORDER || [],
      red_team_excluded: wantRedTeam ? 0
        : proposal.list({ limit: 500 }).filter((p) => p.red_team).length,
      in_flight: all.filter((p) => p.state !== 'merged' && p.state !== 'rejected')
        .slice(0, 12)
        .map((p) => ({
          id: p.id, title: p.title, state: p.state,
          gates_passed: p.gates_passed,
          votes: Array.isArray(p.votes) ? p.votes.length : 0,
          tests_passed: p.tests_passed === true,
          needs_human: p.needs_human === true,
          protected_hit: p.protected_hit === true,
          merge_conflict: p.merge_conflict === true,
        })),
    };
  });

  // The working tree, read from .git DIRECTLY — a gateway spawning git on
  // every poll is how a dashboard becomes a fork bomb. Dirty state is
  // deliberately not sampled: null with the reason, never a guess.
  const repo = await source(sources, 'repo', async () => {
    try {
      const path = require('path');
      const fs2 = require('fs');
      let dir = process.cwd();
      let head = null;
      for (let i = 0; i < 6 && !head; i++) {
        const dot = path.join(dir, '.git');
        let headFile = path.join(dot, 'HEAD');
        // A WORKTREE has .git as a FILE containing "gitdir: <path>", not a
        // directory — and this repo REQUIRES worktrees (AGENTS.md: never
        // share a working tree). Without this branch the door reported
        // "not a git checkout here" in the only layout anyone develops in.
        if (fs2.existsSync(dot) && fs2.statSync(dot).isFile()) {
          const gitdir = fs2.readFileSync(dot, 'utf8').trim()
            .replace(/^gitdir:\s*/, '');
          headFile = path.resolve(dir, gitdir, 'HEAD');
        }
        if (fs2.existsSync(headFile)) {
          const raw = fs2.readFileSync(headFile, 'utf8').trim();
          head = raw.startsWith('ref: ') ? raw.slice(5).trim() : raw;
          break;
        }
        const parent = path.dirname(dir);
        if (parent === dir) break;
        dir = parent;
      }
      if (!head) return { ok: false, reason: 'not a git checkout here' };
      return { ok: true,
        branch: head.startsWith('refs/heads/') ? head.slice(11) : null,
        head_ref: head,
        dirty: null,
        dirty_note: 'not sampled — a gateway must not spawn git per poll' };
    } catch (e) {
      return { ok: false, reason: String(e.message || e).slice(0, 120) };
    }
  });

  // File claims: NOTHING in this repo records which session owns which
  // file. Reported as null WITH the reason — null means no data, never a
  // measured zero, and never an invented "0 claims".
  const fileClaims = await source(sources, 'file_claims', async () => ({
    ok: false,
    reason: 'not tracked yet — no subsystem records file ownership between sessions',
    claims: null,
  }));

  res.set('Cache-Control', 'public, max-age=15');
  res.json({ ok: true, capability: 'code', proposals, repo, file_claims: fileClaims,
             sources, ts: Date.now() });
});

// ══════════════════════════════════════════════════════════════════════════
// 9 · WORKFLOW — queue, router, tools, traces (plan §8 phase 4)
// ══════════════════════════════════════════════════════════════════════════
router.get('/workflow', async (req, res) => {
  if (!_readDoor(req, res)) return;
  const sources = {};

  const queue = await source(sources, 'queue', async () => {
    const tq = require('../lib/task-queue');
    if (!tq || typeof tq.stats !== 'function') return { ok: false, reason: 'no queue' };
    const s = await tq.stats();
    return (s && typeof s === 'object') ? { ok: true, ...s }
      : { ok: false, reason: 'no stats' };
  });

  const routerState = await source(sources, 'router', async () => {
    if (!aiRouter) return { ok: false, reason: 'router not injected' };
    const eps = typeof aiRouter.getAllEndpoints === 'function'
      ? aiRouter.getAllEndpoints() : [];
    return { ok: true, endpoints: eps.length,
      providers: aiRouter.providers ? aiRouter.providers.size : null };
  });

  const tools = await source(sources, 'tools', async () => {
    const tk = require('../lib/toolkit');
    const list = typeof tk.catalog === 'function' ? tk.catalog() : null;
    if (!Array.isArray(list)) return { ok: false, reason: 'no catalog' };
    return { ok: true, count: list.length,
      tools: list.map((t) => ({ name: t.name, capability: t.capability })) };
  });

  const traces = await source(sources, 'traces', async () => {
    const tel = require('../lib/telemetry');
    if (typeof tel.recentTraces !== 'function') return { ok: false, reason: 'no telemetry' };
    const t = tel.recentTraces(25);
    return { ok: true, traces: Array.isArray(t) ? t : [] };
  });

  res.set('Cache-Control', 'public, max-age=10');
  res.json({ ok: true, capability: 'workflow', queue, router: routerState, tools, traces,
             sources, ts: Date.now() });
});

// ══════════════════════════════════════════════════════════════════════════
// 10 · GOVERNANCE — identity, policy, trust, audit (plan §8 phase 5)
// ══════════════════════════════════════════════════════════════════════════
router.get('/governance', async (req, res) => {
  if (!_readDoor(req, res)) return;
  const sources = {};

  const policyState = await source(sources, 'policy', async () => {
    const defaults = await policy.defaults();
    const st = policy.stats() || {};
    const pending = await policy.pendingCount();
    return { ok: true, capabilities: defaults,
      allow: st.allow, ask: st.ask, deny: st.deny,
      // -1 is pendingCount's error sentinel: an error is not a measurement
      pending: (pending === -1 || pending == null) ? null : pending };
  });

  const audit = await source(sources, 'audit', () => policy.verifyChain());

  const trust = await source(sources, 'trust', async () => {
    const d = await guard.overview();
    if (!d || d.ok === false) return d || null;
    // public projection: bands + counts + the law, NO node ids
    return { ok: true, bands: d.bands, active_signals: d.active_signals, law: d.law };
  });

  const delegations = await source(sources, 'delegations', async () => {
    if (typeof policy.listDelegations !== 'function') {
      return { ok: false, reason: 'no delegation support' };
    }
    const d = await policy.listDelegations();
    return Array.isArray(d)
      ? { ok: true, count: d.length, delegations: d.slice(0, 20) }
      : { ok: false, reason: 'unavailable' };
  });

  res.set('Cache-Control', 'public, max-age=15');
  res.json({ ok: true, capability: 'governance', policy: policyState, audit, trust,
             delegations, sources, ts: Date.now() });
});

// ══════════════════════════════════════════════════════════════════════════
// 11 · INTELLIGENCE — memory, knowledge, neural, prediction (phase 6)
// ══════════════════════════════════════════════════════════════════════════
router.get('/intelligence', async (req, res) => {
  if (!_readDoor(req, res)) return;
  const sources = {};
  const scopes = await _scopesOf(req);

  const memory = await source(sources, 'memory',
    () => mem.stats({ scopes, admin: false }));

  const knowledge = await source(sources, 'knowledge', async () => {
    const cards = await mind.list({ scopes, admin: false, limit: 10 });
    const topics = await mind.topics({ scopes, admin: false, days: 30, limit: 10 });
    return { ok: true,
      cards: (cards && cards.cards) || [],
      identified: cards ? cards.identified : false,
      topics: (topics && topics.topics) || [] };
  });

  const models = await source(sources, 'models', async () => {
    const out = {};
    try {
      const netLib = require('../lib/hivv-net');
      out.hivv_net = netLib.state();
      // K2.5: serving-quality AGGREGATE only — coverage + outcome rates with
      // n. The per-node list stays out (law 8: node ids never ride a public
      // door); the operator gets it from the K2.6 registry door.
      if (out.hivv_net && out.hivv_net.state === 'loaded') {
        try {
          const q = await netLib.servingQuality({ days: 14 });
          if (q) {
            const { nodes: _drop, ...aggregate } = q;
            out.hivv_net.quality = aggregate;
          }
        } catch (_e) { out.hivv_net.quality = { ok: false, state: 'error' }; }
      }
    }
    catch (_e) { out.hivv_net = null; }
    try { out.hivv_pulse = require('../lib/hivv-pulse').state(); }
    catch (_e) { out.hivv_pulse = null; }
    // absent is a STATE carrying a reason, never a zero
    return { ok: true, ...out };
  });

  res.set('Cache-Control', 'public, max-age=15');
  res.json({ ok: true, capability: 'intelligence', memory, knowledge, models,
             sources, ts: Date.now() });
});

// ══════════════════════════════════════════════════════════════════════════
// 12 · RECOMMENDATIONS — what should change? (plan §8 phase 8)
// ══════════════════════════════════════════════════════════════════════════
// Evidence-backed, ADVISORY findings — the pieces already existed (pulse
// recommends a schedule, identity reports advisory problems, SLOs breach,
// guard signals, grants pile up) but each lived in its own door.
//
// THE LAW: advisory, never a verdict. Plan §10 requires the judgement
// questions to be "advisory with reasons, never a verdict — a low-confidence
// signal routes to a HUMAN, it does not block." So every finding carries
// its evidence and a DEEP LINK to where an authorized person acts. This
// route has no write path: nothing here can approve, deny, dismiss or
// deploy. Read §0 law 5 too — a finding with no source is a decoration.
router.get('/recommendations', async (req, res) => {
  if (!_readDoor(req, res)) return;
  const sources = {};
  const advice = await source(sources, 'advice',
    () => require('../lib/obs-advice').advise({ orchestrator }));

  res.set('Cache-Control', 'public, max-age=30');
  res.json({
    ok: true,
    capability: 'recommendations',
    question: 'what should change, and what is already in flight?',
    advice,
    // IMPROVE's existing half: what the hive is already changing.
    in_flight: await source(sources, 'in_flight', async () => {
      const all = proposal.list({ limit: 500 }).filter((p) => !p.red_team);
      const counts = {};
      for (const p of all) counts[p.state] = (counts[p.state] || 0) + 1;
      return { ok: true, total: all.length, counts };
    }),
    sources,
    ts: Date.now(),
  });
});

// ══════════════════════════════════════════════════════════════════════════
// 13 · MEASURE — how fast, how much, and how reliably? (plan §8 phase 2)
// ══════════════════════════════════════════════════════════════════════════
// 14 · MODELS — THE NEURAL OBSERVATORY registry (K2.6)
// ══════════════════════════════════════════════════════════════════════════
// Every intelligence component on the SAME eleven fields. The point is
// not that all eleven are always answerable — it is that a field nobody
// measured says so (law 8: unknown with a reason, never a plausible
// guess). A row of unknowns is an honest to-do list;
// a row of invented numbers is a decoration.
//
// Advisory by law (plan section 0 law 1): nothing here routes, gates or
// authorizes. policy.gate() reads none of it.

const UNKNOWN = (reason) => ({ state: 'unknown', reason });
const NA = (reason) => ({ state: 'not_applicable', reason });

/** A percentile from an in-process histogram, or an honest unknown. */
function _pct(metric, labels, p) {
  try {
    const t = require('../lib/telemetry');
    const r = t.percentiles(metric, labels || {}, [p]);
    if (!r || !r.count) return UNKNOWN('no samples in-process since restart');
    return { state: 'measured', p, ms: r['p' + p], n: r.count, exact: r.exact === true };
  } catch (_e) { return UNKNOWN('telemetry unavailable'); }
}

router.get('/models', async (req, res) => {
  if (!_readDoor(req, res)) return;
  const days = _num(req.query.days, 1, 365, 14);
  const sources = {};
  const rows = [];

  // ── HIVV-NET — the graph brain ────────────────────────────────────────
  await source(sources, 'hivv_net', async () => {
    const net = require('../lib/hivv-net');
    const st = net.state();
    // A throwing SUB-METRIC must never delete the ROW (found live: a
    // ReferenceError in servingQuality made the whole NET row vanish as
    // 'degraded'). The row is the contract; the metric is an extra.
    let q = null;
    if (st.state === 'loaded') {
      try { q = await net.servingQuality({ days }); }
      catch (e) { q = { ok: false, state: 'unknown', error: 'serving-quality threw: ' + e.message }; }
    }
    rows.push({
      component: 'HIVV-NET', question: 'relationship + network prediction',
      version: st.graph_hash ? { state: 'measured', value: st.graph_hash }
        : UNKNOWN('no graph_hash — artifacts absent'),
      training_data: st.trained_on ? { state: 'measured', value: st.trained_on }
        : (st.homes ? { state: 'measured', value: st.homes + ' homes (snapshot counts)' }
          : UNKNOWN('manifest carries no trained_on')),
      eval_dataset: st.metrics ? { state: 'measured', value: st.metrics,
        note: 'temporal split — oldest 80% train, newest 20% validate (H2)' }
        : UNKNOWN('no metrics in manifest'),
      training_history: st.refresh
        ? { state: 'measured', ok: st.refresh.ok === true,
            at: st.refresh.finished_at || null, stage: st.refresh.stage || null }
        : UNKNOWN('no refresh receipt'),
      inference_latency: UNKNOWN('affinity is arithmetic in the router — no per-call histogram yet'),
      resources: UNKNOWN('artifacts not measured per-component'),
      accuracy: st.metrics && st.metrics.h2_val != null
        ? { state: 'measured', metric: 'h2_val_mrr', value: st.metrics.h2_val,
            also: { h1_val_auc: st.metrics.h1_val_auc ?? null, h2_cold: st.metrics.h2_cold ?? null } }
        : UNKNOWN('no h2_val in manifest'),
      false_positives: NA('a ranker has no rejection to be wrong about — cold-start hit@k is the closest (h2_cold)'),
      drift: st.age_days != null
        ? { state: 'measured', age_days: st.age_days,
            verdict: st.age_days > 14 ? 'stale' : 'fresh' }
        : UNKNOWN('no trained_at'),
      calibration: q && q.ok
        ? { state: 'measured', label: 'coverage', value: q.coverage, n: q.n,
            note: 'association only — see serving.law' }
        : UNKNOWN(q && (q.error || q.reason)
            ? (q.error || q.reason) : 'serving-quality needs provenance rows'),
      last_eval: st.trained_at ? { state: 'measured', at: st.trained_at }
        : UNKNOWN('no trained_at'),
      status: { state: 'measured', value: st.state, reason: st.error || null },
      serving: q || null,
    });
    return { ok: true, state: st.state };
  });

  // ── HIVV-MATCH — semantic discovery ───────────────────────────────────
  await source(sources, 'match', async () => {
    const matchLib = require('../lib/match');
    const s = await matchLib.settleStats({ days });
    rows.push({
      component: 'HIVV-MATCH', question: 'matching accuracy + useful recommendations',
      version: { state: 'measured', value: 'per-weight Beta posterior (no artifact version)',
                 weights: 'hivv_match_weights' },
      training_data: UNKNOWN('learns online from settles — no training set'),
      eval_dataset: s.ok ? { state: 'measured', value: 'all settled matches in window',
                             n: s.n, window_days: s.window_days }
        : UNKNOWN('settleStats failed'),
      training_history: { state: 'measured', value: 'cumulative — weights only grow',
                           by_source: s.by_source || null },
      inference_latency: _pct('match_search_ms', {}, 95),
      resources: UNKNOWN('not measured per-component'),
      accuracy: s.ok
        ? { state: s.n > 0 ? 'measured' : 'insufficient_data', metric: 'settle_rate',
            value: s.rate, n: s.n, success: s.success, failure: s.failure,
            pending: s.pending, note: 'pending is NOT in the denominator' }
        : UNKNOWN('settleStats failed'),
      false_positives: NA('retrieval ranks, it does not reject'),
      drift: UNKNOWN('weight movement is recorded per-weight, not as a drift metric yet'),
      calibration: { state: 'unknown',
        reason: 'posterior-at-decision is not stored, so prediction cannot be paired with realization' },
      last_eval: s.ok ? { state: 'measured', window_days: s.window_days }
        : UNKNOWN('no evaluation'),
      status: { state: 'measured', value: 'learning' },
    });
    // K2.8: the LABELED fixture rides alongside the settle ledger — the
    // ledger says "did users get answers", this says "does search find
    // what it should". A slow/absent fixture must never fail the door.
    try {
      const ret = await matchLib.retrievalEval({ k: 5 });
      const row = rows[rows.length - 1];
      row.retrieval = ret && ret.ok
        ? { state: 'measured', precision_at_k: ret.precision_at_k,
            recall_at_k: ret.recall_at_k, hit_rate: ret.hit_rate,
            n: ret.n, k: ret.k, skipped_missing: ret.skipped_missing,
            fixture: ret.fixture, law: ret.law }
        : { state: (ret && ret.state) || 'unknown',
            reason: (ret && ret.error) || 'retrieval eval unavailable' };
    } catch (e) {
      rows[rows.length - 1].retrieval = { state: 'unknown', reason: e.message };
    }
    return s;
  });

  // ── HIVV-GUARD — anomaly detection ────────────────────────────────────
  await source(sources, 'guard', async () => {
    const guard = require('../lib/guard');
    const d = await guard.dismissStats({ days });
    rows.push({
      component: 'HIVV-GUARD', question: 'detection quality + missed anomalies',
      version: { state: 'measured', value: '8 detectors + linear AE (PCA), state in hivv_guard_models' },
      training_data: UNKNOWN('baselines are per-node reservoirs, not a dataset'),
      eval_dataset: d.ok ? { state: 'measured', value: 'signals raised in window',
                             n: d.totals ? d.totals.n : 0, window_days: d.window_days }
        : UNKNOWN('dismissStats failed or no database'),
      training_history: { state: 'measured', value: 'Welford + EWMA baselines, refreshed per sweep' },
      inference_latency: _pct('guard_sweep_ms', {}, 95),
      resources: UNKNOWN('not measured per-component'),
      accuracy: UNKNOWN('no labelled anomaly set — nothing here can claim a detection rate'),
      false_positives: d.ok && d.totals
        ? { state: d.totals.judged > 0 ? 'measured' : 'insufficient_data',
            label: 'dismiss_rate (NOT false-positive rate)',
            value: d.totals.dismiss_rate, n: d.totals.judged,
            dismissed: d.totals.dismissed, active: d.totals.active,
            law: d.law }
        : UNKNOWN('no database'),
      drift: UNKNOWN('relationship_drift (JSD) detects bee drift; MODEL drift is not measured'),
      calibration: NA('a detector outputs severities, not probabilities'),
      last_eval: d.ok ? { state: 'measured', window_days: d.window_days }
        : UNKNOWN('no evaluation'),
      status: { state: 'measured', value: d.ok ? 'sweeping' : 'absent', reason: d.reason || null },
      detectors: d.detectors || null,
    });
    return d;
  });

  // ── HIVV-MEMORY — retrieval quality ───────────────────────────────────
  await source(sources, 'memory', async () => {
    const mem = require('../lib/hivv-mem');
    const st = await mem.stats({ scopes: [], admin: false });
    rows.push({
      component: 'HIVV-MEMORY', question: 'retrieval quality + usefulness',
      version: { state: 'measured', value: 'no model — FTS/trgm/ILIKE engines, law 9 receipts' },
      training_data: NA('no model to train'),
      eval_dataset: st.feedback && st.feedback.n
        ? { state: 'measured', value: 'explicit usefulness feedback', n: st.feedback.n }
        : UNKNOWN('no feedback rows yet'),
      training_history: NA('no model to train'),
      inference_latency: _pct('memory_search_ms', {}, 95),
      resources: UNKNOWN('not measured per-component'),
      accuracy: st.feedback && st.feedback.rate != null
        ? { state: 'measured', metric: 'usefulness_rate', value: st.feedback.rate,
            n: st.feedback.n, useful: st.feedback.useful, not_useful: st.feedback.not_useful }
        : { state: 'insufficient_data', reason: 'no feedback recorded yet' },
      false_positives: NA('retrieval ranks, it does not reject'),
      drift: st.health
        ? { state: 'measured', stale: st.health.stale, superseded: st.health.superseded,
            oldest_unverified_days: st.health.oldest_unverified_days }
        : UNKNOWN('no health block'),
      calibration: NA('no probability is emitted'),
      last_eval: st.feedback && st.feedback.n
        ? { state: 'measured', n: st.feedback.n }
        : UNKNOWN('never evaluated'),
      status: { state: 'measured', value: 'serving', total: st.total ?? null },
      health: st.health || null,
    });
    return st;
  });

  // ── HIVV-PULSE — prediction ────────────────────────────────────────────
  await source(sources, 'pulse', async () => {
    const pulse = require('../lib/hivv-pulse');
    const st = pulse.state();
    const bt = await Promise.resolve(pulse.backtest({ steps: 24 }));
    rows.push({
      component: 'HIVV-PULSE', question: 'workload + activity prediction',
      version: st.series_hash ? { state: 'measured', value: st.series_hash }
        : UNKNOWN('no series_hash'),
      training_data: st.state === 'loaded'
        ? { state: 'measured', value: 'honey online_minute + usage_logs + provenance + pulse samples' }
        : UNKNOWN('artifacts absent'),
      eval_dataset: st.forecast_fit
        ? { state: 'measured', value: 'temporal test window (training-time)', fit: st.forecast_fit }
        : UNKNOWN('no forecast_fit'),
      training_history: st.refresh
        ? { state: 'measured', ok: st.refresh.ok === true, at: st.refresh.finished_at || null }
        : UNKNOWN('no refresh receipt'),
      inference_latency: UNKNOWN('forecast slicing is arithmetic — no per-call histogram'),
      resources: UNKNOWN('not measured per-component'),
      accuracy: bt && bt.ok
        ? { state: 'measured', metric: 'realized_mae', value: bt.mae, n: bt.n,
            mape: bt.mape, unit: bt.unit, note: 'BACKTEST vs reality, not training fit' }
        : { state: (bt && bt.state === 'insufficient_data') ? 'insufficient_data' : 'unknown',
            reason: (bt && bt.error) || 'no backtest' },
      false_positives: NA('forecasts intervals, it does not reject'),
      drift: st.age_days != null
        ? { state: 'measured', age_days: st.age_days,
            forecast_valid: st.forecast_valid,
            verdict: st.forecast_valid ? 'fresh' : 'expired' }
        : UNKNOWN('no generated_at'),
      calibration: bt && bt.ok && bt.within_band != null
        ? { state: 'measured', label: 'p10-p90 band coverage', value: bt.within_band,
            n: bt.band_n, note: 'calibration target ~0.80 for an 80% band' }
        : UNKNOWN('backtest has no bands or no data'),
      last_eval: bt && bt.ok ? { state: 'measured', n: bt.n, window: bt.window_ms }
        : UNKNOWN('backtest refused: ' + ((bt && bt.error) || 'no data')),
      status: { state: 'measured', value: st.state, reason: st.error || null },
      backtest: bt || null,
    });
    return { ok: st.state === 'loaded', state: st.state };
  });

  // ── HIVV-ORBIT (the router) — allocation ──────────────────────────────
  await source(sources, 'orbit', async () => {
    const prov = require('../lib/request-provenance');
    const outcomes = await prov.routeOutcomes(days);
    rows.push({
      component: 'HIVV-ORBIT', question: 'routing + allocation quality',
      version: { state: 'measured', value: '14-factor vector, 6 mode weight tables (gateway_config)' },
      training_data: UNKNOWN('weights are hand-set overlays, not trained'),
      eval_dataset: outcomes.ok
        ? { state: 'measured', value: 'provenance rows in window', n: outcomes.n,
            window_days: outcomes.window_days }
        : UNKNOWN('no provenance'),
      training_history: { state: 'measured', value: 'perf EWMA (2h half-life) + starvation floor' },
      inference_latency: _pct('request_duration_ms', {}, 95),
      resources: UNKNOWN('not measured per-component'),
      accuracy: outcomes.ok
        ? { state: outcomes.n > 0 ? 'measured' : 'insufficient_data',
            metric: 'answer_rate_by_mode', modes: outcomes.modes, n: outcomes.n,
            law: outcomes.law }
        : UNKNOWN('routeOutcomes failed'),
      false_positives: NA('routing picks, it does not reject'),
      drift: UNKNOWN('answered_by drift exists in hivv eval compare (chat suites) — not aggregated here yet'),
      calibration: NA('scores are weights, not probabilities'),
      last_eval: outcomes.ok ? { state: 'measured', window_days: outcomes.window_days }
        : UNKNOWN('no evaluation'),
      status: { state: 'measured', value: 'serving' },
    });
    return outcomes;
  });

  // ── HIVV-CODE — coding collaboration outcomes ─────────────────────────
  await source(sources, 'code', async () => {
    // The SAME population /improve counts (proposal has no stats(); list()
    // + aggregate is the established shape — two doors must not disagree).
    const all = proposal.list({ limit: 500 }).filter((p) => !p.red_team);
    const counts = {};
    for (const p of all) counts[p.state] = (counts[p.state] || 0) + 1;
    const merged = (counts.merged || 0) + (counts.deployed || 0);
    const terminal = merged + (counts.rejected || 0) + (counts.failed || 0);
    const stats = { total: all.length, counts, merged, terminal,
                    gates: proposal.GATE_ORDER };
    rows.push({
      component: 'HIVV-CODE', question: 'coding collaboration outcomes',
      version: { state: 'measured', value: 'proposal pipeline v1 (G1-G5 gates)' },
      training_data: NA('a pipeline, not a model'),
      eval_dataset: { state: 'measured', value: 'proposals raised (non-red-team)',
                      n: all.length },
      training_history: NA('a pipeline, not a model'),
      inference_latency: UNKNOWN('not measured per-gate'),
      resources: UNKNOWN('not measured per-component'),
      accuracy: terminal > 0
        ? { state: 'measured', metric: 'merge_rate', value: Math.round((merged / terminal) * 1000) / 1000,
            n: terminal, merged, counts, note: 'over TERMINAL proposals only — open ones are not failures' }
        : { state: 'insufficient_data', reason: 'no terminal proposals yet', counts },
      false_positives: NA('gates record outcomes, they do not classify'),
      drift: UNKNOWN('spec drift is flagged per-run by hivv eval compare, not aggregated'),
      calibration: NA('no probability is emitted'),
      last_eval: all.length ? { state: 'measured' } : UNKNOWN('never evaluated'),
      status: { state: 'measured', value: all.length ? 'gating' : 'idle' },
      stats,
    });
    return { ok: true, ...stats };
  });

  res.set('Cache-Control', 'public, max-age=15');
  res.json({
    ok: true, capability: 'models',
    fields: ['version', 'training_data', 'eval_dataset', 'training_history',
             'inference_latency', 'resources', 'accuracy', 'false_positives',
             'drift', 'calibration', 'last_eval', 'status'],
    rows, sources,
    law: 'predictions inform, never authorize — policy.gate() reads none of this',
    ts: Date.now(),
  });
});

// ══════════════════════════════════════════════════════════════════════════
//
// The numbers behind every other tab: latency · time to first token ·
// tokens per second · input/output tokens · errors · timeouts · usage ·
// quota consumption · model performance · provider reliability.
//
// This door ADDS NO NEW MEASUREMENT of its own — it is the window onto the
// ones the hive already takes: telemetry histograms, provenance rows, the
// perf EWMA, the quota gate, the circuit breakers, the relay job ledger.
// Two laws it keeps:
//
//   TWO WINDOWS, ALWAYS NAMED. In-process counters/histograms are exact and
//   RESET ON RESTART; provenance rows are durable but aggregated. Both are
//   reported side by side with their window attached — a percentile with no
//   window attached is a rumour.
//   NULL IS NO DATA. An empty window stays null (never 0); a measured zero
//   (zero errors since boot) is 0. The distinction is the whole point.
//
// law 9: every source is wrapped — a dead one is a `sources` entry and a
// null block, never a 500.

/** Number-or-null. Number(null) is 0, which would turn "no data" into a
 *  measured zero — the exact lie the null law exists to prevent. */
function _nn(v) {
  if (v === null || v === undefined || v === '') return null;
  const x = Number(v);
  return Number.isFinite(x) ? x : null;
}

/** perf rows arrive in two shapes: DB snapshot columns (ewma_*) and the
 *  in-memory ranking (no prefix). One normalizer, one panel. */
function _normPerf(s) {
  const ok = _nn(s.ok_count !== undefined ? s.ok_count : s.ok);
  const err = _nn(s.err_count !== undefined ? s.err_count : s.err);
  return {
    node: s.node_id || s.node || null,
    model: s.model || null,
    via: s.via || 'direct',
    tps: _nn(s.ewma_tps !== undefined ? s.ewma_tps : s.tps),
    latency_ms: _nn(s.ewma_latency_ms !== undefined ? s.ewma_latency_ms : s.latency_ms),
    ttfb_ms: _nn(s.ewma_ttfb_ms !== undefined ? s.ewma_ttfb_ms : s.ttfb_ms),
    samples: _nn(s.samples),
    ok, err,
    // null when no outcome was ever recorded — ok/(ok+err) with 0/0 is not
    // a reliability number, it is an absence of one.
    ok_rate: (ok !== null && err !== null && (ok + err) > 0)
      ? Math.round((ok / (ok + err)) * 1000) / 10 : null,
  };
}

router.get('/measure', async (req, res) => {
  if (!_readDoor(req, res)) return;
  const sources = {};
  const days = _num(req.query.days, 1, 365, 7);

  // ONE provenance query per request — latency.window, ttft.window, tokens
  // and reliability.endpoints are four views of the same rows. Memoized on
  // success AND failure, so a dead database costs one attempt, not four.
  let provVal = null;
  let provDone = false;
  const prov = async () => {
    if (!provDone) { provDone = true; provVal = await provenance.stats(days); }
    return provVal;
  };

  // ── the raw sources (law 9: each can fail alone) ───────────────────────
  const t = await source(sources, 'telemetry', async () => ({
    ok: true,
    histograms: telemetry.histogramsList([50, 90, 95, 99]),
    errors: telemetry.errorBreakdown(),
    rejections: telemetry.counterValue('quota_rejections_total', { reason: 'quota' }),
    relay_slo: (telemetry.slo() || []).find((s) => s.id === 'relay.availability') || null,
  }));

  const p = await source(sources, 'provenance', () => prov());

  const pf = await source(sources, 'perf', async () => {
    const snap = await perf.snapshot(50);
    return { ok: true, rows: (snap || []).map(_normPerf) };
  });

  const us = await source(sources, 'usage', async () => {
    const s = await honeyRoutes.buildStatsCached();
    if (!s || typeof s !== 'object') return { ok: false, reason: 'no stats' };
    // Projected: the full stats payload carries roster lists this door has
    // no business repeating (law 8 — assemble what you need, nothing more).
    return { ok: true, performance: s.performance || null, bridge: s.bridge || null };
  });

  const br = await source(sources, 'breakers', async () => {
    if (!aiRouter) return { ok: false, reason: 'router not injected' };
    const cb = aiRouter.circuitBreaker;
    // Read the Map directly — getProviderState() CREATES an entry for an
    // unknown name, so asking it questions would mutate the thing observed.
    const rows = cb && cb.providers
      ? Array.from(cb.providers.entries()).map(([name, st]) => ({
          provider: name, state: st.state,
          failures: st.failures, successes: st.successes,
          retry_at: st.state === 'OPEN' ? st.nextAttempt : null,
        }))
      : [];
    return { ok: true, rows };
  });

  const rl = await source(sources, 'relay', async () => {
    const st = relay.stats();
    if (!st || typeof st !== 'object') return { ok: false, reason: 'no relay' };
    return { ok: true, queued: st.queued, running: st.running,
             done: st.done, failed: st.failed, total: st.total };
  });

  // ── the nine blocks ────────────────────────────────────────────────────
  const H = (t && t.ok) ? t.histograms : null;
  const byMetric = (m) => (H || [])
    .filter((h) => h.metric === m)
    .sort((a, b) => (b.count || 0) - (a.count || 0))
    .slice(0, 14)
    .map((h) => ({
      metric: h.metric, labels: h.labels || {},
      p50: _nn(h.p50), p90: _nn(h.p90), p95: _nn(h.p95), p99: _nn(h.p99),
      avg: _nn(h.avg), count: _nn(h.count), exact: h.exact === true,
    }));

  const overall = (p && p.ok) ? p.overall : null;
  const rows = (pf && pf.ok) ? pf.rows : [];

  const latency = {
    histogram: H
      ? [...byMetric('request_duration_ms'), ...byMetric('bee_completion_ms'),
         ...byMetric('span_duration_ms')]
      : null,
    window: (overall && overall.p95_duration_ms != null)
      ? { p50_ms: _nn(overall.p50_duration_ms), p95_ms: _nn(overall.p95_duration_ms),
          avg_ms: _nn(overall.avg_duration_ms), requests: _nn(overall.requests) }
      : null,
    days,
    note: 'histogram = in-process since gateway start · window = last '
      + days + ' days of provenance',
  };

  const ttft = {
    histogram: H ? byMetric('ttft_ms') : null,
    window: (overall && overall.p95_ttfb_ms != null)
      ? { avg_ms: _nn(overall.avg_ttfb_ms), p95_ms: _nn(overall.p95_ttfb_ms) }
      : null,
    ewma: (() => {
      const v = rows.map((r) => r.ttfb_ms).filter((x) => x != null && x > 0);
      return v.length
        ? { min_ms: Math.min(...v), max_ms: Math.max(...v), measured: v.length }
        : null;
    })(),
    note: 'the histogram counts STREAMING first tokens only — a non-stream '
      + 'reply has no first token, and folding it in would measure the wait '
      + 'under a name that overstates it',
  };

  const throughput = {
    histogram: H ? byMetric('bee_tokens_per_sec') : null,
    top: rows.filter((r) => r.tps != null && r.tps > 0)
      .sort((a, b) => b.tps - a.tps).slice(0, 6)
      .map((r) => ({ node: r.node, model: r.model, tps: r.tps,
                     ttfb_ms: r.ttfb_ms, ok_rate: r.ok_rate })),
  };

  const tokens = (overall && overall.requests != null)
    ? { days, requests: _nn(overall.requests), input: _nn(overall.input_tokens),
        output: _nn(overall.output_tokens), cost_usd: _nn(overall.cost_usd) }
    : null;

  const eb = (t && t.ok) ? t.errors : null;
  const errors = eb
    ? {
        total: _nn(eb.total),
        by_class: eb.by_class || {},
        timeouts: _nn((eb.by_class || {}).timeout),
        timeout_share: (eb.total > 0)
          ? Math.round((((eb.by_class || {}).timeout || 0) / eb.total) * 1000) / 10
          : null,
        window: 'since gateway start — in-process counters reset on restart',
      }
    : null;

  const usage = (us && us.ok)
    ? { performance: us.performance || null, bridge: us.bridge || null }
    : null;

  const quota = {
    // THE limits the gate actually reads — RateLimiter.DEFAULT_LIMITS is
    // the same object checkLimit falls back to, so a panel can never show
    // a limit the enforcement does not use.
    limits: RateLimiter.DEFAULT_LIMITS || null,
    consumption: (usage && usage.performance)
      ? { requests_today: _nn(usage.performance.requests_today),
          tokens_today: _nn(usage.performance.tokens_today),
          cost_today: _nn(usage.performance.cost_today) }
      : null,
    bridge: usage ? usage.bridge : null,
    // null = the counter was never recorded (no rejection yet), NOT a 0.
    rejections: t ? t.rejections : null,
    note: 'limits are per principal (defaults; a user_quotas row overrides them) · '
      + 'consumption is hive-wide today · rejections are in-process since boot',
  };

  const models = (pf && pf.ok) ? { rows: rows.slice(0, 20) } : null;

  const reliability = {
    endpoints: (p && p.ok && Array.isArray(p.by_endpoint))
      ? p.by_endpoint.slice(0, 8).map((e) => {
          const req = _nn(e.requests);
          const fail = _nn(e.failures);
          return {
            endpoint: e.endpoint, requests: req, failures: fail,
            success_rate: (req != null && req > 0 && fail != null)
              ? Math.round(((req - fail) / req) * 1000) / 10 : null,
            avg_duration_ms: _nn(e.avg_duration_ms),
          };
        })
      : null,
    breakers: (br && br.ok) ? br.rows : null,
    relay: (rl && rl.ok)
      ? { queued: rl.queued, running: rl.running, done: rl.done,
          failed: rl.failed, total: rl.total,
          availability: (t && t.ok) ? t.relay_slo : null }
      : null,
  };

  res.set('Cache-Control', 'public, max-age=30');
  res.json({
    ok: true, capability: 'measure', days,
    latency, ttft, throughput, tokens, errors, usage, quota,
    models, reliability, sources, ts: Date.now(),
  });
});

// ══════════════════════════════════════════════════════════════════════════
// PRIVACY — may anything leave this box?  (A9.5)
// ══════════════════════════════════════════════════════════════════════════
//
// WHY A SEPARATE DOOR: the contract (privacy/status), the matrix
// (privacy/egress) and the log (privacy/audit) each answer one question. A
// human watching a dashboard needs ONE verdict with the evidence under it —
// and an agent needs to know whether this box is safe to put company data on
// without joining three dots by hand.
//
// THE LAW: assembled from LIBS, never by HTTP self-fetch. A loopback request
// is an operator (proposal-routes.js:169), so a door that fetched its own
// /api/privacy/* would silently turn a public read into an admin read.
//
// AND: a gate that is CLAIMED but not wired reports itself as unwired. This
// door must never say PASS for a control it did not observe — that is the
// failure mode the whole Company Private edition exists to prevent.

// One representative URL per destination class. The classifier is asked about
// THESE rather than a hand-written verdict table, so the panel can never drift
// from the code that actually enforces it.
const EGRESS_EXAMPLES = Object.freeze({
  local_ai: 'http://127.0.0.1:8080/v1/chat/completions',
  company_lan: 'http://10.0.0.12:11434/api',
  company_postgres: 'http://127.0.0.1:5432',
  public_hub: 'https://hivv.org/api/health',
  hive_peer: 'http://203.0.113.7:8080/v1',
  cloud_ai: 'https://api.openai.com/v1/chat/completions',
  external_telemetry: 'https://o123.ingest.sentry.io/api',
  cloud_metadata: 'http://169.254.169.254/latest/meta-data',
});

// The four levels from the mesh plan, expressed as a verdict a human reads
// in one word rather than seven booleans they have to reconcile.
function verdictOf(p) {
  if (!p || p.failed) return 'unknown';
  const strict = p.privacyMode === 'strict';
  const closed = !p.hive.enabled && !p.cloud.enabled && !p.telemetry.enabled
    && p.egress.mode === 'deny';
  if (strict && closed) return 'locked_down';
  if (closed) return 'closed';
  if (p.hive.enabled || p.cloud.enabled) return 'open';
  return 'partial';
}

// Each gate, with the evidence. `pass` is derived from the SAME fields the
// router enforces — never restated from an env var we hope is set.
function gatesOf(p) {
  // Labels describe what the flag ACTUALLY gates. p.hive.enabled is "does
  // this instance JOIN the public hub" — on hivv.org itself that is false
  // (the hub does not join itself), and labelling it merely "public hive"
  // read as "this box is not part of the public hive", which is the exact
  // dishonesty the privacy docs forbid. Say the verb.
  const g = [
    { id: 'public_hive', label: 'join the public hive', allowed: p.hive.enabled,
      detail: p.hive.enabled ? 'registers and heartbeats' : 'never registers' },
    { id: 'cloud_ai', label: 'cloud AI', allowed: p.cloud.enabled,
      detail: p.cloud.enabled ? 'external providers reachable' : 'blocked' },
    { id: 'telemetry', label: 'telemetry', allowed: p.telemetry.enabled,
      detail: p.telemetry.enabled ? 'reports outward' : 'silent' },
    { id: 'external_tools', label: 'external tools', allowed: p.external_tools.enabled,
      detail: p.external_tools.enabled ? 'web search / fetch permitted' : 'disabled' },
    { id: 'egress', label: 'external egress', allowed: p.egress.mode === 'allow',
      detail: p.egress.mode === 'allow' ? 'open by default' : 'deny by default' },
    { id: 'mesh', label: 'private mesh peers', allowed: p.mesh.enabled,
      detail: p.mesh.enabled
        ? p.mesh.peer_count + ' allowlisted peer(s)'
        : 'not a mesh — single box, nothing to reach' },
  ];
  return g.map((x) => ({
    ...x,
    // A closed gate is what a company install wants, so `secure` is the
    // inverse of `allowed` — except for the mesh, where peers being
    // reachable is the POINT and the allowlist is the control.
    secure: x.id === 'mesh' ? true : !x.allowed,
  }));
}

router.get('/privacy', async (req, res) => {
  if (!_readDoor(req, res)) return;
  const sources = {};

  const posture = await source(sources, 'posture', () => {
    const s = privacyMode.status();
    return s.ok ? s : { ok: false, reason: s.error || 'invalid privacy configuration' };
  });

  const egress = await source(sources, 'egress', () => {
    const p = privacyMode.current();
    if (p.failed) return { ok: false, reason: p.error };
    const CLASSES = ['local_ai', 'company_lan', 'company_postgres', 'public_hub',
      'hive_peer', 'cloud_ai', 'external_telemetry', 'cloud_metadata'];
    return {
      mode: p.egress.mode,
      default: p.egress.default,
      allowlist: Array.from(p.egress.allowlist),
      destinations: CLASSES.map((c) => {
        const v = egressPolicy.allowed(EGRESS_EXAMPLES[c], { policy: p });
        return { class: c, allowed: v.allowed, reason: v.reason };
      }),
    };
  });

  const blocked = await source(sources, 'blocked', () => {
    const all = egressPolicy.blockedAttempts();
    return {
      ok: true,
      total: all.length,
      recent: all.slice(-10).reverse().map((b) => ({
        host: b.host, purpose: b.purpose, category: b.category, at: b.at,
      })),
      // Say what is NOT here so nobody assumes a fuller log exists.
      excludes: ['request bodies', 'URL paths', 'query strings', 'prompts'],
    };
  });

  // TWO shapes, deliberately: posture is privacyMode.status() — flattened
  // booleans for DISPLAY (hive:false, not hive:{enabled:false}). gatesOf()
  // and verdictOf() need the POLICY shape (p.hive.enabled), so they read
  // privacyMode.current(). Passing status() to them threw
  // "Cannot read properties of undefined (reading 'enabled')" — a 500 that
  // every source-text test missed and only a live curl caught.
  const policy = privacyMode.current();
  const policyOk = policy && !policy.failed;
  const gates = policyOk ? gatesOf(policy) : null;
  const verdict = policyOk ? verdictOf(policy) : 'unknown';

  // Every claim, with what backs it. An agent reading this should be able to
  // tell an OBSERVED control from a CONFIGURED one at a glance.
  const checks = gates ? gates.map((g) => ({
    id: g.id,
    label: g.label,
    secure: g.secure,
    detail: g.detail || (g.allowed ? 'ALLOWED by configuration' : 'blocked'),
    evidence: 'privacy-mode.status()',
  })) : [];

  res.set('Cache-Control', 'public, max-age=15');
  res.json({
    ok: true,
    capability: 'privacy',
    question: 'may anything leave this box?',
    verdict,
    verdict_meaning: {
      locked_down: 'strict, and every egress gate is closed',
      closed: 'no hive, no cloud, no telemetry, egress denied',
      partial: 'some gates open',
      open: 'the public hive or cloud AI is reachable',
      unknown: 'the privacy configuration is invalid — the instance refuses to serve',
    },
    edition: posture ? posture.edition : null,
    privacy_mode: posture ? posture.privacy_mode : null,
    profile: posture ? posture.profile : null,
    mesh: posture ? { mode: posture.mesh, peers: posture.mesh_peers,
      mutual_auth: posture.mesh_mutual_auth } : null,
    bind: posture ? posture.bind : null,
    database: posture ? posture.database : null,
    // When the config itself is invalid, say so rather than rendering an
    // empty panel that reads as "all clear".
    config_error: policyOk ? null : ((policy && policy.error) || 'unknown'),
    gates,
    checks,
    egress,
    blocked,
    sources,
    ts: Date.now(),
  });
});
// ── an unknown door lists the real ones (a 404 an agent can act on) ────────
// C9 - ENCRYPTION STATUS / KEY EXPIRY
// =====================================
// The two C9 signals NO other door carries. Everything else in the C9 list
// already has a home - ram in /system, latency in /measure, trust in
// /understand, blocked in /privacy, completion in /workflow - so this fills
// the actual gap rather than re-reporting what exists.
//
// LAWS kept here:
//   law 6 (GET only, assemble only): identity.hubKeyInfo() is NOT called
//     unconditionally - hubSigningKey() GENERATES AND WRITES a key when the
//     file is absent, which would mutate the thing observed from a read-only
//     door. We check existence first (read-only), only read when present.
//   per-source degradation: one dead source becomes a sources[] entry and a
//     null field, never a 500.
//   S4 inherited: reports BACKEND + COUNTS, never key names, paths or
//     material - a public door must not hand an attacker an inventory.
router.get('/crypto', async (req, res) => {
  if (!_readDoor(req, res)) return;
  const sources = {};

  // Where keys actually live. secret-store never claims a backend it is not
  // using (S1), so this is evidence rather than configuration.
  const keystore = await source(sources, 'keystore', () => {
    const w = secretStore.which();
    return {
      ok: true,
      backend: w.backend,
      cli: w.cli,
      reason: w.reason,
      policy: w.policy,
      excludes: ['file paths', 'key names', 'key material'],
    };
  });

  // Per-key provenance, AGGREGATED to counts. A key that fell back to the
  // file floor is COUNTED - hiding fallbacks is the exact lie S1 prevents -
  // but the names stay private.
  const protection = await source(sources, 'protection', () => {
    const meta = secretStore.meta();
    const names = Object.keys(meta);
    const byBackend = {};
    let fallbacks = 0;
    for (const n of names) {
      const info = meta[n] || {};
      const b = info.backend || 'unknown';
      byBackend[b] = (byBackend[b] || 0) + 1;
      if (info.fallback) fallbacks += 1;
    }
    return {
      ok: true,
      keys: names.length,
      by_backend: byBackend,
      fallbacks,
      note: fallbacks > 0
        ? fallbacks + ' key(s) fell back to the file floor - run the CLI for which'
        : null,
    };
  });

  // What protects data in motion and at rest. Constants, but SOURCED to the
  // module that enforces them so a claim can be checked against code.
  const algorithms = await source(sources, 'algorithms', () => ({
    ok: true,
    at_rest: 'AES-256-GCM',
    key_agreement: 'X25519',
    kdf: 'HKDF-SHA-256',
    signatures: 'Ed25519',
    evidence: 'api/lib/crypto/{job-envelope,key-exchange}.js + api/lib/identity.js',
  }));

  // Rotation, NOT expiry. HIVV keys do not expire on a schedule - they
  // rotate, and a stale rotation is REFUSED even when the signature is
  // perfect. Reporting "no expiry" alone would read as "no control", so the
  // model and its freshness window travel with it.
  const rotation = await source(sources, 'rotation', () => {
    // READ-ONLY key presence: hubSigningKey() would GENERATE a key (and
    // write it) when absent - a mutation law 6 forbids from this door.
    const hubKeyPath = process.env.HIVV_IDENTITY_HUB_KEY
      || require('path').join(__dirname, '..', '.keys', 'identity-key');
    let present = false;
    try { present = require('fs').existsSync(hubKeyPath); } catch (_e) { present = false; }
    if (!present) {
      return {
        ok: true,
        key_present: false,
        algorithm: identity.ALGORITHM,
        freshness_s: identity.FRESHNESS_S,
        model: 'rotate (current key signs successor) - not expiry',
        stale_is: 'refused, even when the signature is perfect',
        note: 'no signing key on this box yet - none created by this door',
      };
    }
    const info = identity.hubKeyInfo();
    if (!info) return { ok: false, reason: 'signing key present but unreadable' };
    return {
      ok: true,
      key_present: true,
      algorithm: info.algorithm,
      schema: info.schema,
      principal: info.principal,   // public - published at /api/identity/hub-key
      freshness_s: identity.FRESHNESS_S,
      model: 'rotate (current key signs successor) - not expiry',
      stale_is: 'refused, even when the signature is perfect',
      note: null,
    };
  });

  // Artifact expiry - the ONLY expiry in the system. A signed job manifest
  // carries expires_at; an expired one is refused regardless of signature.
  const expiry = await source(sources, 'expiry', () => ({
    ok: true,
    manifest_ttl_ms: 300000,
    rule: 'an expired manifest is refused even if the signature verifies',
    keys_expire: false,
    keys_do: 'rotate - see rotation',
    evidence: 'api/lib/crypto/job-envelope.js buildManifest(ttlMs=300000)',
  }));

  res.set('Cache-Control', 'public, max-age=60');
  res.json({
    ok: true,
    capability: 'crypto',
    question: 'is our data actually protected?',
    keystore, protection, algorithms, rotation, expiry,
    sources,
    meta: { version: 'v1', generated_at: new Date().toISOString() },
  });
});

router.use((req, res) => {
  res.status(404).json({
    ok: false,
    error: 'unknown observatory door',
    doors: ['/manifest', ...CAPABILITIES.map((c) => c.door.replace('GET ', '').split('?')[0])],
  });
});

module.exports = router;
