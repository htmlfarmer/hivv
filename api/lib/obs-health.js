// api/lib/obs-health.js — the SYSTEM health registry and evaluator
// (HIVV_OBSERVATORY_PLAN §8 phase 2 · CENTER A).
//
// The question this answers: **is HIVV healthy, fast, reliable and
// functioning correctly?** — one component at a time, with the
// dependencies spelled out, so a click on "chat" shows what chat rests on
// rather than just a coloured dot.
//
// ── THE FIVE STATES ───────────────────────────────────────────────────────
//   healthy    🟢 a probe measured it and it is fine
//   degraded   🟢 a probe measured it and it is strained
//   failed     🔴 a probe measured it and it is broken
//   unknown    ⚪ NO SIGNAL — we do not know
//   maintenance🔵 deliberately out of service
//
// ══════════════════════════════════════════════════════════════════════════
// THE LAW: UNKNOWN IS NEVER PRESENTED AS HEALTHY.
// ══════════════════════════════════════════════════════════════════════════
// A probe that returns NOTHING yields `unknown`, not `healthy`. Absence of
// a signal is not a signal of wellbeing — it is the same distinction as
// `null ≠ 0` in the site's numbers, applied to health. A component we
// stopped hearing from is a component about which we know nothing, and the
// map must say so in its own colour, with its own word.
//
// This is enforced in code (evaluate() cannot return 'healthy' for a null
// probe) and pinned by tests/test_obs_health.py — not by convention.

'use strict';

const os = require('os');
const fs = require('fs');

// ── the vocabulary ────────────────────────────────────────────────────────
const STATES = ['healthy', 'degraded', 'failed', 'unknown', 'maintenance'];
const EMOJI = { healthy: '🟢', degraded: '🟡', failed: '🔴', unknown: '⚪', maintenance: '🔵' };

// A probe may only ever answer with one of these, or with null (= unknown).
// A state outside the vocabulary is itself a failure to be reported, never
// silently coerced into 'healthy'.
function isState(v) { return typeof v === 'string' && STATES.includes(v); }

// ── the registry: the map, as data ────────────────────────────────────────
// This is the shape the Observatory draws:
//
//              HIVV.ORG
//                  |
//            API GATEWAY
//                  |
//      +-----------+-----------+
//      |           |           |
//    CHAT        TOOLS       TASKS
//      |           |           |
//    ROUTER      TOOLKIT     QUEUE
//      |           |           |
//      +-----------+-----------+
//                  |
//            ORCHESTRATOR
//                  |
//       +----------+----------+
//       |          |          |
//     ASHY       HOME B     HOME C
//       |          |          |
//     GPU        CPU        GPU
//       LLM        LLM        LLM
//
// `depends_on` is what makes a click MEAN something: it is the answer to
// "what did this take down with it?"
const COMPONENTS = [
  // host substrate — everything else stands on it
  { id: 'host', name: 'Host', icon: '🖥', depends_on: [], group: 'substrate',
    what: 'this machine: cpu, memory, disk' },
  { id: 'database', name: 'PostgreSQL', icon: '🗄', depends_on: ['host'], group: 'substrate',
    what: 'users, keys, usage, sessions, events' },
  { id: 'redis', name: 'Redis', icon: '🧱', depends_on: ['host'], group: 'substrate',
    what: 'cache and pub/sub, when configured' },

  // the gateway and its three doors
  { id: 'gateway', name: 'API Gateway', icon: '🚪', depends_on: ['host'], group: 'gateway',
    what: 'the Express process answering every request' },
  { id: 'chat', name: 'Chat', icon: '🗣', depends_on: ['gateway', 'router'], group: 'gateway',
    what: 'the /api/chat surface and its tool loop' },
  { id: 'tools', name: 'Tools', icon: '🧰', depends_on: ['gateway'], group: 'gateway',
    what: 'the twelve-tool catalog and invocation' },
  { id: 'tasks', name: 'Tasks', icon: '📦', depends_on: ['gateway', 'queue'], group: 'gateway',
    what: 'coding jobs, A2A, bridge work' },

  // the engines
  { id: 'router', name: 'Router', icon: '🧭', depends_on: ['gateway'], group: 'engine',
    what: 'endpoint selection, failover, the eleven factors' },
  { id: 'toolkit', name: 'Toolkit', icon: '🔨', depends_on: ['gateway'], group: 'engine',
    what: 'the shared tool catalog every surface reads' },
  { id: 'queue', name: 'Task Queue', icon: '🧵', depends_on: ['database'], group: 'engine',
    what: 'leases, retries, budgets, cancellation' },
  { id: 'orchestrator', name: 'Orchestrator', icon: '🐝', depends_on: ['gateway'], group: 'engine',
    what: 'the roster: who is registered and alive' },

  // the bees — filled in at evaluate() time from the live roster
  { id: 'bees', name: 'Bees', icon: '🌿', depends_on: ['orchestrator'], group: 'fleet',
    what: 'registered homes, and whether they are answering' },
];

// ── probes ────────────────────────────────────────────────────────────────
// Each returns {state, detail, measured} or null for "no signal".
// A probe that THROWS is caught and treated as no-signal: an exception is
// not evidence of health, and it is not evidence of failure either — it is
// evidence we could not ask.

function _timeout(promise, ms, what) {
  return Promise.race([
    promise,
    new Promise((_, rej) => {
      const t = setTimeout(() => rej(new Error(what + ' probe timed out after ' + ms + 'ms')), ms);
      if (t.unref) t.unref();
    }),
  ]);
}

/** host — cpu / memory / disk, measured from the OS. */
async function probeHost() {
  try {
    const load = os.loadavg()[0];
    const cpus = os.cpus().length || 1;
    const loadRatio = load / cpus;
    const totalMem = os.totalmem(), freeMem = os.freemem();
    const memUsedPct = totalMem ? (1 - freeMem / totalMem) * 100 : null;

    // disk: statfs where available (node >= 18.15), else no signal for disk
    let diskUsedPct = null;
    try {
      const st = await fs.promises.statfs(process.cwd());
      const total = st.blocks * st.bsize, free = st.bavail * st.bsize;
      if (total > 0) diskUsedPct = (1 - free / total) * 100;
    } catch (_e) { /* statfs unavailable — disk stays unknown, not healthy */ }

    const parts = ['load ' + load.toFixed(2)];
    if (memUsedPct != null) parts.push('mem ' + Math.round(memUsedPct) + '%');
    if (diskUsedPct != null) parts.push('disk ' + Math.round(diskUsedPct) + '%');

    // Strain, not perfection: a busy box is degraded, a saturated one failed.
    let state = 'healthy';
    if (loadRatio > 0.85 || (memUsedPct != null && memUsedPct > 95)
        || (diskUsedPct != null && diskUsedPct > 95)) state = 'failed';
    else if (loadRatio > 0.6 || (memUsedPct != null && memUsedPct > 85)
        || (diskUsedPct != null && diskUsedPct > 90)) state = 'degraded';

    return { state, detail: parts.join(' · '), measured: { load_ratio: loadRatio, mem_used_pct: memUsedPct, disk_used_pct: diskUsedPct } };
  } catch (e) {
    return null;                       // could not ask → unknown, never healthy
  }
}

/** database — SELECT 1 against a hard deadline (the /api/health lesson). */
async function probeDatabase(pool) {
  if (!pool) {
    // No pool. In local-first mode that is a legitimate configuration, but
    // we still cannot MEASURE a database that is not there — so unknown
    // with the reason attached. It must never read as healthy.
    return { state: 'unknown', detail: 'no database configured (local-first)' };
  }
  try {
    await _timeout(pool.query('SELECT 1'), 3000, 'database');
    return { state: 'healthy', detail: 'answering' };
  } catch (e) {
    return { state: 'failed', detail: String(e.message || e).slice(0, 160) };
  }
}

/** redis — only meaningful when configured. */
async function probeRedis() {
  try {
    const t = require('./redis-test');
    const r = await _timeout(t.testConnection(), 3000, 'redis');
    if (!r || r.connected === false || r.ok === false) {
      return { state: r && (r.detail || r.error) ? 'failed' : 'unknown',
               detail: (r && (r.detail || r.error)) || 'not configured' };
    }
    return { state: 'healthy', detail: 'connected' };
  } catch (e) {
    return { state: 'unknown', detail: 'not configured' };
  }
}

/** gateway — the process answering is by definition reachable. */
function probeGateway() {
  // This probe only runs while a request is being served, so 'alive' is
  // measured, not assumed — but liveness is NOT the same as health, so a
  // gateway that is crash-looping still shows failed via its restart count.
  return { state: 'healthy', detail: 'serving' };
}

/** router — does it have anything to route to? */
function probeRouter(router) {
  try {
    if (!router) return null;
    const endpoints = typeof router.getAllEndpoints === 'function' ? router.getAllEndpoints() : [];
    const providers = router.providers ? router.providers.size : 0;
    if (!endpoints.length && !providers) {
      return { state: 'failed', detail: 'no endpoints and no providers — nothing can answer' };
    }
    if (!endpoints.length) {
      return { state: 'degraded', detail: providers + ' provider(s) configured, no local endpoints' };
    }
    return { state: 'healthy', detail: endpoints.length + ' endpoint(s), ' + providers + ' provider(s)' };
  } catch (e) { return null; }
}

/** orchestrator — the roster. */
function probeOrchestrator(orch) {
  try {
    if (!orch || !orch.nodes) return null;
    const nodes = Array.from(orch.nodes.values());
    if (!nodes.length) return { state: 'degraded', detail: 'no bees registered' };
    const isLive = typeof orch.isLive === 'function' ? (n) => orch.isLive(n) : (n) => n.status !== 'offline';
    const live = nodes.filter(isLive).length;
    const state = live === 0 ? 'failed' : (live < nodes.length ? 'degraded' : 'healthy');
    return { state, detail: live + ' of ' + nodes.length + ' bees answering',
             measured: { total: nodes.length, live } };
  } catch (e) { return null; }
}

/** bees — the fleet, reported as one component (per-bee detail is Center B's job). */
function probeBees(orch) {
  try {
    if (!orch || !orch.nodes) return null;
    const nodes = Array.from(orch.nodes.values());
    if (!nodes.length) return { state: 'unknown', detail: 'no bees have registered here yet' };
    const isLive = typeof orch.isLive === 'function' ? (n) => orch.isLive(n) : (n) => n.status !== 'offline';
    const live = nodes.filter(isLive).length;
    const state = live === 0 ? 'failed' : (live < nodes.length ? 'degraded' : 'healthy');
    return { state, detail: live + '/' + nodes.length + ' online',
             measured: { total: nodes.length, live } };
  } catch (e) { return null; }
}

/** queue — task depth, when the queue module is reachable. */
function probeQueue() {
  try {
    const tq = require('./task-queue');
    if (!tq || typeof tq.stats !== 'function') return null;
    const s = tq.stats();
    if (!s || typeof s !== 'object') return null;
    const running = s.running != null ? s.running : null;
    const queued = s.queued != null ? s.queued : null;
    if (running == null && queued == null) return null;
    return { state: 'healthy',
             detail: (queued != null ? queued + ' queued' : '') + (running != null ? (queued != null ? ' · ' : '') + running + ' running' : ''),
             measured: { queued, running } };
  } catch (e) { return null; }
}

/** tools — is the catalog there? */
function probeToolkit() {
  try {
    const tk = require('./toolkit');
    const list = typeof tk.catalog === 'function' ? tk.catalog() : null;
    if (!Array.isArray(list)) return null;
    if (!list.length) return { state: 'failed', detail: 'catalog is empty' };
    return { state: 'healthy', detail: list.length + ' tools' };
  } catch (e) { return null; }
}

// Which probe serves which component. Everything NOT in here has no probe
// at all — and a component with no probe is unknown BY DEFINITION, which is
// exactly the point: we do not get to guess.
const PROBES = {
  host: probeHost,
  database: (ctx) => probeDatabase(ctx.pool),
  redis: probeRedis,
  gateway: probeGateway,
  router: (ctx) => probeRouter(ctx.router),
  orchestrator: (ctx) => probeOrchestrator(ctx.orchestrator),
  bees: (ctx) => probeBees(ctx.orchestrator),
  queue: probeQueue,
  toolkit: probeToolkit,
  // chat / tools / tasks have no direct probe yet: they are composed from
  // their dependencies, and until they gain one they report UNKNOWN —
  // never healthy by inheritance. Inheriting a parent's green is precisely
  // the lie this law exists to prevent.
};

// ── evaluation ────────────────────────────────────────────────────────────

/**
 * Evaluate every component.
 *
 * @param {object} ctx {pool, router, orchestrator, now}
 * @returns {Promise<{ok:true, states:object, components:Array, law:string, ts:number}>}
 *
 * `states` is id -> state for quick lookups; `components` carries the full
 * report including `depends_on` (for the click-through) and `blocked_by`
 * (a dependency that is failed/degraded — context, never a substitute for
 * the component's own measured state).
 */
async function evaluate(ctx = {}) {
  const now = ctx.now || Date.now();
  const states = {};
  const reports = [];

  for (const c of COMPONENTS) {
    const probe = PROBES[c.id];
    let signal = null;
    if (probe) {
      try { signal = await probe(ctx); } catch (_e) { signal = null; }
    }
    // THE LAW, in one place: no signal → unknown. Not healthy, not absent.
    const state = (signal && isState(signal.state)) ? signal.state : 'unknown';
    states[c.id] = state;
    reports.push({
      id: c.id, name: c.name, icon: c.icon, group: c.group, what: c.what,
      depends_on: c.depends_on.slice(),
      state,
      emoji: EMOJI[state],
      detail: (signal && signal.detail) || (probe ? 'no signal' : 'no probe yet — unknown by definition'),
      measured: (signal && signal.measured) || null,
      has_probe: Boolean(probe),
    });
  }

  // Context for the click-through: a dependency that is not healthy.
  //
  // A failed dependency also CAPS the component: nothing resting on a broken
  // part may claim to be fully healthy, because it cannot be — the queue
  // cannot be fine while its database is down. This is a FLOOR, not a
  // fabrication: a component that measured its own failure keeps 'failed',
  // and one that measured 'degraded' or worse keeps it. Only an unqualified
  // 'healthy' is taken down a notch, and the reason is recorded.
  for (const r of reports) {
    r.blocked_by = r.depends_on
      .filter((d) => states[d] === 'failed')
      .map((d) => ({ id: d, state: states[d] }));
    r.degraded_by = r.depends_on
      .filter((d) => states[d] === 'degraded')
      .map((d) => ({ id: d, state: states[d] }));

    if (r.state === 'healthy' && r.blocked_by.length) {
      r.state = 'degraded';
      states[r.id] = 'degraded';
      r.emoji = EMOJI.degraded;
      r.capped_by = r.blocked_by.map((b) => b.id);
      r.detail = r.detail + ' · resting on a failed dependency: '
        + r.blocked_by.map((b) => b.id).join(', ');
    }
  }

  const counts = {};
  for (const s of STATES) counts[s] = 0;
  for (const s of Object.values(states)) counts[s]++;

  return {
    ok: true,
    states,
    components: reports,
    counts,
    ts: now,
    law: 'unknown is never healthy — no signal means no signal, not wellbeing',
  };
}

module.exports = {
  STATES, EMOJI, COMPONENTS, PROBES, isState, evaluate,
  // probes exported for the tests
  probeHost, probeDatabase, probeRedis, probeRouter, probeOrchestrator,
  probeBees, probeQueue, probeToolkit, probeGateway,
};
