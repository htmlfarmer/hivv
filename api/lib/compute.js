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
function orderBackends(backends, { policy = null } = {}) {
  const p = policy || privacyMode.current();
  const rows = (Array.isArray(backends) ? backends : []).map((b) => {
    const url = b.url || b.probe || '';
    const c = classifyTarget(url, { policy: p });
    return { ...b, allowed: c.allowed, category: c.category, reason: c.reason };
  });
  // allowed first, then by measured throughput descending (unknown = last)
  rows.sort((a, b) => {
    if (a.allowed !== b.allowed) return a.allowed ? -1 : 1;
    const ta = Number(a.tps) || 0;
    const tb = Number(b.tps) || 0;
    return tb - ta;
  });
  return rows;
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
};
