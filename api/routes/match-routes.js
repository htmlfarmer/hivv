// api/routes/match-routes.js — HTTP surface for HIVV-MATCH (HIVV_MATCH_PLAN.md §5.1).
// Mounted at /api by server.js (inject pattern, same as capability-routes):
//
//   const MatchRoutes = require('./routes/match-routes');
//   MatchRoutes.inject(orch, pool);
//   app.use('/api', MatchRoutes);
//
//   POST /api/match              {query, top_k?, kinds?} → ranked results + match_id
//   POST /api/match/:id/feedback {outcome, chosen?}      → closes the learning loop
//   GET  /api/match/ontology     the concept table (public, cacheable)
//   GET  /api/match/log          recent matches + outcomes (operator only)
//
// LAWS kept here:
//   * policy gate on the match call (capability local.computation — read-only,
//     allow-tier, but the receipt X-Hivv-Policy still ships like everywhere).
//   * the response echoes the caller's own query-derived facts (concepts,
//     digest) — the STORE keeps digest + vector only (lib/match.js law 2).
//   * feedback writes only the caller's row; it cannot settle someone else's
//     match differently — the match_id IS the capability to settle it.

const express = require('express');
const crypto = require('crypto');
const router = express.Router();

const policy = require('../lib/policy');
const matchLib = require('../lib/match');
const ont = require('../lib/match-ontology');

let orchestrator = null;
let pool = null;
let keyScopes = null;   // server.js keyScopesOf — a signed identity is what
                        // makes 'hive' cards visible (mind.js law 5)
router.inject = (orch, p, ks) => {
  orchestrator = orchestrator || orch;
  if (p !== undefined) { pool = p; matchLib.init(p); }
  if (ks) keyScopes = ks;
};

// ── per-requester limiter (public endpoint — relay.js pattern) ────────────
const WINDOW_MS = 60 * 1000;
const MATCH_MAX = 30;   // matches / minute / requester
const FB_MAX = 60;      // feedback / minute / requester
const hits = new Map();

function _limit(key, max) {
  const now = Date.now();
  const arr = (hits.get(key) || []).filter((t) => now - t < WINDOW_MS);
  arr.push(now);
  hits.set(key, arr);
  return { allowed: arr.length <= max, remaining: Math.max(0, max - arr.length) };
}
setInterval(() => {
  const cutoff = Date.now() - WINDOW_MS;
  for (const [k, arr] of hits) {
    const keep = arr.filter((t) => t > cutoff);
    if (keep.length) hits.set(k, keep); else hits.delete(k);
  }
}, 60000).unref();

function _requester(req) {
  return String(req.headers['x-visitor-id'] || req.ip || 'anon').slice(0, 128);
}

function _liveNodes() {
  if (!orchestrator || !orchestrator.nodes) return [];
  const out = [];
  for (const n of orchestrator.nodes.values()) {
    // isLive is the ONE truth for "alive" (AGENTS.md) — a stale bee must not
    // be indexed as capacity
    if (typeof orchestrator.isLive === 'function') {
      if (orchestrator.isLive(n)) out.push(n);
    } else if (n.status !== 'offline') out.push(n);
  }
  return out;
}

// ── operator check (provenance-routes pattern) ─────────────────────────────
function _controlToken() {
  if (process.env.HIVV_CONTROL_TOKEN) return process.env.HIVV_CONTROL_TOKEN;
  try {
    const fs = require('fs');
    const path = require('path');
    const t = fs.readFileSync(path.join(__dirname, '..', '.control-token'), 'utf8').trim();
    return t || '';
  } catch (_e) { return ''; }
}
function _isLocal(req) {
  const ip = req.ip || req.connection?.remoteAddress || '';
  return ip.includes('127.0.0.1') || ip.includes('::1') || ip.includes('localhost');
}
function _isAdmin(req) {
  const tok = _controlToken();
  const given = req.headers['x-control-token'] || req.query?.token;
  if (_isLocal(req)) return true;
  if (!tok || !given) return false;
  try {
    const a = Buffer.from(tok), b = Buffer.from(String(given));
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  } catch (_e) { return false; }
}

// ── POST /api/match ────────────────────────────────────────────────────────
router.post('/match', express.json({ limit: '64kb' }), async (req, res) => {
  const rl = _limit(`m:${_requester(req)}`, MATCH_MAX);
  if (!rl.allowed) {
    res.set('Retry-After', '60');
    return res.status(429).json({ error: 'match rate limit — 30/min' });
  }
  const body = req.body || {};
  const query = typeof body.query === 'string' ? body.query.trim() : '';
  if (!query) return res.status(400).json({ error: 'query is required' });

  // gate: read-only local computation (allow-tier) — the receipt still ships
  try {
    const verdict = await policy.gate({
      capability: 'local.computation',
      principal: _requester(req),
      transport: 'http',
      via: 'match',
    });
    res.set('X-Hivv-Policy', `${String(verdict.verdict || '').toUpperCase()} ${verdict.rule || ''}`.trim());
    if (verdict.verdict === 'deny') {
      return res.status(403).json({ error: 'match denied: ' + (verdict.rule || 'policy') });
    }
    // 'ask' on a read-only matcher would be noise — local.computation is
    // allow-tier by registry, so an ASK here means an operator tightened it:
    // honour it (MAYBE path), never sneak past a human's rule.
    if (verdict.verdict === 'ask') {
      return res.status(202).json({
        error: 'match pending approval',
        grant_id: verdict.grant_id || null,
        hint: verdict.grant_id ? `hivv approve ${verdict.grant_id}` : 'hivv approve --list',
      });
    }
  } catch (e) {
    console.warn('[MATCH] policy gate unavailable:', e.message);
    // fail-OPEN is for chat (risk 1); a matcher is equally harmless, but say so
    res.set('X-Hivv-Policy', 'ALLOW local:offline-fallback');
  }

  // a signed identity is what may see 'hive' cards; the header claiming to
  // be one is never enough (prefs law — x-visitor-id is spoofable)
  let identified = false;
  if (keyScopes) {
    try { identified = (await keyScopes(req)).length > 0; } catch (_e) { identified = false; }
  }
  try {
    const out = await matchLib.match({
      query,
      topK: Number(body.top_k) || 10,
      kinds: Array.isArray(body.kinds) && body.kinds.length ? body.kinds : null,
      nodes: _liveNodes(),
      principal: _requester(req),
      log: true,
      identified,
    });
    res.set('X-Hivv-Match-Id', out.match_id || '');
    res.json({
      match_id: out.match_id,
      engine: out.engine,
      query_digest: out.query_digest,
      concepts: out.concepts,
      bucket: out.bucket,
      results: out.results,
      weights: out.weights,
      ms: out.ms,
      how: 'score = clamp01((0.50·semantic + 0.28·lexical + 0.22·ontology) × mult); '
        + 'mult from learned outcomes, clamped [0.80, 1.25]',
      feedback: out.match_id
        ? `POST /api/match/${out.match_id}/feedback {"outcome":"success"|"failure"}`
        : null,
    });
  } catch (e) {
    const code = e.status || 500;
    res.status(code).json({ error: e.message });
  }
});

// ── POST /api/match/:id/feedback — THE LEARNING DOOR ──────────────────────
router.post('/match/:id/feedback', express.json({ limit: '8kb' }), async (req, res) => {
  const rl = _limit(`f:${_requester(req)}`, FB_MAX);
  if (!rl.allowed) {
    res.set('Retry-After', '60');
    return res.status(429).json({ error: 'feedback rate limit — 60/min' });
  }
  const id = String(req.params.id || '');
  if (!/^[0-9a-f-]{36}$/i.test(id)) {
    return res.status(400).json({ error: 'match_id must be a uuid' });
  }
  const outcome = req.body?.outcome;
  if (outcome !== 'success' && outcome !== 'failure') {
    return res.status(400).json({ error: 'outcome must be "success" or "failure"' });
  }
  const chosen = typeof req.body?.chosen === 'string'
    ? req.body.chosen.slice(0, 128) : null;

  const before = await matchLib.getMatch(id);
  if (!before) return res.status(404).json({ error: 'match not found' });

  try {
    const row = await matchLib.settle(id, outcome === 'success', 'feedback', chosen);
    const bucket = row.bucket
      || (Array.isArray(row.concepts) ? row.concepts.slice(0, 2).join('+') : '');
    const docKey = chosen || (Array.isArray(row.results) && row.results.length
      ? row.results[0].key : null);
    const wk = matchLib.weightKey(bucket, docKey || '');
    const w = (await matchLib.getWeights([wk])).get(wk) || { success: 0, fail: 0 };
    res.json({
      ok: true,
      match_id: id,
      outcome: row.outcome,
      source: row.outcome_source,
      weight_key: wk,
      success: w.success,
      fail: w.fail,
      posterior: Math.round(matchLib.posterior(w.success, w.fail) * 1000) / 1000,
      multiplier: Math.round(matchLib.multiplier(
        matchLib.posterior(w.success, w.fail)) * 1000) / 1000,
      note: 'recorded — the next similar match is nudged by this, bounded [0.80, 1.25]',
    });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ── GET /api/match/ontology — what the hive knows how to mean ─────────────
router.get('/match/ontology', (_req, res) => {
  res.set('Cache-Control', 'public, max-age=300');
  res.json({
    concepts: ont.all(),
    verb_count: Object.keys(ont.VERBS).length,
    parent_discount: ont.PARENT_DISCOUNT,
    verb_weight: ont.VERB_WEIGHT,
    note: 'HIVV-MATCH resolves text to these concepts; scoring lives in api/lib/match.js',
  });
});

// ── GET /api/match/log — is it learning? (operator only) ──────────────────
router.get('/match/log', async (req, res) => {
  if (!_isAdmin(req)) return res.status(403).json({ error: 'operator only' });
  const limit = Math.min(Number(req.query.limit) || 50, 200);
  try {
    const rows = pool ? await _sqlRecent(limit)
      : matchLib._memLog().slice(0, limit).map(_publicRow);
    const weights = await _topWeights(20);
    // K2.1: the aggregate nobody computed — rows without a rate is a
    // ledger, not an evaluation. Same window law: rate carries n, null at 0.
    const stats = await matchLib.settleStats({ days: Number(req.query.days) || 30 });
    return res.json({ matches: rows, weights, stats, count: rows.length });
  } catch (e) {
    return res.status(500).json({ error: e.message });
  }
});

// K2.1: the settle rate ALONE — small enough for a panel or a CLI line,
// without shipping 200 rows. Operator-gated like its parent (per-query
// detail sits behind the same door).
router.get('/match/settle-stats', async (req, res) => {
  if (!_isAdmin(req)) return res.status(403).json({ error: 'operator only' });
  try {
    res.json(await matchLib.settleStats({ days: Number(req.query.days) || 30 }));
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// K2.8: precision/recall@k against the LABELED fixture (eval-suites/
// retrieval/labeled.json). Operator-only: it exposes which docs rank for which
// query — query text never travels (the fixture lives on disk), but the
// ranking shape is operator detail, not a public projection.
router.get('/match/retrieval-eval', async (req, res) => {
  if (!_isAdmin(req)) return res.status(403).json({ error: 'operator only' });
  try {
    const out = await matchLib.retrievalEval({ k: Number(req.query.k) || undefined });
    res.json(out);
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

async function _sqlRecent(limit) {
  const r = await pool.query(
    `SELECT match_id, query_digest, query_len, concepts, engine, outcome,
            outcome_source, chosen, created_at, updated_at,
            jsonb_array_length(results) AS result_count
       FROM hivv_match_log
      ORDER BY created_at DESC
      LIMIT $1`, [limit]);
  return r.rows.map(_publicRow);
}

async function _topWeights(limit) {
  if (pool) {
    const r = await pool.query(
      `SELECT key, success, fail, updated_at FROM hivv_match_weights
        ORDER BY (success + fail) DESC LIMIT $1`, [limit]);
    return r.rows.map((w) => ({
      key: w.key, success: +w.success, fail: +w.fail,
      posterior: Math.round(matchLib.posterior(+w.success, +w.fail) * 1000) / 1000,
      updated_at: w.updated_at,
    }));
  }
  const mem = matchLib._memWeights();
  return [...mem.entries()]
    .map(([key, w]) => ({
      key, success: w.success, fail: w.fail,
      posterior: Math.round(matchLib.posterior(w.success, w.fail) * 1000) / 1000,
    }))
    .sort((a, b) => (b.success + b.fail) - (a.success + a.fail))
    .slice(0, limit);
}

function _publicRow(r) {
  // NO raw query exists to leak (law 2) — digest, concepts, scores only
  return {
    match_id: r.match_id,
    query_digest: r.query_digest,
    query_len: r.query_len,
    concepts: r.concepts,
    result_count: r.result_count != null ? r.result_count
      : (Array.isArray(r.results) ? r.results.length : 0),
    engine: r.engine,
    outcome: r.outcome,
    outcome_source: r.outcome_source,
    chosen: r.chosen,
    created_at: r.created_at,
    updated_at: r.updated_at,
  };
}

module.exports = router;
