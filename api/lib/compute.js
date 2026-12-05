// api/lib/compute.js — discovery, capability and accounting that cannot leak.
//
// WHY THIS EXISTS (HIVV_PRIVATE_MESH_PLAN Phase 4 / C4)
// ─────────────────────────────────────────────────────
// local-mode.js probes 127.0.0.1 on a fixed port list. That is correct for a
// laptop, and WRONG for a company: a company runs models on other machines,
// and — more dangerously — an endpoint list is attacker-influencable input.
// Point HIVV_LOCAL_ENDPOINTS at a public host and the discovery pass will
// happily CONNECT to it, telling the world exactly which models this box was
// looking for.
//
// So discovery is treated as EGRESS, because that is what it is.
//
// THE LAWS
// ────────
//   D1  DISCOVERY IS EGRESS. Every probe target is classified by
//       egress-policy BEFORE a socket opens. Under strict that means loopback,
//       company space, or the administrator allowlist — nothing else, ever.
//   D2  NO EXTERNAL FALLBACK. A company-private request that cannot be served
//       locally REFUSES. It is never re-pointed at a cloud provider, a free
//       pool or a public relay, because the caller asked for company compute
//       and getting a stranger's GPU instead is a privacy event, not a
//       performance optimisation.
//   D3  ACCOUNTING STAYS HERE. Contribution is a LOCAL ledger. It is never
//       reported outward — a usage counter that phones home is telemetry with
//       extra steps.
//   D4  CAPABILITY IS NOT AUTHORISATION. Advertising that a model can do X
//       says nothing about whether this request MAY. The policy gate decides
//       that; this module only describes capacity.
//   D5  FAIL CLOSED, WITH A REASON. An unclassifiable target, a dead policy
//       or a refused fallback all return a reason an operator can act on.
//   D6  MEASURED BEATS CLAIMED, AND A MEASUREMENT STAYS ON ITS OWN KEY.
//       perf.js already measures throughput per node::model — scheduling
//       must READ it instead of trusting a config field. But a bee's
//       measurement never borrows ANOTHER bee's row (the sibling-borrowing
//       bug the router already learned): when the backend names its node the
//       join is node+model ONLY, and every weaker join is labelled. "No
//       data" sorts as 0 with source none — the weakest number, never a
//       fabricated one.
//   D7  CAPACITY REPORTS NULL, NEVER ZERO. A host probe that fails returns
//       host: null with a reason; a GPU answering "N/A" is available:false,
//       not utilization 0. Measurement functions fail OPEN (they are not
//       gates) — they say what they could not see.

'use strict';

const privacyMode = require('./privacy-mode');
const egressPolicy = require('./egress-policy');

// The well-known local runtimes, and the path that answers /v1/models.
const DEFAULT_PORTS = Object.freeze([
  { port: 8080, provider: 'llamacpp', label: 'llama.cpp' },
  { port: 8081, provider: 'llamacpp', label: 'llama.cpp' },
  { port: 8082, provider: 'llamacpp', label: 'llama.cpp' },
  { port: 8090, provider: 'llamacpp', label: 'llama.cpp' },
  { port: 11434, provider: 'ollama', label: 'ollama' },
  { port: 1234, provider: 'lmstudio', label: 'lm-studio' },
  { port: 5000, provider: 'oobabooga', label: 'oobabooga' },
  { port: 8000, provider: 'vllm', label: 'vllm' },
]);

class ComputeError extends Error {
  constructor(message, detail) {
    super(message);
    this.name = 'ComputeError';
    this.code = 'COMPUTE_REFUSED';
    this.detail = detail || null;
  }
}

/**
 * D1: may we dial this target at all?
 * @returns {{allowed:boolean, url:string, category:string, reason:string}}
 */
function classifyTarget(url, { policy = null } = {}) {
  const p = policy || privacyMode.current();
  if (!p || p.failed) {
    return { allowed: false, url, category: 'config_invalid',
      reason: 'D5: privacy configuration is invalid — refusing every probe' };
  }
  const v = egressPolicy.allowed(url, { policy: p });
  return { allowed: v.allowed, url, category: v.category, reason: v.reason };
}

/**
 * The endpoints this box is allowed to probe.
 * HIVV_LOCAL_ENDPOINTS is attacker-influencable input — it is FILTERED here,
 * never trusted (D1).
 */
function allowedEndpoints({ policy = null, extra = [] } = {}) {
  const p = policy || privacyMode.current();
  const raw = String(process.env.HIVV_LOCAL_ENDPOINTS || '')
    .split(',').map((s) => s.trim()).filter(Boolean);
  const urls = [...raw, ...extra.map(String)];

  const allowed = [];
  const refused = [];
  for (const u of urls) {
    const withPath = /\/v1$/.test(u) || /\/v1\//.test(u) ? u : u.replace(/\/$/, '') + '/v1';
    const c = classifyTarget(withPath, { policy: p });
    // ...c FIRST so url: u wins — c carries the probe url, and reporting the
    // configured endpoint back (with the probe alongside) is what an operator
    // needs to see which entry they wrote.
    (c.allowed ? allowed : refused).push({ ...c, url: u, probe: withPath });
  }
  return { allowed, refused, defaultPorts: DEFAULT_PORTS };
}

/**
 * D2: refuse rather than re-point. The single place a company request stops
 * being a company request.
 *
 * @param {object} policy  the resolved privacy policy
 * @param {string} target  the provider/URL the request would go to
 * @returns {{ok:boolean, reason?:string}}
 */
function assertNoExternalFallback(policy, target) {
  const p = policy || privacyMode.current();
  if (!p || p.failed) {
    return { ok: false, reason: 'D5: privacy configuration is invalid — refusing the route' };
  }
  // Only a genuinely private posture is bound by this rule; a public hive
  // instance is ALLOWED to fall back, that is what it is for.
  if (p.privacyMode !== 'strict' && p.edition !== 'company') return { ok: true };

  const url = String(target || '');
  const c = classifyTarget(url, { policy: p });
  if (c.allowed) return { ok: true };

  return {
    ok: false,
    reason: 'D2: company-private request refused external fallback to '
      + url + ' — ' + c.reason
      + '. Serve it from an approved local/company backend, or the request '
      + 'is answered with LOCAL_ONLY_VIOLATION rather than leaked.',
  };
}

/**
 * D3: contribution accounting. LOCAL ONLY — this ledger is never transmitted.
 * A usage counter that reports outward is telemetry with extra steps.
 */
function createLedger() {
  const rows = new Map();   // backend -> {requests, tokens_in, tokens_out, errors}
  return {
    record({ backend, tokensIn = 0, tokensOut = 0, ok = true }) {
      const key = String(backend || 'unknown');
      const r = rows.get(key) || { requests: 0, tokens_in: 0, tokens_out: 0, errors: 0 };
      r.requests += 1;
      r.tokens_in += Number(tokensIn) || 0;
      r.tokens_out += Number(tokensOut) || 0;
      if (!ok) r.errors += 1;
      rows.set(key, r);
    },
    /** Read it. There is deliberately no send/report method (D3). */
    snapshot() {
      const out = {};
      for (const [k, v] of rows) out[k] = { ...v };
      return out;
    },
    totals() {
      const t = { requests: 0, tokens_in: 0, tokens_out: 0, errors: 0, backends: rows.size };
      for (const v of rows.values()) {
        t.requests += v.requests; t.tokens_in += v.tokens_in;
        t.tokens_out += v.tokens_out; t.errors += v.errors;
      }
      return t;
    },
    reset() { rows.clear(); },
  };
}

/**
 * D4: what a backend can do — capacity, never permission.
 * The policy gate still decides whether THIS request may use it.
 */
function capabilitiesFor(models) {
  const list = Array.isArray(models) ? models : [];
  const caps = new Set();
  for (const m of list) {
    const name = String((m && (m.model || m.id)) || '').toLowerCase();
    if (!name) continue;
    caps.add('llm_inference');
    if (/embed|bge-|nomic/.test(name)) caps.add('embedding');
    if (/vision|llava|-vl|qwen2-vl/.test(name)) caps.add('vision');
    if (/code|coder|codellama/.test(name)) caps.add('code');
    if (/math|deepseek-r1|qwq/.test(name)) caps.add('mathematical_reasoning');
    if (/doc|ocr/.test(name)) caps.add('document_analysis');
  }
  return Array.from(caps);
}

/**
 * Scheduling preference for a company box: approved backends first, fastest
 * measured first, and NEVER an external one (D2 is enforced separately — this
 * only orders what is already allowed).
 */
// D6: the default measurement source. Lazy require + try/catch — a
// scheduling function must never crash because a measurement stick failed
// to load; it degrades to "no measurements" and says so via tps_source.
function _defaultPerfRows() {
  try { return require('./perf').ranking(); } catch (_e) { return []; }
}

/**
 * Join ONE backend onto the measured rows.
 *
 * Tiers, strongest first:
 *   3  node+model exact — the backend named its node; ONLY its own rows
 *      count. No fallback: borrowing a sibling's row is exactly the
 *      sibling-borrowing bug (a model that failed 6/6 must not look fast).
 *   2  model exact — the backend has no node id; best tps across bees,
 *      labelled join:'model' so a caller can see it may be another box.
 *   1  model fragment — ids drift ('gemma-4' vs 'gemma-4-E2B'); best tps,
 *      labelled join:'model_fragment' (weakest claim on truth).
 *   no match → null (never-measured, not measured-zero).
 */
function _measure(b, perfRows) {
  if (!Array.isArray(perfRows) || perfRows.length === 0) return null;
  const model = String(b.model || '').toLowerCase();
  const node = b.node ? String(b.node) : null;
  if (!model && !node) return null;

  let best = null;
  let bestRank = 0;
  let bestJoin = '';
  for (const r of perfRows) {
    if (!r) continue;
    const rm = String(r.model || '').toLowerCase();
    const rn = r.node ? String(r.node) : null;
    let rank = 0;
    let join = '';
    if (node) {
      // The backend names its node: ONLY an exact node+model row counts.
      if (rn === node && model && rm === model) { rank = 3; join = 'node+model'; }
      else continue;
    } else if (model && rm === model) {
      rank = 2; join = 'model';
    } else if (model && rm && (rm.includes(model) || model.includes(rm))) {
      rank = 1; join = 'model_fragment';
    } else {
      continue;
    }
    const tps = Number(r.tps) || 0;
    // Within a tier prefer the FASTER row; across tiers the stronger join
    // wins outright (tier beats tps — the key is part of the evidence).
    // join is tracked LOCALLY: stamping it on r would mutate the caller's
    // perf rows (input data is never written to).
    if (rank > bestRank || (rank === bestRank && (!best || tps > (Number(best.tps) || 0)))) {
      best = r;
      bestRank = rank;
      bestJoin = join;
    }
  }
  if (!best) return null;
  return {
    tps: Number(best.tps) || 0,
    node: best.node || null,
    model: best.model || null,
    via: best.via || null,
    samples: Number(best.samples) || 0,
    latency_ms: Number(best.latency_ms) || 0,
    ttfb_ms: best.ttfb_ms == null ? null : Number(best.ttfb_ms),
    join: bestJoin,
  };
}

/**
 * D6 in one function: order by EFFECTIVE throughput, carrying provenance.
 *
 * - a backend's own MEASUREMENT overrides its own claim (config is a
 *   rumor, perf is evidence);
 * - across backends the sort is pure value — exploration policy
 *   (epsilon-greedy) belongs to the caller, router.js already has it;
 * - tps_source says which number you are reading: measured · claimed ·
 *   none. 'none' sorts as 0 — never measured is the weakest number.
 *
 * perfRows defaults to perf.ranking() (live); pass [] to force
 * claim-only, or fixtures to test.
 */
function orderBackends(backends, { policy = null, perfRows = undefined } = {}) {
  const p = policy || privacyMode.current();
  const measured = perfRows === undefined ? _defaultPerfRows() : perfRows;
  const rows = (Array.isArray(backends) ? backends : []).map((b) => {
    const url = b.url || b.probe || '';
    const c = classifyTarget(url, { policy: p });
    const m = _measure(b, measured);
    const claimed = Number(b.tps) || 0;
    return {
      ...b,
      allowed: c.allowed,
      category: c.category,
      reason: c.reason,
      tps: m ? m.tps : claimed,
      tps_claimed: claimed || null,
      tps_source: m ? 'measured' : (claimed ? 'claimed' : 'none'),
      measured: m,
    };
  });
  // allowed first, then by effective throughput descending (unknown = last)
  rows.sort((a, b) => {
    if (a.allowed !== b.allowed) return a.allowed ? -1 : 1;
    const ta = Number(a.tps) || 0;
    const tb = Number(b.tps) || 0;
    return tb - ta;
  });
  return rows;
}

/**
 * D7: the honest capacity picture — host (system-metrics) + per-model
 * throughput (perf), joined in ONE call.
 *
 * Injectables: getGpu (system-metrics rowFor's probe seam) and perfRows.
 * Defaults probe the real box and read live perf. NEVER throws: a
 * measurement function that crashes takes a status door with it.
 *
 * @returns {Promise<object>} { ok, host|null, host_reason, models[],
 *   measured_models, note?, generated_at }
 */
async function capacity({ getGpu = undefined, perfRows = undefined } = {}) {
  let host = null;
  try {
    const sys = require('./system-metrics');
    host = getGpu === undefined ? await sys.rowFor() : await sys.rowFor(getGpu);
  } catch (_e) {
    host = null;   // fail OPEN with a reason — this is a reading, not a gate
  }
  let rows = perfRows;
  if (rows === undefined) rows = _defaultPerfRows();

  // One row per model: the FASTEST measured pair for that model.
  const byModel = new Map();
  for (const r of (Array.isArray(rows) ? rows : [])) {
    if (!r || !r.model) continue;
    const key = String(r.model).toLowerCase();
    const cur = byModel.get(key);
    if (!cur || (Number(r.tps) || 0) > (Number(cur.tps) || 0)) byModel.set(key, r);
  }

  return {
    ok: true,
    host: host ? {
      load1: host.load1 ?? null,
      load5: host.load5 ?? null,
      per_core: host.per_core ?? null,
      free_ratio: host.free_ratio ?? null,
      // "N/A" GPU → available:false, NOT utilization 0 (D7).
      gpu: (host.gpu_util == null)
        ? { available: false, reason: 'no GPU measurement — null, not zero' }
        : {
            available: true,
            utilization_percent: host.gpu_util,
            memory_used_mb: host.gpu_mem_used ?? null,
            memory_total_mb: host.gpu_mem_total ?? null,
          },
      jobs_active: host.jobs_active ?? null,
      sampled_at: host.recorded_at || null,
    } : null,
    host_reason: host ? null : 'host probe failed — no data, not zero',
    models: [...byModel.values()].map((r) => ({
      model: r.model,
      tps: r.tps ?? null,
      latency_ms: r.latency_ms ?? null,
      ttfb_ms: r.ttfb_ms ?? null,   // null (not 0) when never measured
      samples: Number(r.samples) || 0,
      node: r.node || null,
      via: r.via || null,
    })),
    measured_models: byModel.size,
    note: byModel.size
      ? undefined
      : 'no throughput measured yet — no data, not zero speed',
    generated_at: new Date().toISOString(),
  };
}

module.exports = {
  DEFAULT_PORTS,
  ComputeError,
  classifyTarget,
  allowedEndpoints,
  assertNoExternalFallback,
  createLedger,
  capabilitiesFor,
  orderBackends,
  capacity,
};
