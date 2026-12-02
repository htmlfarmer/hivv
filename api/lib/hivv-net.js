// api/lib/hivv-net.js — HIVV-NET's hot path: pure JS scoring, no torch.
// Plan: HIVV_NET_PLAN.md §5/§6. Python trains (ml/), Node scores.
//
// Reads three artifacts from $HIVV_DATA_DIR/hivv-net/ (state-dir law — they
// are derived files and never live in git):
//   manifest.json    graph_hash, trained_at, metrics, sha256 of the two below
//   weights.json     the request tower: encoder stats + 3 linear transforms
//   embeddings.json  precomputed vectors for every non-request node
//
// THE LAWS THIS FILE KEEPS:
//   1. ABSENT = NEUTRAL = NO LIE. No files / stale / corrupt / hash mismatch /
//      every other failure collapses to state 'absent' and score null. A
//      missing model never pretends to be a score of zero (null is not 0),
//      and it never throws into the request path (fail-open, like policy).
//   2. The factor only RANKS candidates that already passed the gates.
//   3. Integrity: manifest sha256 must match the files on disk — an edited
//      artifact is refused, not executed.
//   4. The math is EXACTLY model.py's request_tower(): enc -> relu(W1) -> W2
//      with the neighbor term zeroed (the train/serve rule). Parity with the
//      Python side is pinned by tests/test_hivv_net.py (both directions).
//
// Failure retries are rate-limited: an absent model costs one stat() per
// 30 s, not one per request.

'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const MANIFEST_SCHEMA = 'hivv-net.manifest.v1';
const WEIGHTS_SCHEMA = 'hivv-net.weights.v1';
const EMBEDDINGS_SCHEMA = 'hivv-net.embeddings.v1';
const RETRY_MS = 30_000;
const DEFAULT_MAX_AGE_DAYS = 14;

let cache = null;        // { manifest, weights, vectors: Map, dir }
let lastError = null;    // why we are neutral — the dry-run prints this
let lastAttemptMs = 0;

function dataDir() {
  if (process.env.HIVV_DATA_DIR) return process.env.HIVV_DATA_DIR;
  const home = require('os').homedir();
  if (process.platform === 'darwin') {
    return path.join(home, 'Library', 'Application Support', 'hivv');
  }
  if (process.platform === 'win32') {
    return path.join(process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local'), 'hivv');
  }
  return path.join(home, '.local', 'share', 'hivv');
}

function baseDir(opts) {
  return (opts && opts.dir) || path.join(dataDir(), 'hivv-net');
}

function sha256File(p) {
  return crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
}

function fail(reason) {
  lastError = reason;
  cache = null;
  return null;
}

/**
 * Load (and cache) the three artifacts. Never throws.
 * Returns the cache object or null (absent -> the factor stays neutral).
 */
function load(opts) {
  opts = opts || {};
  if (cache && !opts.force) return cache;
  const now = Date.now();
  if (!cache && lastError && !opts.force && now - lastAttemptMs < RETRY_MS) {
    return null; // rate-limited retry: absent must not become per-request I/O
  }
  lastAttemptMs = now;
  try {
    const dir = baseDir(opts);
    const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
    if (manifest.schema !== MANIFEST_SCHEMA) {
      return fail('manifest schema ' + manifest.schema);
    }
    const trained = Date.parse(manifest.trained_at);
    if (!Number.isFinite(trained)) return fail('manifest trained_at unparseable');
    const maxAge = (opts.maxAgeDays != null ? opts.maxAgeDays : DEFAULT_MAX_AGE_DAYS) * 86400000;
    if (now - trained > maxAge) {
      return fail('stale: trained ' + Math.round((now - trained) / 86400000) + 'd ago');
    }
    const wPath = path.join(dir, manifest.files.weights.name);
    const ePath = path.join(dir, manifest.files.embeddings.name);
    if (sha256File(wPath) !== manifest.files.weights.sha256) return fail('weights.json sha256 mismatch');
    if (sha256File(ePath) !== manifest.files.embeddings.sha256) return fail('embeddings.json sha256 mismatch');
    const weights = JSON.parse(fs.readFileSync(wPath, 'utf8'));
    const embeddings = JSON.parse(fs.readFileSync(ePath, 'utf8'));
    if (weights.schema !== WEIGHTS_SCHEMA) return fail('weights schema ' + weights.schema);
    if (embeddings.schema !== EMBEDDINGS_SCHEMA) return fail('embeddings schema ' + embeddings.schema);
    const vectors = new Map();
    for (const id of Object.keys(embeddings.vectors)) {
      vectors.set(id, Float64Array.from(embeddings.vectors[id]));
    }
    lastError = null;
    // home_profile is the P6 combination substrate: capability adjacency +
    // gpu_count, GRAPH TRUTH (absent in artifacts older than 2026-11-29 ->
    // combos answer null, vectors/scoring unaffected).
    const profile = embeddings.home_profile
      ? new Map(Object.entries(embeddings.home_profile)) : null;
    // P7: the refresh receipt — best-effort, never fatal. A FAILED refresh
    // must become visible in the dry-run long before the 14-day horizon
    // silently neutralizes the factor.
    let refresh = null;
    try {
      refresh = JSON.parse(fs.readFileSync(path.join(dir, 'refresh.json'), 'utf8'));
    } catch (e) {
      refresh = (e && e.code === 'ENOENT') ? null
        : { ok: null, error: 'refresh.json unreadable' };
    }
    cache = { manifest, weights, vectors, profile, refresh, dir };
    return cache;
  } catch (e) {
    return fail(e && e.code === 'ENOENT' ? 'no model files' : (e.name + ': ' + e.message));
  }
}

// ── the math (model.py request_tower, element for element) ──────────────────

function matVec(t, v, bias) {
  const rows = t.shape[0];
  const cols = t.shape[1];
  const d = t.data;
  const out = new Float64Array(rows);
  for (let j = 0; j < rows; j++) {
    let s = bias ? bias[j] : 0;
    const off = j * cols;
    for (let i = 0; i < cols; i++) s += d[off + i] * v[i];
    out[j] = s;
  }
  return out;
}

function reluInPlace(v) {
  for (let i = 0; i < v.length; i++) if (v[i] < 0) v[i] = 0;
  return v;
}

function pushZeros(parts, n) {
  const a = new Float64Array(n);
  parts.push(a);
  return a;
}

/**
 * Request features -> the 64-d request embedding (the tower).
 * features: {capability, route_mode, endpoint, total_tokens, hour, age_days,
 *            tools: [names]}
 * Returns null when no model is loaded (never throws).
 */
function encode(features) {
  const c = load();
  if (!c) return null;
  try {
    const enc = c.weights.request_encoder;
    // exported WITHOUT a tower (graph had no request nodes): affinity is
    // neutral by absence — say null, do not throw or fake a direction
    if (!enc) return null;
    const f = features || {};
    const parts = [];

    // numerics: (raw - mean) / std, masked to 0 when unknown (law 3 in JS)
    const nNum = enc.num_names.length;
    if (nNum) {
      const z = new Float64Array(nNum);
      const known = new Float64Array(nNum);
      for (let j = 0; j < nNum; j++) {
        const v = f[enc.num_names[j]];
        if (typeof v === 'number' && Number.isFinite(v)) {
          z[j] = (v - enc.num_mean[j]) / enc.num_std[j];
          known[j] = 1;
        }
      }
      parts.push(z, known);
    }
    // bools (the request spec has none today; kept for contract parity)
    const nBool = enc.bool_names.length;
    if (nBool) {
      const bv = new Float64Array(nBool);
      const bk = new Float64Array(nBool);
      for (let j = 0; j < nBool; j++) {
        const v = f[enc.bool_names[j]];
        if (typeof v === 'boolean') { bv[j] = v ? 1 : 0; bk[j] = 1; }
      }
      parts.push(bv, bk);
    }
    // categoricals: vocab.indexOf(v) + 1 (0 = UNK, same as torch)
    const catDim = c.weights.cat_dim;
    for (let j = 0; j < enc.cat_names.length; j++) {
      const vocab = enc.cat_vocabs[enc.cat_names[j]] || [];
      const raw = f[enc.cat_names[j]];
      let idx = 0;
      if (raw != null) {
        const at = vocab.indexOf(String(raw));
        if (at >= 0) idx = at + 1;
      }
      const emb = enc.cat_emb[j];
      const row = new Float64Array(catDim);
      const off = idx * catDim;
      for (let i = 0; i < catDim; i++) row[i] = emb.data[off + i];
      parts.push(row);
    }
    // lists: multi-hot over the vocab (unknown items are ignored, like torch)
    const listParts = [];
    let width = 0;
    for (const nm of enc.list_names) width += (enc.list_vocabs[nm] || []).length;
    if (width) {
      const mh = pushZeros(listParts, width);
      let col = 0;
      for (const nm of enc.list_names) {
        const vocab = enc.list_vocabs[nm] || [];
        const items = f[nm];
        if (Array.isArray(items)) {
          for (const it of items) {
            const at = vocab.indexOf(String(it));
            if (at >= 0) mh[col + at] = 1;
          }
        }
        col += vocab.length;
      }
      parts.push(mh);
    }

    // NOTE: parts.map(Array.from) would pass the INDEX as Array.from's mapFn
    // argument and throw — map with an arrow, always.
    let h = parts.length
      ? Float64Array.from([].concat(...parts.map(p => Array.from(p))))
      : new Float64Array(0);
    h = reluInPlace(matVec(enc.proj, h, enc.proj_bias));
    h = reluInPlace(matVec(c.weights.sage1_self, h, c.weights.sage1_bias));
    h = matVec(c.weights.sage2_self, h, c.weights.sage2_bias);
    return h;
  } catch (e) {
    lastError = 'encode: ' + e.message;
    return null;
  }
}

function cosine(a, b) {
  let dot = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i++) { dot += a[i] * b[i]; na += a[i] * a[i]; nb += b[i] * b[i]; }
  if (na <= 0 || nb <= 0) return null;   // a zero vector has no direction
  return dot / (Math.sqrt(na) * Math.sqrt(nb));
}

function homeVector(homeKey) {
  const c = load();
  if (!c || !homeKey) return null;
  const id = String(homeKey).includes(':') ? String(homeKey) : 'home:' + homeKey;
  return c.vectors.get(id) || null;
}

/** affinity of ONE home for an already-encoded request -> [0,1] | null. */
function affinityOf(homeKey, hReq) {
  if (!hReq) return null;
  const hv = homeVector(homeKey);
  if (!hv) return null;                 // unknown home: no data, NOT zero
  const cos = cosine(hReq, hv);
  if (cos == null) return null;
  return Math.max(0, Math.min(1, (cos + 1) / 2));
}

/** Convenience: encode + score in one call (tests, one-off queries). */
function affinity(features, homeKey) {
  return affinityOf(homeKey, encode(features));
}

/**
 * P6 — COMBINATION SELECTION (HIVV_NET_PLAN §8): a request that needs a SET
 * of capabilities gets a small SET of homes whose union covers them.
 *
 * THE SPLIT THAT KEEPS IT HONEST: coverage comes from home_profile — the
 * same has_capability edges routing's capability gate derives — while
 * affinity only RANKS homes that actually hold the capability. A missing
 * model therefore changes the ORDER, never the coverage claim; an
 * impossible need is REPORTED in uncovered, never silently dropped (the
 * no-data law applied to teams).
 *
 * Greedy weighted set cover, deterministic (eligible sorted; ties go to the
 * earlier home id). opts: { features (request features for affinity),
 * homes (eligible subset), minGpu (require proven GPU — unknown gpu_count
 * never counts as a GPU) }.
 * Returns null when there is no profile to answer from.
 */
function selectCombo(needs, opts) {
  opts = opts || {};
  const c = load();
  if (!c || !c.profile || !Array.isArray(needs)) return null;
  const want = [];
  const seen = new Set();
  for (const n of needs) {
    if (n == null) continue;
    let id = String(n).trim().toLowerCase();
    if (!id) continue;
    if (id.indexOf(':') < 0) id = 'capability:' + id;
    if (!seen.has(id)) { seen.add(id); want.push(id); }
  }
  if (!want.length) return null;
  let eligible = (Array.isArray(opts.homes) && opts.homes.length
    ? opts.homes.map(h => (String(h).indexOf(':') >= 0 ? String(h) : 'home:' + h))
    : Array.from(c.profile.keys())
  ).filter(h => c.profile.has(h));
  if (opts.minGpu != null && Number.isFinite(Number(opts.minGpu)) && Number(opts.minGpu) > 0) {
    const need = Number(opts.minGpu);
    eligible = eligible.filter(h => {
      const g = c.profile.get(h).gpu_count;
      return typeof g === 'number' && g >= need;   // unknown != proven
    });
  }
  eligible = eligible.sort();
  const hReq = opts.features ? encode(opts.features) : null;
  const aff = new Map();
  for (const h of eligible) aff.set(h, affinityOf(h, hReq)); // null w/o model
  const AFFINITY_WEIGHT = 0.25;  // ranks within coverage; can never BUY coverage
  const uncovered = new Set(want);
  const picked = [];
  while (uncovered.size) {
    let best = null;
    let bestScore = 0;
    let bestAff = -1;
    for (const h of eligible) {
      if (picked.some(p => p.home === h)) continue;
      const caps = c.profile.get(h).caps || [];
      const cov = caps.filter(x => uncovered.has(x));
      if (!cov.length) continue;
      const a = aff.get(h);
      const av = a == null ? 0 : a;
      const score = cov.length + AFFINITY_WEIGHT * av;
      if (score > bestScore || (score === bestScore && av > bestAff)) {
        best = h; bestScore = score; bestAff = av;
      }
    }
    if (best == null) break;
    const a = aff.get(best);
    const cov = (c.profile.get(best).caps || []).filter(x => uncovered.has(x));
    picked.push({ home: best, covers: cov, affinity: a == null ? null : +a.toFixed(4) });
    for (const x of cov) uncovered.delete(x);
  }
  const covered = want.filter(w => !uncovered.has(w));
  return {
    needs: want,
    covered,
    uncovered: Array.from(uncovered),
    coverage: +(covered.length / want.length).toFixed(4),
    homes: picked,
    source: hReq ? 'profile+affinity' : 'profile',
    graph_hash: c.manifest.graph_hash,
  };
}

// K1.5: the model's LIVE state as gauges (last-value is the right
// primitive — "is it loaded right now", not "how many times asked").
// A refresh receipt is counted ONCE per finished_at: state() runs on every
// dry-run, and counting reads would fake a refresh storm.
let _countedRefreshAt = null;
function _observeNetState(out) {
  try {
    const t = require('./telemetry');
    t.gauge('hivv_net_state', { state: out.state }, out.state === 'loaded' ? 1 : 0);
    if (out.state === 'loaded' && Number.isFinite(out.age_days)) {
      t.gauge('hivv_net_age_days', {}, out.age_days);
    }
    const fin = out.refresh && out.refresh.finished_at;
    if (fin && fin !== _countedRefreshAt) {
      _countedRefreshAt = fin;
      t.counter('hivv_net_refresh_total', { outcome: out.refresh.ok ? 'ok' : 'error' });
    }
  } catch (_e) { /* telemetry must never break a state read */ }
}

/** Everything the dry-run needs to explain HIVV-NET's state (never throws). */
function state(opts) {
  try {
    const c = load(opts);
    if (!c) {
      const absent = { state: 'absent', source: 'absent', factor: 'affinity',
               formula: '(cos+1)/2', error: lastError, graph_hash: null,
               trained_at: null, metrics: null, homes: null, refresh: null };
      _observeNetState(absent);
      return absent;
    }
    const m = c.manifest;
    const out = {
      state: 'loaded', source: 'file', factor: 'affinity', formula: '(cos+1)/2',
      error: null,
      graph_hash: m.graph_hash,
      trained_at: m.trained_at,
      age_days: Math.round((Date.now() - Date.parse(m.trained_at)) / 86400000 * 10) / 10,
      metrics: m.metrics || null,
      trained_on: m.trained_on || null,
      homes: m.counts ? m.counts.homes : null,
      refresh: c.refresh || null,
    };
    _observeNetState(out);
    return out;
  } catch (e) {
    const failed = { state: 'absent', source: 'absent', factor: 'affinity',
             formula: '(cos+1)/2', error: e.message, graph_hash: null,
             trained_at: null, metrics: null, homes: null, refresh: null };
    _observeNetState(failed);
    return failed;
  }
}

/** Tests only: drop the cache so the next call re-reads disk. */
function reset() {
  cache = null;
  lastError = null;
  lastAttemptMs = 0;
}

// ==========================================================================
// K2.5 — SERVING-QUALITY SIGNAL (advisory, beside the frozen metrics)
// ==========================================================================
// The manifest metrics (h1_val_auc, h2_val) are TRAINING-TIME and go stale
// silently — only age_days says so. This answers a serving question
// instead: of the traffic the hub actually served recently, how much of it
// landed on homes the GRAPH KNOWS (so affinity could have spoken at all),
// and did those homes answer as well as the ones it does not know?
//
// THE HONEST LIMIT, stated in the payload: this is an ASSOCIATION, not a
// causal effect — known homes may differ from unknown ones for reasons
// that have nothing to do with the graph. It says whether the graph
// COVERS the traffic and whether its coverage tracks outcomes; it does
// not prove the factor helped. Per-request affinity joins need the factor
// to ride the decision (it is dropped after ordering today) — future work.
//
// Advisory by law (plan section 0 law 1): this number informs, it never
// authorizes. Law 2: every rate carries n; null at n=0.

let _pool = null;
/** Wire the pool (local-first: null -> honest refusal, never a fake 0). */
function init(pgPool) { _pool = pgPool || null; }

/**
 * @param {object} opts {days} window over provenance (default 14)
 * @returns {object} {ok, coverage, known, unknown, ...} | {ok:false, need}
 */
function servingQuality(opts = {}) {
  const days = Math.max(1, Math.min(Number(opts.days) || 14, 90));
  if (!_pool) {
    return { ok: false, state: 'absent', need: 'database',
             error: 'no database — serving quality reads provenance outcomes' };
  }
  const c = load(opts);
  if (!c) {
    return { ok: false, state: 'absent', need: 'artifacts',
             error: lastError || 'artifacts absent' };
  }
  const knownNodes = new Set();
  // embeddings keys are '<kind>:<id>' and answering homes live under
  // 'home:' (build_snapshot's keying — the SAME prefix affinityOf reads).
  // The vectors map belongs to the CACHE: a bare `vectors` ReferenceError
  // (module-local inside load()) shipped this to production once, visible
  // only on the pool+artifacts path that local-first tests cannot reach —
  // hence the fixture test in hivv-net-factor.test.js.
  for (const k of c.vectors.keys()) {
    if (k.startsWith('home:')) knownNodes.add(k.slice(5));
  }
  const sql = [
    'SELECT answered_by_node AS node_id,',
    '       count(*)::int AS requests,',
    '       count(*) FILTER (WHERE success = TRUE)::int AS successes',
    '  FROM hivv_request_provenance',
    ' WHERE created_at > NOW() - ($1 || \' days\')::interval',
    '   AND answered_by_node IS NOT NULL',
    ' GROUP BY answered_by_node',
  ].join('\n');
  return _pool.query(sql, [String(days)]).then((r) => {
    let totalReq = 0;
    let knownReq = 0;
    let knownOk = 0;
    let unknownReq = 0;
    let unknownOk = 0;
    const byNode = [];
    for (const row of r.rows) {
      const req = Number(row.requests) || 0;
      const ok = Number(row.successes) || 0;
      const known = knownNodes.has(String(row.node_id));
      totalReq += req;
      if (known) { knownReq += req; knownOk += ok; }
      else { unknownReq += req; unknownOk += ok; }
      byNode.push({ node_id: row.node_id, known, requests: req, successes: ok,
                    rate: req > 0 ? Math.round((ok / req) * 1000) / 1000 : null });
    }
    if (!totalReq) {
      return { ok: false, state: "insufficient_data", n: 0,
               error: 'no answered requests in the window', need: 'provenance rows',
               window_days: days };
    }
    byNode.sort((a, b) => b.requests - a.requests);
    return {
      ok: true, state: "ok",
      window_days: days,
      n: totalReq,
      // how much traffic affinity COULD have ranked at all
      coverage: Math.round((knownReq / totalReq) * 1000) / 1000,
      coverage_n: knownReq,
      known: {
        requests: knownReq, successes: knownOk,
        rate: knownReq > 0 ? Math.round((knownOk / knownReq) * 1000) / 1000 : null,
        n: knownReq,
      },
      unknown: {
        requests: unknownReq, successes: unknownOk,
        rate: unknownReq > 0 ? Math.round((unknownOk / unknownReq) * 1000) / 1000 : null,
        n: unknownReq,
      },
      graph_nodes: knownNodes.size,
      nodes: byNode.slice(0, 25),
      trained_at: c.manifest.trained_at || null,
      graph_hash: c.manifest.graph_hash || null,
      age_days: c.manifest.trained_at
        ? Math.round((Date.now() - Date.parse(c.manifest.trained_at)) / 86400000 * 10) / 10
        : null,
      law: "association, not causation — known homes may differ for reasons beyond the graph; advisory only, never authorization",
    };
  }).catch((e) => ({
    ok: false, state: 'error', need: 'database',
    error: 'query failed: ' + e.message,
  }));
}
module.exports = { load, encode, affinity, affinityOf, homeVector, selectCombo,
                   state, reset, servingQuality, init, MANIFEST_SCHEMA, WEIGHTS_SCHEMA, EMBEDDINGS_SCHEMA };
