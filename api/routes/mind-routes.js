// api/routes/mind-routes.js — HTTP surface for HIVV-MIND (HIVV_MIND_PLAN.md §5.1).
// Mounted at /api by server.js (inject pattern, same as match-routes):
//
//   const MindRoutes = require('./routes/mind-routes');
//   MindRoutes.inject({ pool, orchestrator: orch, keyScopes: keyScopesOf });
//   app.use('/api', MindRoutes);
//
//   POST   /api/mind/cards        publish an advertisement (sanitized at the door)
//   DELETE /api/mind/cards/:id    retract (publisher only; operator any)
//   GET    /api/mind/cards        list  ?kind=&limit=   (visibility-filtered)
//   GET    /api/mind/cards/:id    one card + its declared links
//   POST   /api/mind/search       {query, top_k?}  → MATCH engine, kind=card
//   GET    /api/mind/similar/:id  related cards, same engine + same IDF space
//   POST   /api/mind/links        declare src --kind--> dst (own cards only)
//   GET    /api/mind/links/:id    outgoing + incoming relations
//   GET    /api/mind/solutions/:id  P2: declared + nearest solutions for a problem
//   GET    /api/mind/expertise      P2: who has advertised knowledge of a concept
//   GET    /api/mind/emerging        P3: rising concepts + linear-AE novelty
//   POST   /api/mind/dedupe       {sha256s:[…]}  query-only fingerprints
//   GET    /api/mind/topics       concept frequency across recent cards
//
// LAWS kept here:
//   * policy gate on every door — knowledge.advertise (side-effect/ask) for
//     writes, knowledge.discover (read/allow) for reads — and the
//     X-Hivv-Policy receipt ALWAYS ships (ALLOW names its rule; a 200 with
//     no justification is the failure).
//   * IDENTITY IS VERIFIED, NEVER CLAIMED: principal comes from keyScopesOf
//     (session → signed cookie → proven node secret). The raw x-visitor-id
//     header is spoofable and is never a key (prefs law). Publishing without
//     a verified scope is 403 NO_IDENTITY — an anonymous card has no owner
//     to retract it and no principal to key a grant to.
//   * visibility (public|hive) is enforced inside lib/mind.js on EVERY read
//     path — a hive card is 404 to an anonymous reader, never 403.
//   * write doors carry their own per-IP limiter (the global limiter keys on
//     a client-rotatable header, so a flooder can rotate past it — honey-routes
//     lesson); reads share a 30/min bucket.

const express = require('express');
const crypto = require('crypto');
const router = express.Router();

const policy = require('../lib/policy');
const mind = require('../lib/mind');
const oprf = require('../lib/oprf');

let pool = null;
let orchestrator = null;
let keyScopes = null;          // server.js keyScopesOf(req) → verified scope list

router.inject = (opts = {}) => {
  pool = opts.pool || null;
  orchestrator = opts.orchestrator || null;
  keyScopes = opts.keyScopes || null;
  mind.init(pool);
  mind.setNodeSource(_liveNodes);
};

// ── limiter (match-routes pattern: per-requester sliding window) ───────────
const WINDOW_MS = 60 * 1000;
const WRITE_MAX = 10;   // publishes / links / retracts per minute
const READ_MAX = 30;    // searches / lists per minute
const hits = new Map();
function _limit(key, max) {
  const now = Date.now();
  const arr = (hits.get(key) || []).filter((t) => now - t < WINDOW_MS);
  arr.push(now);
  hits.set(key, arr);
  return { allowed: arr.length <= max };
}
setInterval(() => {
  const cutoff = Date.now() - WINDOW_MS;
  for (const [k, arr] of hits) {
    const keep = arr.filter((t) => t > cutoff);
    if (keep.length) hits.set(k, keep); else hits.delete(k);
  }
}, 60000).unref();

function _requester(req) {   // rate-limit key only — never identity
  return String(req.headers['x-visitor-id'] || req.ip || 'anon').slice(0, 128);
}

// ── identity & operator (match-routes pattern) ─────────────────────────────
async function _scopes(req) {
  if (!keyScopes) return [];
  try { return await keyScopes(req) || []; } catch (_e) { return []; }
}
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
  const ip = req.ip || (req.connection && req.connection.remoteAddress) || '';
  return ip.includes('127.0.0.1') || ip.includes('::1') || ip.includes('localhost');
}
function _isAdmin(req) {
  if (_isLocal(req)) return true;
  const tok = _controlToken();
  const given = req.headers['x-control-token'] || (req.query && req.query.token);
  if (!tok || !given) return false;
  try {
    const a = Buffer.from(tok), b = Buffer.from(String(given));
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  } catch (_e) { return false; }
}

function _nodeIdOf(scopes) {
  const s = scopes.find((x) => String(x).startsWith('node:'));
  return s ? String(s).slice(5) : null;
}

function _liveNodes() {
  if (!orchestrator || !orchestrator.nodes) return [];
  const out = [];
  for (const n of orchestrator.nodes.values()) {
    if (typeof orchestrator.isLive === 'function') {
      if (orchestrator.isLive(n)) out.push(n);
    } else if (n.status !== 'offline') out.push(n);
  }
  return out;
}

// ── the gate (match-routes shape; read the policy, never hardcode it) ──────
async function _gate(req, res, capability, via, knownScopes = null) {
  try {
    const scopes = knownScopes || await _scopes(req);
    const verdict = await policy.gate({
      capability,
      principal: scopes[0] || String(req.headers['x-visitor-id'] || req.ip || 'anon').slice(0, 128),
      transport: 'http',
      via,
    });
    res.set('X-Hivv-Policy',
      `${String(verdict.verdict || '').toUpperCase()} ${verdict.rule || ''}`.trim());
    if (verdict.verdict === 'deny') {
      res.status(403).json({ error: `${via} denied: ${verdict.rule || 'policy'}` });
      return { ok: false, scopes };
    }
    if (verdict.verdict === 'ask') {
      res.status(202).json({
        error: `${via} pending approval`,
        grant_id: verdict.grant_id || null,
        hint: verdict.grant_id ? `hivv approve ${verdict.grant_id}` : 'hivv approve --list',
      });
      return { ok: false, scopes };
    }
    return { ok: true, scopes };
  } catch (e) {
    // Reads are harmless (match-routes fallback). A WRITE must never sneak
    // past a dead policy — say so instead of pretending.
    if (capability === 'knowledge.advertise') {
      res.status(503).json({ error: 'policy gate unavailable — advertising refuses to guess' });
      return { ok: false, scopes: [] };
    }
    res.set('X-Hivv-Policy', 'ALLOW local:offline-fallback');
    return { ok: true, scopes: [] };
  }
}

function _noIdentity(res) {
  res.status(403).json({
    error: 'advertising needs a verified identity',
    code: 'NO_IDENTITY',
    hint: 'publish from a logged-in session, a browser with the hivv_visitor cookie, or a registered bee (hivv start)',
  });
}

// WRITES check identity BEFORE the gate. Gating first would mint a pending
// grant keyed to a spoofable header for every anonymous attempt (the
// 2,187-pending-grants lesson) and answer "pending approval" when the truth
// is "no identity" — there is no principal to grant TO until one exists.
async function _writeGate(req, res, via) {
  const scopes = await _scopes(req);
  if (!scopes.length) {
    _noIdentity(res);
    return { ok: false, scopes };
  }
  return _gate(req, res, 'knowledge.advertise', via, scopes);
}

// ── POST /api/mind/cards — publish ─────────────────────────────────────────
router.post('/mind/cards', express.json({ limit: '64kb' }), async (req, res) => {
  const rl = _limit(`mw:${req.ip}`, WRITE_MAX);
  if (!rl.allowed) {
    res.set('Retry-After', '60');
    return res.status(429).json({ error: 'mind write rate limit — 10/min' });
  }
  const g = await _writeGate(req, res, 'mind.advertise');
  if (!g.ok) return;

  const out = await mind.publish(req.body || {}, {
    principal: g.scopes[0],
    node_id: _nodeIdOf(g.scopes),
  });
  if (out.error) {
    // law 1 rejects LOUDLY — refused_field is a 400, never a silent drop
    return res.status(400).json(out);
  }

  // RESEARCH / DOCUMENTATION is a contribution kind: a published card is
  // knowledge the hive gains. Credited to the publishing BEE only — honey is
  // node-keyed, and a browser principal has no account to credit without
  // inventing a phantom bee for the leaderboard. Awarded after the write
  // succeeded and never allowed to fail it.
  const pubNode = _nodeIdOf(g.scopes);
  if (pubNode) {
    try {
      const honeyLib = require('../lib/honey');
      await honeyLib.award(
        pubNode, honeyLib.HONEY_PER.knowledge, 'knowledge');
    } catch (rewardErr) {
      console.warn('[MIND] knowledge award skipped:', rewardErr.message);
    }
  }

  res.status(201).json({
    ok: true,
    card_id: out.card.card_id,
    kind: out.card.kind,
    visibility: out.card.visibility,
    concepts: out.card.concepts,
    fingerprint_opt_in: out.fingerprint_opt_in,
    card: out.card,
  });
});

// ── DELETE /api/mind/cards/:id — retract (always free) ─────────────────────
router.delete('/mind/cards/:id', async (req, res) => {
  const rl = _limit(`mw:${req.ip}`, WRITE_MAX);
  if (!rl.allowed) {
    res.set('Retry-After', '60');
    return res.status(429).json({ error: 'mind write rate limit — 10/min' });
  }
  const g = await _writeGate(req, res, 'mind.retract');
  if (!g.ok) return;
  const out = await mind.retract(req.params.id, g.scopes[0], { admin: _isAdmin(req) });
  if (out.error) return res.status(404).json(out);
  res.json(out);
});

// ── GET /api/mind/cards — list (visibility-filtered inside mind) ───────────
router.get('/mind/cards', async (req, res) => {
  const rl = _limit(`mr:${req.ip}`, READ_MAX);
  if (!rl.allowed) {
    res.set('Retry-After', '60');
    return res.status(429).json({ error: 'mind read rate limit — 30/min' });
  }
  const g = await _gate(req, res, 'knowledge.discover', 'mind.list');
  if (!g.ok) return;
  const admin = _isAdmin(req);
  const out = await mind.list({
    kind: req.query.kind || null,
    limit: req.query.limit,
    scopes: g.scopes,
    admin,
  });
  res.set('Cache-Control', 'no-store');
  res.json({
    // lean list — the abstract arrives with GET /:id (a listing of every
    // full abstract is a scrape waiting to happen)
    cards: out.cards.map((c) => ({
      card_id: c.card_id, kind: c.kind, title: c.title, tags: c.tags,
      concepts: c.concepts, visibility: c.visibility, node_id: c.node_id,
      principal: c.principal, doc_count: c.doc_count, url: c.url,
      created_at: c.created_at,
    })),
    count: out.cards.length,
    identified: out.identified,
    kinds: mind.KINDS,
  });
});

// ── GET /api/mind/cards/:id — one card + its declared links ────────────────
router.get('/mind/cards/:id', async (req, res) => {
  const rl = _limit(`mr:${req.ip}`, READ_MAX);
  if (!rl.allowed) {
    res.set('Retry-After', '60');
    return res.status(429).json({ error: 'mind read rate limit — 30/min' });
  }
  const g = await _gate(req, res, 'knowledge.discover', 'mind.get');
  if (!g.ok) return;
  const admin = _isAdmin(req);
  const got = await mind.get(req.params.id, { scopes: g.scopes, admin });
  if (got.error) return res.status(404).json(got);
  const links = await mind.linksOf(req.params.id, { scopes: g.scopes, admin });
  res.set('Cache-Control', 'no-store');
  res.json({ card: got.card, links: links.error ? null : links });
});

// ── POST /api/mind/search — the MATCH engine, kind=card ────────────────────
router.post('/mind/search', express.json({ limit: '64kb' }), async (req, res) => {
  const rl = _limit(`mr:${req.ip}`, READ_MAX);
  if (!rl.allowed) {
    res.set('Retry-After', '60');
    return res.status(429).json({ error: 'mind read rate limit — 30/min' });
  }
  const g = await _gate(req, res, 'knowledge.discover', 'mind.search');
  if (!g.ok) return;
  const body = req.body || {};
  const query = typeof body.query === 'string' ? body.query.trim() : '';
  if (!query) return res.status(400).json({ error: 'query is required' });
  try {
    const out = await mind.search(query, {
      topK: Number(body.top_k) || 10,
      principal: g.scopes[0] || null,
      scopes: g.scopes,
      admin: _isAdmin(req),
      log: true,
      cardKinds: Array.isArray(body.card_kinds) && body.card_kinds.length
        ? body.card_kinds.map(String).slice(0, 8) : null,
    });
    if (out.match_id) res.set('X-Hivv-Match-Id', out.match_id);
    res.json({
      match_id: out.match_id,
      engine: out.engine,
      query_digest: out.query_digest,   // digest only — the text is not stored
      concepts: out.concepts,
      results: out.results,
      ms: out.ms,
      identified: Boolean(g.scopes.length),
    });
  } catch (e) {
    res.status(400).json({ error: e.message || 'search failed' });
  }
});

// ── GET /api/mind/similar/:id — related cards, same engine ─────────────────
router.get('/mind/similar/:id', async (req, res) => {
  const rl = _limit(`mr:${req.ip}`, READ_MAX);
  if (!rl.allowed) {
    res.set('Retry-After', '60');
    return res.status(429).json({ error: 'mind read rate limit — 30/min' });
  }
  const g = await _gate(req, res, 'knowledge.discover', 'mind.similar');
  if (!g.ok) return;
  try {
    const out = await mind.similar(req.params.id, {
      topK: req.query.top_k,
      scopes: g.scopes,
      admin: _isAdmin(req),
    });
    if (out.error) return res.status(404).json(out);
    res.json(out);
  } catch (e) {
    res.status(400).json({ error: e.message || 'similar failed' });
  }
});

// ── GET /api/mind/solutions/:id — previously solved problems (P2) ──────────
router.get('/mind/solutions/:id', async (req, res) => {
  const rl = _limit('mr:' + req.ip, READ_MAX);
  if (!rl.allowed) {
    res.set('Retry-After', '60');
    return res.status(429).json({ error: 'mind read rate limit — 30/min' });
  }
  const g = await _gate(req, res, 'knowledge.discover', 'mind.solutions');
  if (!g.ok) return;
  try {
    const out = await mind.solutionsFor(req.params.id, {
      topK: req.query.top_k,
      scopes: g.scopes,
      admin: _isAdmin(req),
    });
    if (out.error) return res.status(404).json(out);
    res.json(out);
  } catch (e) {
    res.status(400).json({ error: e.message || 'solutions failed' });
  }
});

// ── GET /api/mind/expertise — who knows what (P2) ──────────────────────────
router.get('/mind/expertise', async (req, res) => {
  const rl = _limit('mr:' + req.ip, READ_MAX);
  if (!rl.allowed) {
    res.set('Retry-After', '60');
    return res.status(429).json({ error: 'mind read rate limit — 30/min' });
  }
  const g = await _gate(req, res, 'knowledge.discover', 'mind.expertise');
  if (!g.ok) return;
  const out = await mind.expertise({
    concept: req.query.concept || null,
    limit: req.query.limit,
    scopes: g.scopes,
    admin: _isAdmin(req),
  });
  res.set('Cache-Control', 'no-store');
  res.json(out);
});

// ── GET /api/mind/emerging — rising concepts + novelty (P3) ────────────────
router.get('/mind/emerging', async (req, res) => {
  const rl = _limit('mr:' + req.ip, READ_MAX);
  if (!rl.allowed) {
    res.set('Retry-After', '60');
    return res.status(429).json({ error: 'mind read rate limit — 30/min' });
  }
  const g = await _gate(req, res, 'knowledge.discover', 'mind.emerging');
  if (!g.ok) return;
  const out = await mind.emerging({
    days: req.query.days,
    limit: req.query.limit,
    scopes: g.scopes,
    admin: _isAdmin(req),
  });
  res.set('Cache-Control', 'no-store');
  res.json(out);
});

// ── POST /api/mind/links — declare a relation about YOUR card ──────────────
router.post('/mind/links', express.json({ limit: '64kb' }), async (req, res) => {
  const rl = _limit(`mw:${req.ip}`, WRITE_MAX);
  if (!rl.allowed) {
    res.set('Retry-After', '60');
    return res.status(429).json({ error: 'mind write rate limit — 10/min' });
  }
  const g = await _writeGate(req, res, 'mind.link');
  if (!g.ok) return;
  const body = req.body || {};
  const out = await mind.addLink(
    { src: body.src, dst: body.dst, kind: body.kind },
    g.scopes[0],
    { admin: _isAdmin(req) });
  if (out.error) {
    const code = out.error === 'not_found' ? 404
      : out.error === 'not_owner' ? 403 : 400;
    return res.status(code).json(out);
  }
  res.status(201).json(out);
});

// ── GET /api/mind/links/:id ────────────────────────────────────────────────
router.get('/mind/links/:id', async (req, res) => {
  const rl = _limit(`mr:${req.ip}`, READ_MAX);
  if (!rl.allowed) {
    res.set('Retry-After', '60');
    return res.status(429).json({ error: 'mind read rate limit — 30/min' });
  }
  const g = await _gate(req, res, 'knowledge.discover', 'mind.links');
  if (!g.ok) return;
  const out = await mind.linksOf(req.params.id, { scopes: g.scopes, admin: _isAdmin(req) });
  if (out.error) return res.status(404).json(out);
  res.json(out);
});

// ── POST /api/mind/dedupe — query-only fingerprints (plan §4.3) ────────────
router.post('/mind/dedupe', express.json({ limit: '64kb' }), async (req, res) => {
  const rl = _limit(`mr:${req.ip}`, READ_MAX);
  if (!rl.allowed) {
    res.set('Retry-After', '60');
    return res.status(429).json({ error: 'mind read rate limit — 30/min' });
  }
  const g = await _gate(req, res, 'knowledge.discover', 'mind.dedupe');
  if (!g.ok) return;
  const body = req.body || {};
  const out = await mind.dedupe(body.sha256s || body.fingerprints || [], {
    scopes: g.scopes,
    admin: _isAdmin(req),
  });
  if (out.error) return res.status(400).json(out);
  res.json(out);
});

// ── POST /api/mind/oprf — blind fingerprint evaluation (PSI, plan §4.3 v2) ──
// The client blinds (x^r), the hub evaluates (blinded^k), the client
// unblinds (x^k) — the ONLY thing that travels is the blinded value, so
// the hub never learns the digest and a leaked database confirms nothing
// without this installation's key. lib/oprf.js carries the honest threat
// model: third parties are blind; the key holder retains an offline check.
router.post('/mind/oprf', express.json({ limit: '8kb' }), async (req, res) => {
  const rl = _limit('mr:' + req.ip, READ_MAX);
  if (!rl.allowed) {
    res.set('Retry-After', '60');
    return res.status(429).json({ error: 'mind read rate limit — 30/min' });
  }
  const g = await _gate(req, res, 'knowledge.discover', 'mind.oprf');
  if (!g.ok) return;
  const blinded = String((req.body || {}).blinded || '').toLowerCase();
  if (!/^[0-9a-f]{1,514}$/.test(blinded)) {
    return res.status(400).json({ error: 'blinded must be a hex integer (<=514 chars)' });
  }
  const key = oprf.getKey();
  if (!key) {
    return res.status(503).json({
      error: 'oprf key unavailable — no durable $HIVV_DATA_DIR (a per-boot key would invalidate every stored fingerprint)',
    });
  }
  try {
    res.json({ evaluated: oprf.evaluate(blinded, key), algo: oprf.ALGO });
  } catch (e) {
    res.status(e.status || 400).json({ error: e.message || 'evaluation failed' });
  }
});

// ── GET /api/mind/topics — what the hive is advertising about ──────────────
router.get('/mind/topics', async (req, res) => {
  const rl = _limit(`mr:${req.ip}`, READ_MAX);
  if (!rl.allowed) {
    res.set('Retry-After', '60');
    return res.status(429).json({ error: 'mind read rate limit — 30/min' });
  }
  const g = await _gate(req, res, 'knowledge.discover', 'mind.topics');
  if (!g.ok) return;
  const out = await mind.topics({
    days: req.query.days,
    limit: req.query.limit,
    scopes: g.scopes,
    admin: _isAdmin(req),
  });
  res.json(out);
});

module.exports = router;
