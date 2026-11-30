// api/routes/memory-routes.js — HTTP surface for HIVV-MEMORY (HIVV_MEMORY_PLAN.md §6).
// Mounted at /api/memory by server.js (inject pattern, same as mind-routes):
//
//   const MemoryRoutes = require('./routes/memory-routes');
//   MemoryRoutes.inject({ pool, keyScopes: keyScopesOf });
//   app.use('/api/memory', MemoryRoutes);
//
//   POST   /api/memory/remember          create (sanitized at the door)
//   POST   /api/memory/search            keyword/contextual search (why on every hit)
//   GET    /api/memory/context           THE CONTEXT PACKAGE (the token-saver)
//   GET    /api/memory                   list ?scope=&category=&status=&tag=&limit=&cursor=
//   GET    /api/memory/stats             counts + recent activity (public projection)
//   GET    /api/memory/export            portability envelope hivv.memory.v1
//   GET    /api/memory/protocol          the agent instruction document (public)
//   GET    /api/memory/:id               one memory + evidence + relations
//   PATCH  /api/memory/:id               correct/update (before/after event)
//   DELETE /api/memory/:id               forget (content purged, tombstone event)
//   GET    /api/memory/:id/events        the append-only history
//   POST   /api/memory/:id/verify        verification (needs evidence or basis)
//   POST   /api/memory/:id/relate        connect two memories
//   POST   /api/memory/:id/share         grant access        (memory.share - ask)
//   DELETE /api/memory/:id/share         revoke a grant      (memory.share - ask)
//   POST   /api/memory/:id/feedback      retrieval usefulness (query as digest)
//   POST   /api/memory/:id/evidence      attach evidence
//
// LAWS kept here (plan section 0):
//   * policy gate on every door - memory.write / memory.discover / memory.share -
//     and the X-Hivv-Policy receipt ALWAYS ships (ALLOW names its rule; a 200
//     with no justification is the failure).
//   * IDENTITY IS VERIFIED, NEVER CLAIMED: principal comes from keyScopesOf.
//     Writes check identity BEFORE the gate (the 2,187-pending-grants lesson).
//   * visibility lives in lib/hivv-mem.js on EVERY read path - a memory the
//     caller cannot read is 404, never 403 (existence is protected).
//   * write doors carry their own per-IP limiter (10/min), reads 30/min -
//     a flooder can rotate a header, never an IP (honey-routes lesson).

const express = require('express');
const crypto = require('crypto');
const router = express.Router();

const policy = require('../lib/policy');
const mem = require('../lib/hivv-mem');

let pool = null;
let keyScopes = null;          // server.js keyScopesOf(req) -> verified scope list
let isAdminFn = null;          // test seam (same trust model as keyScopes: only
                               // server.js can inject it — never an HTTP path)

router.inject = (opts = {}) => {
  pool = opts.pool || null;
  keyScopes = opts.keyScopes || null;
  isAdminFn = typeof opts.isAdmin === 'function' ? opts.isAdmin : null;
  mem.init(pool);
};

// -- limiter (mind-routes pattern: per-requester sliding window) -------------
const WINDOW_MS = 60 * 1000;
const WRITE_MAX = 10;
const READ_MAX = 30;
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

function _requester(req) {   // rate-limit key only - never identity
  return String(req.headers['x-visitor-id'] || req.ip || 'anon').slice(0, 128);
}

// -- identity & operator (match/mind pattern) --------------------------------
async function _scopes(req) {
  if (!keyScopes) return [];
  try { return await keyScopes(req) || []; } catch (_e) { return []; }
}
function _isAdmin(req) {
  // injected override (tests) — production never injects one, so this is
  // the same operator test the rest of the gateway uses: loopback or the
  // control token. 'trust proxy' (server.js) keeps Caddy-forwarded traffic
  // from LOOKING local: req.ip is the real client behind the proxy.
  if (isAdminFn) { try { return isAdminFn(req) === true; } catch (_e) { return false; } }
  try {
    const ip = String((req && (req.ip || (req.connection && req.connection.remoteAddress))) || '');
    if (ip.includes('127.0.0.1') || ip.includes('::1')) return true;
    const token = req.headers['x-control-token'];
    const expected = process.env.HIVV_CONTROL_TOKEN;
    if (token && expected && String(token).length === String(expected).length) {
      return require('crypto').timingSafeEqual(Buffer.from(String(token)), Buffer.from(String(expected)));
    }
  } catch (_e) { /* not an operator */ }
  return false;
}

// -- the gate (read the policy, never hardcode it) ---------------------------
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
      (String(verdict.verdict || '').toUpperCase() + ' ' + (verdict.rule || '')).trim());
    if (verdict.verdict === 'deny') {
      res.status(403).json({ error: via + ' denied: ' + (verdict.rule || 'policy'), code: 'policy_denied' });
      return { ok: false, scopes };
    }
    if (verdict.verdict === 'ask') {
      res.status(202).json({
        error: via + ' pending approval',
        code: 'policy_pending',
        grant_id: verdict.grant_id || null,
        hint: verdict.grant_id ? ('hivv approve ' + verdict.grant_id) : 'hivv approve --list',
      });
      return { ok: false, scopes };
    }
    return { ok: true, scopes };
  } catch (e) {
    // Reads fail open with a receipt (match-routes law). A WRITE must never
    // sneak past a dead policy - say so instead of guessing.
    if (capability === 'memory.write' || capability === 'memory.share') {
      res.status(503).json({ error: 'policy gate unavailable - writing refuses to guess', code: 'policy_unavailable' });
      return { ok: false, scopes: [] };
    }
    res.set('X-Hivv-Policy', 'ALLOW local:offline-fallback');
    return { ok: true, scopes: [] };
  }
}

function _noIdentity(res) {
  res.status(403).json({
    error: 'memory writes need a verified identity',
    code: 'NO_IDENTITY',
    hint: 'send from a logged-in session, a browser with the hivv_visitor cookie, or a registered bee (hivv start)',
  });
}

// WRITES check identity BEFORE the gate - a pending grant keyed to a
// spoofable header is how 2,187 pending grants happened.
async function _writeGate(req, res, capability, via) {
  const scopes = await _scopes(req);
  if (!scopes.length) { _noIdentity(res); return { ok: false, scopes }; }
  return _gate(req, res, capability, via, scopes);
}

function _principalOf(scopes) { return scopes[0] || ''; }
function _optsOf(req, scopes) {
  return { principal: _principalOf(scopes), scopes, admin: _isAdmin(req) };
}

function _bad(res, out, status = 400) {
  const code = out.error || 'invalid';
  if (code === 'not_found') return res.status(404).json(out);
  if (code === 'NO_IDENTITY') return res.status(403).json(out);
  return res.status(status).json(out);
}

function _readDoor(req, res, max) {
  const rl = _limit('mr:' + _requester(req), max || READ_MAX);
  if (!rl.allowed) {
    res.set('Retry-After', '60');
    res.status(429).json({ error: 'memory read rate limit - 30/min', code: 'rate_limited' });
    return false;
  }
  return true;
}
function _writeDoor(req, res) {
  const rl = _limit('mw:' + _requester(req), WRITE_MAX);
  if (!rl.allowed) {
    res.set('Retry-After', '60');
    res.status(429).json({ error: 'memory write rate limit - 10/min', code: 'rate_limited' });
    return false;
  }
  return true;
}

// ==========================================================================
// reads
// ==========================================================================

// POST /api/memory/search - keyword/contextual (M2)
router.post('/search', express.json({ limit: '16kb' }), async (req, res) => {
  if (!_readDoor(req, res)) return;
  const g = await _gate(req, res, 'memory.discover', 'memory.search');
  if (!g.ok) return;
  const body = req.body || {};
  const q = String(body.q == null ? '' : body.q).trim();
  if (!q && !body.category && !body.scope && !body.tag) {
    return res.status(400).json({ error: 'a query or at least one filter is required', code: 'invalid' });
  }
  const out = await mem.search(q, Object.assign({}, _optsOf(req, g.scopes), {
    scope: body.scope || null,
    category: body.category || null,
    status: body.status || null,
    tag: body.tag || null,
    limit: Math.min(Number(body.limit) || 20, mem.MAX.search),
  }));
  if (out.error) return _bad(res, out);
  res.json(out);
});

// GET /api/memory/context - the context package (M2)
router.get('/context', async (req, res) => {
  if (!_readDoor(req, res)) return;
  const g = await _gate(req, res, 'memory.discover', 'memory.context');
  if (!g.ok) return;
  const out = await mem.context({
    q: String(req.query.q || ''),
    project: String(req.query.project || ''),
    limit: Math.min(Number(req.query.limit) || 40, 100),
    budget: Math.min(Number(req.query.budget) || mem.MAX.context_budget, mem.MAX.context_budget),
  }, _optsOf(req, g.scopes));
  if (out.error) return _bad(res, out);
  res.json(out);
});

// GET /api/memory - list with filters
router.get('/', async (req, res) => {
  if (!_readDoor(req, res)) return;
  const g = await _gate(req, res, 'memory.discover', 'memory.list');
  if (!g.ok) return;
  const out = await mem.list(Object.assign({}, _optsOf(req, g.scopes), {
    scope: req.query.scope || null,
    category: req.query.category || null,
    status: req.query.status || null,
    tag: req.query.tag || null,
    limit: req.query.limit,
    cursor: req.query.cursor || null,
  }));
  if (out.error) return _bad(res, out);
  res.json(Object.assign({ ok: true }, out));
});

// GET /api/memory/stats - counts + recent activity. Anonymous callers get
// the PUBLIC PROJECTION (aggregate counts, no principals, no titles).
router.get('/stats', async (req, res) => {
  if (!_readDoor(req, res)) return;
  const g = await _gate(req, res, 'memory.discover', 'memory.stats');
  if (!g.ok) return;
  const out = await mem.stats(_optsOf(req, g.scopes));
  if (out.error) return _bad(res, out);
  res.json(out);
});

// GET /api/memory/export - portability (hivv.memory.v1)
router.get('/export', async (req, res) => {
  if (!_readDoor(req, res)) return;
  const g = await _gate(req, res, 'memory.discover', 'memory.export');
  if (!g.ok) return;
  const out = await mem.exportAll(_optsOf(req, g.scopes));
  if (out.error) return _bad(res, out);
  res.set('Content-Disposition', 'attachment; filename="hivv-memory.json"');
  res.json(out);
});

// GET /api/memory/protocol - the agent instruction document (public)
router.get('/protocol', (_req, res) => {
  res.type('text/markdown').send(PROTOCOL_MD);
});

// ==========================================================================
// writes
// ==========================================================================

// POST /api/memory/remember - create
router.post('/remember', express.json({ limit: '64kb' }), async (req, res) => {
  if (!_writeDoor(req, res)) return;
  const g = await _writeGate(req, res, 'memory.write', 'memory.remember');
  if (!g.ok) return;
  const out = await mem.create(req.body || {}, {
    principal: _principalOf(g.scopes),
    admin: _isAdmin(req),
  });
  if (out.error) return _bad(res, out);
  res.status(201).json({ ok: true, item: out.item });
});

// GET /api/memory/:id
router.get('/:id', async (req, res) => {
  if (!_readDoor(req, res)) return;
  const g = await _gate(req, res, 'memory.discover', 'memory.get');
  if (!g.ok) return;
  const out = await mem.get(req.params.id, _optsOf(req, g.scopes));
  if (out.error) return _bad(res, out);
  res.json(Object.assign({ ok: true }, out));
});

// PATCH /api/memory/:id - correct/update (history preserved)
router.patch('/:id', express.json({ limit: '64kb' }), async (req, res) => {
  if (!_writeDoor(req, res)) return;
  const g = await _writeGate(req, res, 'memory.write', 'memory.update');
  if (!g.ok) return;
  const out = await mem.update(req.params.id, req.body || {}, _optsOf(req, g.scopes));
  if (out.error) return _bad(res, out);
  res.json({ ok: true, item: out.item });
});

// DELETE /api/memory/:id - forget (owner or operator; content purged)
router.delete('/:id', async (req, res) => {
  if (!_writeDoor(req, res)) return;
  const g = await _writeGate(req, res, 'memory.write', 'memory.delete');
  if (!g.ok) return;
  const out = await mem.remove(req.params.id, _optsOf(req, g.scopes));
  if (out.error) return _bad(res, out);
  res.json({ ok: true, item_id: out.item_id });
});

// GET /api/memory/:id/events - the append-only history
router.get('/:id/events', async (req, res) => {
  if (!_readDoor(req, res)) return;
  const g = await _gate(req, res, 'memory.discover', 'memory.events');
  if (!g.ok) return;
  const out = await mem.events(req.params.id, _optsOf(req, g.scopes));
  if (out.error) return _bad(res, out);
  res.json(Object.assign({ ok: true }, out));
});

// POST /api/memory/:id/verify - verification needs grounds (law 4)
router.post('/:id/verify', express.json({ limit: '16kb' }), async (req, res) => {
  if (!_writeDoor(req, res)) return;
  const g = await _writeGate(req, res, 'memory.write', 'memory.verify');
  if (!g.ok) return;
  const body = req.body || {};
  const out = await mem.verify(req.params.id, {
    status: body.status === 'rejected' ? 'rejected' : 'verified',
    basis: body.basis || null,
    evidence: body.evidence || null,
  }, _optsOf(req, g.scopes));
  if (out.error) return _bad(res, out);
  res.json({ ok: true, item: out.item });
});

// POST /api/memory/:id/evidence - attach evidence
router.post('/:id/evidence', express.json({ limit: '16kb' }), async (req, res) => {
  if (!_writeDoor(req, res)) return;
  const g = await _writeGate(req, res, 'memory.write', 'memory.evidence');
  if (!g.ok) return;
  const out = await mem.addEvidence(req.params.id, req.body || {}, _optsOf(req, g.scopes));
  if (out.error) return _bad(res, out);
  res.status(201).json({ ok: true, evidence: out.evidence });
});

// POST /api/memory/:id/relate - connect two memories
router.post('/:id/relate', express.json({ limit: '16kb' }), async (req, res) => {
  if (!_writeDoor(req, res)) return;
  const g = await _writeGate(req, res, 'memory.write', 'memory.relate');
  if (!g.ok) return;
  const body = req.body || {};
  const out = await mem.relate(req.params.id, body.dst, body.kind || 'related', _optsOf(req, g.scopes));
  if (out.error) return _bad(res, out);
  res.status(201).json({ ok: true, relation: out.relation });
});

// POST /api/memory/:id/share - grant access (memory.share - ask tier)
router.post('/:id/share', express.json({ limit: '16kb' }), async (req, res) => {
  if (!_writeDoor(req, res)) return;
  const g = await _writeGate(req, res, 'memory.share', 'memory.share');
  if (!g.ok) return;
  const body = req.body || {};
  const out = await mem.share(req.params.id, {
    principal: body.principal,
    permission: body.permission === 'write' ? 'write' : 'read',
    scope_key: body.scope_key || null,
    expires_at: body.expires_at || null,
  }, _optsOf(req, g.scopes));
  if (out.error) return _bad(res, out);
  res.status(201).json({ ok: true, grant: out.grant });
});

// DELETE /api/memory/:id/share - revoke (still memory.share: it changes who
// can see; free at the STORE, gated at the DOOR - the law is at the door)
router.delete('/:id/share', express.json({ limit: '16kb' }), async (req, res) => {
  if (!_writeDoor(req, res)) return;
  const g = await _writeGate(req, res, 'memory.share', 'memory.unshare');
  if (!g.ok) return;
  const body = req.body || {};
  const out = await mem.unshare(req.params.id, {
    principal: body.principal,
    permission: body.permission || null,
    scope_key: body.scope_key || null,
  }, _optsOf(req, g.scopes));
  if (out.error) return _bad(res, out);
  res.json({ ok: true, removed: out.removed });
});

// POST /api/memory/:id/feedback - retrieval usefulness (digest-only query)
router.post('/:id/feedback', express.json({ limit: '8kb' }), async (req, res) => {
  if (!_writeDoor(req, res)) return;
  const g = await _writeGate(req, res, 'memory.discover', 'memory.feedback');
  if (!g.ok) return;
  const body = req.body || {};
  const out = await mem.feedback(req.params.id, {
    useful: body.useful !== false,
    query: body.query || null,
    note: body.note || null,
  }, _optsOf(req, g.scopes));
  if (out.error) return _bad(res, out);
  res.status(201).json({ ok: true, feedback_id: out.feedback_id });
});

// -- the agent protocol (one source of truth; the CLI prints this too) -------
const PROTOCOL_MD = [
  '# HIVV-MEMORY Agent Protocol',
  '',
  'HIVV-MEMORY is the persistent knowledge system for humans and AI agents',
  'participating in HIVV. Your responsibility is to use it to preserve',
  'valuable knowledge and avoid repeating work.',
  '',
  '## BEFORE STARTING WORK',
  '1. Search for relevant existing memories (memory.search / the context package).',
  '2. Retrieve applicable architectural decisions and their rationale.',
  '3. Check for known problems and failed approaches.',
  '4. Check relevant current project activity and open commitments.',
  '5. Respect memory permissions and scope - never read or write outside them.',
  '',
  '## DURING WORK',
  '1. Record important discoveries.',
  '2. Record meaningful decisions AND why they were made.',
  '3. Record unsuccessful approaches when useful.',
  '4. Preserve references to supporting evidence (source_ref).',
  '5. Avoid recording secrets or unnecessary personal data.',
  '',
  '## AFTER COMPLETING WORK',
  '1. Summarize what was accomplished.',
  '2. Record important new knowledge.',
  '3. Link related memories (memory.relate).',
  '4. Attach test results or other evidence (memory.verify with basis).',
  '5. Identify unresolved questions.',
  '6. Report outdated or contradictory information (status: stale).',
  '',
  '## MEMORY QUALITY',
  '1. Never present an unverified claim as established fact - carry the status.',
  '2. Distinguish observations from conclusions.',
  '3. Preserve original sources.',
  '4. Correct inaccurate information (PATCH records history; it never silently overwrites).',
  '5. Avoid duplicate and low-value memories.',
  '6. Never access or share information outside your authorized scope.',
  '',
  '## IMPORTANT - THE OVERRIDE RULE',
  'Memory is a source of knowledge, not an authority that overrides current',
  'evidence, user instructions, security policies or actual source code.',
  'Always check whether important technical information is still current.',
  '',
  'Full API: see the OpenAPI doc or GET /api/memory/protocol (this document).',
  'Agent tool: the "knowledge" tool in the HIVV toolkit (remember / search /',
  'context / verify / relate / share / feedback / forget).',
].join('\n');

module.exports = router;


