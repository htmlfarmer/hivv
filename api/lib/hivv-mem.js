// api/lib/hivv-mem.js — HIVV-MEMORY: the record layer (HIVV_MEMORY_PLAN.md).
//
// WHAT THIS IS
// ────────────
// Decisions, discoveries, procedures, commitments — with an OWNER, a SCOPE,
// a VERIFICATION STATUS, an append-only HISTORY and ACCESS GRANTS. It is the
// store, the sanitizer and the visibility law. It is NOT:
//   * api/lib/memory.js    — the quick key/value note store (022), untouched
//   * CODEMEM (hivv learn)  — the engineering scratchpad, file-backed, untouched
//   * api/lib/mind.js       — cross-home ADVERTISEMENTS, untouched (plan §1)
//
// THE LAWS kept here (plan §0):
//   1. OWNERSHIP IS NEVER AMBIGUOUS. principal comes from keyScopesOf (the
//      routes pass verified scopes only); 'principal' in a body is REFUSED
//      at the sanitizer — you cannot forge an owner, the MIND card_id law.
//   2. DISCOVERY NEVER GRANTS ACCESS. One visibility predicate
//      (_visibleWhere / _canRead) is used by EVERY read: get, list, search,
//      context, stats, events. A memory the caller cannot read is 404, not
//      403 — existence itself is what visibility protects (MIND law 5).
//   3. HISTORY IS APPEND-ONLY. Every mutation writes an hivv_mem_events row.
//      A PATCH records before/after. A DELETE purges the content from detail
//      and leaves an empty tombstone: operations auditable, content gone.
//   5. LOCAL-FIRST. pool === null → one atomic JSON file under
//      $HIVV_DATA_DIR/hivv-mem/store.json. No DB, no network, no model.
//   9. NEVER BLOCK, NEVER LIE. Search reports which engine answered
//      (fts | trgm | local); an absent extension degrades, it does not fail.
//  10. BODIES ARE NEVER TRAINING INPUT (HIVV_DATA_CATALOG). Queries are
//      stored as SHA-256 digests only.
//
// Scope model (plan §2): personal → home → project:<key> → community:<key>
// → network. Grants are ROWS in hivv_mem_access; membership is never
// inferred from sharing a network.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

let pool = null;
let dataDir = null;
let schemaReady = false;

const CATEGORIES = ['episodic', 'semantic', 'procedural', 'architectural',
  'experiential', 'collaborative', 'reference', 'commitment', 'discovery'];
const STATUSES = ['proposed', 'observed', 'verified', 'accepted',
  'rejected', 'stale', 'superseded'];
const SCOPES = ['personal', 'home', 'project', 'community', 'network'];
const RELATION_KINDS = ['related', 'supports', 'contradicts', 'supersedes',
  'derived_from', 'part_of'];
const EVIDENCE_KINDS = ['note', 'url', 'commit', 'test_run', 'measurement',
  'quote', 'document'];

// the sanitizer's contract: exactly these fields may arrive in a body.
// Server-computed fields (item_id, principal, status changes via verify,
// search_tsv, created_at…) are equally unaccepted — law 1.
const ALLOWED_FIELDS = new Set([
  'title', 'body', 'category', 'tags', 'scope', 'scope_key',
  'source', 'source_ref', 'expires_at',
]);
const MAX = {
  title: 200, body: 32000, tags: 12, tag_len: 40, source: 120, source_ref: 500,
  items: 5000, events_ring: 5000, grants: 2000, list: 100, search: 50,
  context_budget: 12000, // tokens
};

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// local-first store (law 5): {items:[], events:[], access:[]}
const mem = { items: [], events: [], access: [] };

function init(pgPool, opts = {}) {
  pool = pgPool || null;
  schemaReady = false;
  if (opts.dataDir) dataDir = opts.dataDir;
  if (!dataDir) {
    try {
      const lm = require('./local-mode');
      dataDir = lm.dataDir ? lm.dataDir() : null;
    } catch (_e) { dataDir = null; }
  }
}

function _reset() {
  mem.items.length = 0;
  mem.events.length = 0;
  mem.access.length = 0;
  schemaReady = false;
}

// ── local file store (law 5) ───────────────────────────────────────────────
function _storeFile() {
  if (!dataDir) return null;
  const dir = path.join(dataDir, 'hivv-mem');
  try { fs.mkdirSync(dir, { recursive: true }); } catch (_e) { void _e; }
  return path.join(dir, 'store.json');
}

function _loadLocal() {
  const f = _storeFile();
  if (!f) return;
  try {
    const raw = JSON.parse(fs.readFileSync(f, 'utf8'));
    if (raw && Array.isArray(raw.items)) {
      mem.items = raw.items.slice(0, MAX.items);
      mem.events = (Array.isArray(raw.events) ? raw.events : []).slice(-MAX.events_ring);
      mem.access = Array.isArray(raw.access) ? raw.access : [];
    }
  } catch (_e) { /* first run — empty store is a valid store */ }
}

function _saveLocal() {
  const f = _storeFile();
  if (!f) return false;
  try {
    const tmp = `${f}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify({
      items: mem.items, events: mem.events.slice(-MAX.events_ring), access: mem.access,
    }), { mode: 0o600 });
    fs.renameSync(tmp, f);
    return true;
  } catch (e) {
    console.warn('[HIVV-MEM] local write failed:', e.message);
    return false;
  }
}

// ── schema self-heal (the 034 lesson: a table without its indexes and
//    capability rows is a half-migrated box — carry the FULL set) ──────────
async function ensureSchema() {
  if (!pool || schemaReady) return;
  await pool.query(`
    CREATE TABLE IF NOT EXISTS hivv_mem_items (
      item_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      principal TEXT NOT NULL,
      scope TEXT NOT NULL DEFAULT 'personal'
        CHECK (scope IN ('personal','home','project','community','network')),
      scope_key TEXT,
      category TEXT NOT NULL DEFAULT 'semantic'
        CHECK (category IN ('episodic','semantic','procedural','architectural',
                            'experiential','collaborative','reference','commitment','discovery')),
      title TEXT NOT NULL CHECK (char_length(title) BETWEEN 1 AND 200),
      body TEXT NOT NULL CHECK (char_length(body) <= 32000),
      tags TEXT[] NOT NULL DEFAULT '{}'
        CHECK (array_length(tags,1) IS NULL OR array_length(tags,1) <= 12),
      status TEXT NOT NULL DEFAULT 'proposed'
        CHECK (status IN ('proposed','observed','verified','accepted','rejected','stale','superseded')),
      source TEXT, source_ref TEXT, search_tsv TSVECTOR,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      expires_at TIMESTAMPTZ,
      CHECK ((scope IN ('personal','home')) = (scope_key IS NULL))
    )`);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS hivv_mem_events (
      event_id BIGSERIAL PRIMARY KEY,
      item_id UUID NOT NULL,
      action TEXT NOT NULL
        CHECK (action IN ('create','update','correct','verify','reject','stale','supersede',
                          'relate','share','unshare','feedback','delete','import','consolidate')),
      actor TEXT NOT NULL,
      detail JSONB NOT NULL DEFAULT '{}',
      at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )`);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS hivv_mem_evidence (
      evidence_id BIGSERIAL PRIMARY KEY,
      item_id UUID NOT NULL REFERENCES hivv_mem_items(item_id) ON DELETE CASCADE,
      kind TEXT NOT NULL DEFAULT 'note'
        CHECK (kind IN ('note','url','commit','test_run','measurement','quote','document')),
      ref TEXT, note TEXT CHECK (note IS NULL OR char_length(note) <= 2000),
      actor TEXT NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )`);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS hivv_mem_relations (
      src UUID NOT NULL REFERENCES hivv_mem_items(item_id) ON DELETE CASCADE,
      dst UUID NOT NULL REFERENCES hivv_mem_items(item_id) ON DELETE CASCADE,
      kind TEXT NOT NULL DEFAULT 'related'
        CHECK (kind IN ('related','supports','contradicts','supersedes','derived_from','part_of')),
      principal TEXT NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      PRIMARY KEY (src, dst, kind), CHECK (src <> dst)
    )`);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS hivv_mem_scopes (
      scope_key TEXT PRIMARY KEY,
      kind TEXT NOT NULL CHECK (kind IN ('project','community')),
      label TEXT NOT NULL CHECK (char_length(label) BETWEEN 1 AND 120),
      created_by TEXT NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )`);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS hivv_mem_access (
      scope_key TEXT, item_id UUID, principal TEXT NOT NULL,
      permission TEXT NOT NULL CHECK (permission IN ('read','write')),
      granted_by TEXT NOT NULL, expires_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      CHECK ((scope_key IS NULL) <> (item_id IS NULL))
    )`);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS hivv_mem_feedback (
      feedback_id BIGSERIAL PRIMARY KEY,
      item_id UUID NOT NULL REFERENCES hivv_mem_items(item_id) ON DELETE CASCADE,
      principal TEXT NOT NULL, useful BOOLEAN NOT NULL,
      query_digest TEXT, note TEXT CHECK (note IS NULL OR char_length(note) <= 1000),
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )`);
  await pool.query('CREATE INDEX IF NOT EXISTS idx_hivv_mem_items_scope ON hivv_mem_items (scope, scope_key, updated_at DESC)');
  await pool.query('CREATE INDEX IF NOT EXISTS idx_hivv_mem_items_owner ON hivv_mem_items (principal, created_at DESC)');
  await pool.query('CREATE INDEX IF NOT EXISTS idx_hivv_mem_items_tsv ON hivv_mem_items USING GIN (search_tsv)');
  await pool.query('CREATE INDEX IF NOT EXISTS idx_hivv_mem_items_status ON hivv_mem_items (status, updated_at DESC)');
  await pool.query('CREATE INDEX IF NOT EXISTS idx_hivv_mem_events_item ON hivv_mem_events (item_id, at DESC)');
  await pool.query('CREATE INDEX IF NOT EXISTS idx_hivv_mem_events_at ON hivv_mem_events (at DESC)');
  await pool.query('CREATE INDEX IF NOT EXISTS idx_hivv_mem_evidence_item ON hivv_mem_evidence (item_id)');
  await pool.query('CREATE INDEX IF NOT EXISTS idx_hivv_mem_relations_dst ON hivv_mem_relations (dst)');
  await pool.query('CREATE INDEX IF NOT EXISTS idx_hivv_mem_feedback_item ON hivv_mem_feedback (item_id)');
  await pool.query('CREATE UNIQUE INDEX IF NOT EXISTS idx_hivv_mem_access_scope ON hivv_mem_access (scope_key, principal, permission) WHERE item_id IS NULL');
  await pool.query('CREATE UNIQUE INDEX IF NOT EXISTS idx_hivv_mem_access_item ON hivv_mem_access (item_id, principal, permission) WHERE scope_key IS NULL');
  // capability rows too (034 lesson — deploy only aborts NOW, but a box that
  // missed the migration must still resolve the gate correctly)
  await pool.query(`
    INSERT INTO hivv_capabilities (key, label, tier, description, default_verdict, requires_consent)
    VALUES ('memory.write','HIVV-MEMORY — write memories','data',
            'Create, correct, verify or forget memories in scopes you own or belong to','allow',false),
           ('memory.discover','HIVV-MEMORY — discover memories','read',
            'Search, list and retrieve memories you are GRANTED — visibility is enforced per row','allow',false),
           ('memory.share','HIVV-MEMORY — share memories','side-effect',
            'Grant another principal access, or widen a memory beyond its current scope','ask',true)
    ON CONFLICT (key) DO NOTHING`);
  schemaReady = true;
}

// ── sanitizer (law 1: refuse loudly, never silently drop) ──────────────────
function sanitize(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return { error: 'invalid_body' };
  for (const k of Object.keys(body)) {
    if (!ALLOWED_FIELDS.has(k)) return { error: 'refused_field', field: String(k).slice(0, 64) };
  }
  const title = String(body.title == null ? '' : body.title).trim();
  if (!title || title.length > MAX.title) {
    return { error: 'invalid', field: 'title', hint: `1..${MAX.title} chars` };
  }
  const b = String(body.body == null ? '' : body.body);
  if (!b.trim() || b.length > MAX.body) {
    return { error: 'invalid', field: 'body', hint: `non-empty, <=${MAX.body} chars` };
  }
  const category = String(body.category || 'semantic').trim();
  if (!CATEGORIES.includes(category)) {
    return { error: 'invalid', field: 'category', allowed: CATEGORIES };
  }
  const scope = String(body.scope || 'personal').trim();
  if (!SCOPES.includes(scope)) return { error: 'invalid', field: 'scope', allowed: SCOPES };
  let scopeKey = null;
  if (scope === 'project' || scope === 'community' || scope === 'network') {
    scopeKey = String(body.scope_key == null ? '' : body.scope_key).trim();
    if (!scopeKey || scopeKey.length > 120) {
      return { error: 'invalid', field: 'scope_key', hint: 'required for project/community/network, <=120 chars' };
    }
  } else if (body.scope_key !== undefined && body.scope_key !== null && body.scope_key !== '') {
    // personal/home must not smuggle a scope_key past the CHECK constraint
    return { error: 'invalid', field: 'scope_key', hint: 'only project/community/network scopes carry a scope_key' };
  }
  let tags = [];
  if (body.tags !== undefined && body.tags !== null) {
    if (!Array.isArray(body.tags)) return { error: 'invalid', field: 'tags' };
    if (body.tags.length > MAX.tags) return { error: 'invalid', field: 'tags', hint: `<=${MAX.tags} tags` };
    for (const t of body.tags) {
      const s = String(t == null ? '' : t).trim();
      if (!s) continue;
      if (s.length > MAX.tag_len) return { error: 'invalid', field: 'tags', hint: `each <=${MAX.tag_len} chars` };
      if (!tags.includes(s)) tags.push(s);
    }
  }
  let source = null;
  if (body.source !== undefined && body.source !== null && body.source !== '') {
    source = String(body.source).trim().slice(0, MAX.source);
  }
  let sourceRef = null;
  if (body.source_ref !== undefined && body.source_ref !== null && body.source_ref !== '') {
    sourceRef = String(body.source_ref).trim().slice(0, MAX.source_ref);
  }
  let expiresAt = null;
  if (body.expires_at !== undefined && body.expires_at !== null && body.expires_at !== '') {
    const t = Date.parse(String(body.expires_at));
    if (!Number.isFinite(t)) return { error: 'invalid', field: 'expires_at', hint: 'ISO-8601 timestamp' };
    expiresAt = new Date(t).toISOString();
  }
  return {
    item: { title, body: b, category, scope, scope_key: scopeKey, tags, source, source_ref: sourceRef, expires_at: expiresAt },
  };
}

// ── the visibility law (law 2: ONE predicate, every read path) ─────────────
// SQL half: a WHERE fragment over hivv_mem_items aliased "i", params start
// at $1 = the caller's principal, $2 = identified flag (scopes.length > 0 or
// admin). Personal items are owner-only; home needs identity; project/
// community/network need identity PLUS a live grant row (or ownership).
function _visibleWhere() {
  return `
    ( i.principal = $1
      OR ($2::boolean AND i.scope = 'home')
      OR ($2::boolean AND i.scope IN ('project','community','network')
          AND ( i.principal = $1
                OR EXISTS (SELECT 1 FROM hivv_mem_access a
                            WHERE a.item_id = i.item_id AND a.principal = $1 AND a.expires_at IS NULL)
                OR EXISTS (SELECT 1 FROM hivv_mem_access a
                            WHERE a.scope_key = i.scope_key AND a.principal = $1 AND a.expires_at IS NULL) ) ) )`;
}

// JS half: the same rule for the file store and for single-row checks.
// opts: { scopes: [], admin: false } — scopes come from keyScopesOf.
function _identified(opts = {}) {
  return Boolean(opts.admin || (Array.isArray(opts.scopes) && opts.scopes.length));
}

function _hasScopeGrant(principal, scopeKey, access = mem.access) {
  return access.some((g) => g.scope_key === scopeKey && g.principal === principal
    && (!g.expires_at || Date.parse(g.expires_at) > Date.now()));
}
function _hasItemGrant(principal, itemId, access = mem.access) {
  return access.some((g) => g.item_id === itemId && g.principal === principal
    && (!g.expires_at || Date.parse(g.expires_at) > Date.now()));
}

function _canRead(item, opts = {}) {
  if (!item) return false;
  // operator lens: the box operator reads everything — they own the
  // database anyway (psql grants no less), so an API that pretended
  // otherwise would be security theatre. It is a READ power only: writes
  // stay owner-scope (delete is the one operator write, in remove()).
  if (opts.admin) return true;
  const principal = String(opts.principal || '');
  if (item.principal === principal) return true;
  if (!_identified(opts)) return false;
  if (item.scope === 'home') return true;
  if (item.scope === 'personal') return false;
  return _hasScopeGrant(principal, item.scope_key, opts.access)
      || _hasItemGrant(principal, item.item_id, opts.access);
}

function _canWrite(item, opts = {}) {
  if (!item) return false;
  const principal = String(opts.principal || '');
  if (item.principal !== principal) {
    // a write grant on the scope or the item
    const ok = _identified(opts)
      && (_hasScopeGrant(principal, item.scope_key, opts.access)
          || _hasItemGrant(principal, item.item_id, opts.access));
    if (!ok) return false;
    // write grants carry permission='write'
    const w = mem.access.some((g) => g.principal === principal
      && g.permission === 'write'
      && (g.item_id === item.item_id || (g.scope_key && g.scope_key === item.scope_key))
      && (!g.expires_at || Date.parse(g.expires_at) > Date.now()));
    return w;
  }
  return true; // owner writes their own, any scope
}

// ── events (law 3) ─────────────────────────────────────────────────────────
async function _appendEvent(itemId, action, actor, detail = {}) {
  // bound the detail: before/after bodies are the only large fields, cap them
  const safe = {};
  for (const [k, v] of Object.entries(detail || {})) {
    if (v === undefined) continue;
    const s = typeof v === 'string' ? v : JSON.stringify(v);
    safe[k] = s.length > 4000 ? s.slice(0, 4000) + '…[truncated]' : v;
  }
  if (pool) {
    await ensureSchema();
    await pool.query(
      'INSERT INTO hivv_mem_events (item_id, action, actor, detail) VALUES ($1,$2,$3,$4)',
      [itemId, action, actor, JSON.stringify(safe)]);
    return;
  }
  mem.events.push({ event_id: mem.events.length + 1, item_id: itemId, action, actor, detail: safe, at: new Date().toISOString() });
  if (mem.events.length > MAX.events_ring) mem.events.splice(0, mem.events.length - MAX.events_ring);
  _saveLocal();
}

// ── write: create ──────────────────────────────────────────────────────────
async function create(body, { principal, node_id = null, admin = false } = {}) {
  const p = String(principal || '').trim();
  if (!p) return { error: 'NO_IDENTITY' };
  const s = sanitize(body);
  if (s.error) return s;
  const it = s.item;
  const source = it.source || (node_id ? `agent:${node_id}` : 'human');

  if (pool) {
    await ensureSchema();
    const r = await pool.query(
      `INSERT INTO hivv_mem_items
         (principal, scope, scope_key, category, title, body, tags, status, source, source_ref, expires_at, search_tsv)
       VALUES ($1,$2,$3,$4,$5,$6,$7,'proposed',$8,$9,$10,
               to_tsvector('simple', $5::text || ' ' || $6::text || ' ' || array_to_string($7::text[],' ')))
       RETURNING *`,
      [p, it.scope, it.scope_key, it.category, it.title, it.body, it.tags,
       source, it.source_ref, it.expires_at]);
    const item = r.rows[0];
    await _appendEvent(item.item_id, 'create', p, { scope: it.scope, category: it.category });
    return { ok: true, item };
  }

  const item = {
    item_id: crypto.randomUUID(), principal: p, scope: it.scope, scope_key: it.scope_key,
    category: it.category, title: it.title, body: it.body, tags: it.tags,
    status: 'proposed', source, source_ref: it.source_ref, expires_at: it.expires_at,
    created_at: new Date().toISOString(), updated_at: new Date().toISOString(),
  };
  mem.items.unshift(item);
  if (mem.items.length > MAX.items) mem.items.pop();
  await _appendEvent(item.item_id, 'create', p, { scope: it.scope, category: it.category });
  _saveLocal();
  return { ok: true, item };
}

// ── read: one item (law 2 → 404, never 403) ───────────────────────────────
async function get(itemId, opts = {}) {
  if (!UUID_RE.test(String(itemId || ''))) return { error: 'not_found' };
  let item = null;
  let evidence = [];
  let relations = [];
  if (pool) {
    await ensureSchema();
    const r = await pool.query('SELECT * FROM hivv_mem_items WHERE item_id = $1', [itemId]);
    item = r.rows[0] || null;
    if (item && _canRead(item, opts)) {
      const e = await pool.query('SELECT * FROM hivv_mem_evidence WHERE item_id = $1 ORDER BY created_at DESC LIMIT 50', [itemId]);
      evidence = e.rows;
      const rel = await pool.query(
        `SELECT src, dst, kind, created_at FROM hivv_mem_relations
          WHERE src = $1 OR dst = $1 LIMIT 100`, [itemId]);
      relations = rel.rows;
    }
  } else {
    _loadLocalOnce();
    item = mem.items.find((i) => i.item_id === itemId) || null;
    if (item && _canRead(item, opts)) {
      evidence = []; // local mode keeps evidence in the event trail
      relations = mem.relations || [];
    }
  }
  if (!_canRead(item, opts)) return { error: 'not_found' };
  return { item, evidence, relations };
}

let _localLoaded = false;
function _loadLocalOnce() {
  if (_localLoaded) return;
  _localLoaded = true;
  _loadLocal();
}
function _markDirty() { _localLoaded = true; }

// ── read: list with filters (law 2) ────────────────────────────────────────
async function list(opts = {}) {
  const {
    principal = '', scopes = [], admin = false,
    scope = null, category = null, status = null, tag = null,
    limit = 25, cursor = null,
  } = opts;
  const lim = Math.max(1, Math.min(Number(limit) || 25, MAX.list));
  const identified = _identified({ scopes, admin });

  if (pool) {
    await ensureSchema();
    const params = [String(principal || ''), identified];
    let where = _visibleWhere();
    if (scope) { params.push(scope); where += ` AND i.scope = $${params.length}`; }
    if (category && CATEGORIES.includes(category)) { params.push(category); where += ` AND i.category = $${params.length}`; }
    if (status && STATUSES.includes(status)) { params.push(status); where += ` AND i.status = $${params.length}`; }
    if (tag) { params.push(tag); where += ` AND $${params.length} = ANY(i.tags)`; }
    if (cursor) { params.push(cursor); where += ` AND i.created_at < $${params.length}`; }
    params.push(lim);
    const r = await pool.query(
      `SELECT i.* FROM hivv_mem_items i
        WHERE ${where} AND (i.expires_at IS NULL OR i.expires_at > NOW())
        ORDER BY i.created_at DESC LIMIT $${params.length}`, params);
    return { items: r.rows, identified };
  }

  _loadLocalOnce();
  const now = Date.now();
  const items = mem.items.filter((i) => {
    if (!_canRead(i, { principal, scopes, admin })) return false;
    if (i.expires_at && Date.parse(i.expires_at) <= now) return false;
    if (scope && i.scope !== scope) return false;
    if (category && i.category !== category) return false;
    if (status && i.status !== status) return false;
    if (tag && !(i.tags || []).includes(tag)) return false;
    if (cursor && !(i.created_at < cursor)) return false;
    return true;
  }).slice(0, lim);
  return { items, identified };
}

// ── write: correct / update (law 3 — before/after event) ───────────────────
async function update(itemId, patch, opts = {}) {
  const { principal = '', scopes = [], admin = false, action = 'update' } = opts;
  if (!UUID_RE.test(String(itemId || ''))) return { error: 'not_found' };
  if (!patch || typeof patch !== 'object') return { error: 'invalid_body' };
  for (const k of Object.keys(patch)) {
    if (!['title', 'body', 'category', 'tags', 'status', 'expires_at'].includes(k)) {
      return { error: 'refused_field', field: String(k).slice(0, 64) };
    }
  }

  if (pool) {
    await ensureSchema();
    const cur = await pool.query('SELECT * FROM hivv_mem_items WHERE item_id = $1', [itemId]);
    const item = cur.rows[0] || null;
    if (!item || !_canWrite(item, { principal, scopes, admin })) return { error: 'not_found' };

    const sets = [];
    const params = [];
    const before = {};
    if (patch.title !== undefined) {
      const t = String(patch.title).trim();
      if (!t || t.length > MAX.title) return { error: 'invalid', field: 'title' };
      params.push(t); sets.push(`title = $${params.length}`); before.title = item.title;
    }
    if (patch.body !== undefined) {
      const b = String(patch.body);
      if (!b.trim() || b.length > MAX.body) return { error: 'invalid', field: 'body' };
      params.push(b); sets.push(`body = $${params.length}`); before.body = item.body;
    }
    if (patch.category !== undefined) {
      if (!CATEGORIES.includes(patch.category)) return { error: 'invalid', field: 'category', allowed: CATEGORIES };
      params.push(patch.category); sets.push(`category = $${params.length}`); before.category = item.category;
    }
    let newTags = null;   // validated tags, reused for the search vector below
    if (patch.tags !== undefined) {
      const tags = _tags(patch.tags);
      if (tags.error) return tags;
      newTags = tags.tags;
      params.push(newTags); sets.push(`tags = $${params.length}`); before.tags = item.tags;
    }
    if (patch.status !== undefined) {
      if (!STATUSES.includes(patch.status)) return { error: 'invalid', field: 'status', allowed: STATUSES };
      params.push(patch.status); sets.push(`status = $${params.length}`); before.status = item.status;
    }
    if (patch.expires_at !== undefined) {
      if (patch.expires_at === null) { sets.push('expires_at = NULL'); }
      else {
        const t = Date.parse(String(patch.expires_at));
        if (!Number.isFinite(t)) return { error: 'invalid', field: 'expires_at' };
        params.push(new Date(t).toISOString()); sets.push(`expires_at = $${params.length}`);
      }
      before.expires_at = item.expires_at;
    }
    if (!sets.length) return { error: 'invalid', hint: 'nothing to update' };
    sets.push('updated_at = NOW()');
    // rewrite the search vector from the POST-update values — three bound
    // params; the tsv expression itself stays literal SQL (never client text)
    params.push(patch.title !== undefined ? String(patch.title).trim() : item.title);
    const tTitle = `$${params.length}`;
    params.push(patch.body !== undefined ? String(patch.body) : item.body);
    const tBody = `$${params.length}`;
    const tagList = newTags !== null ? newTags : (item.tags || []);
    params.push(tagList);
    const tTags = `$${params.length}`;
    sets.push(`search_tsv = to_tsvector('simple', ${tTitle}::text || ' ' || ${tBody}::text || ' ' || array_to_string(${tTags}::text[],' '))`);
    params.push(itemId);
    const r = await pool.query(
      `UPDATE hivv_mem_items SET ${sets.join(', ')} WHERE item_id = $${params.length} RETURNING *`, params);
    const updated = r.rows[0];
    await _appendEvent(itemId, action, String(principal || ''), {
      before, after: { title: updated.title, status: updated.status, category: updated.category },
    });
    return { ok: true, item: updated };
  }

  _loadLocalOnce();
  const item = mem.items.find((i) => i.item_id === itemId) || null;
  if (!item || !_canWrite(item, { principal, scopes, admin })) return { error: 'not_found' };
  const before = {};
  for (const k of ['title', 'body', 'category', 'tags', 'status', 'expires_at']) {
    if (patch[k] !== undefined) before[k] = item[k];
  }
  if (patch.title !== undefined) {
    const t = String(patch.title).trim();
    if (!t || t.length > MAX.title) return { error: 'invalid', field: 'title' };
    item.title = t;
  }
  if (patch.body !== undefined) {
    const b = String(patch.body);
    if (!b.trim() || b.length > MAX.body) return { error: 'invalid', field: 'body' };
    item.body = b;
  }
  if (patch.category !== undefined) {
    if (!CATEGORIES.includes(patch.category)) return { error: 'invalid', field: 'category', allowed: CATEGORIES };
    item.category = patch.category;
  }
  if (patch.tags !== undefined) {
    const tags = _tags(patch.tags);
    if (tags.error) return tags;
    item.tags = tags.tags;
  }
  if (patch.status !== undefined) {
    if (!STATUSES.includes(patch.status)) return { error: 'invalid', field: 'status', allowed: STATUSES };
    item.status = patch.status;
  }
  if (patch.expires_at !== undefined) {
    if (patch.expires_at === null) item.expires_at = null;
    else {
      const t = Date.parse(String(patch.expires_at));
      if (!Number.isFinite(t)) return { error: 'invalid', field: 'expires_at' };
      item.expires_at = new Date(t).toISOString();
    }
  }
  item.updated_at = new Date().toISOString();
  await _appendEvent(itemId, action, String(principal || ''), {
    before, after: { title: item.title, status: item.status, category: item.category },
  });
  _saveLocal();
  return { ok: true, item };
}

function _tags(raw) {
  if (!Array.isArray(raw)) return { error: 'invalid', field: 'tags' };
  if (raw.length > MAX.tags) return { error: 'invalid', field: 'tags', hint: `<=${MAX.tags}` };
  const out = [];
  for (const t of raw) {
    const s = String(t == null ? '' : t).trim();
    if (!s) continue;
    if (s.length > MAX.tag_len) return { error: 'invalid', field: 'tags' };
    if (!out.includes(s)) out.push(s);
  }
  return { tags: out };
}


// ── write: delete (law 3 — tombstone, content purged) ──────────────────────
async function remove(itemId, opts = {}) {
  const { principal = '', scopes = [], admin = false } = opts;
  if (!UUID_RE.test(String(itemId || ''))) return { error: 'not_found' };
  // DELETE is the ONE operation that scrubs prior detail (law 3's exception,
  // deliberate): content rights beat history completeness — a correction's
  // before/after would otherwise keep the body alive forever inside the
  // events table. The scrub itself is recorded by the tombstone below, and
  // the ACTOR column is never touched (it is how the owner is found later).
  if (pool) {
    await ensureSchema();
    const cur = await pool.query('SELECT * FROM hivv_mem_items WHERE item_id = $1', [itemId]);
    const item = cur.rows[0] || null;
    // owner or operator only — a write grant does not confer destruction
    if (!item || (item.principal !== String(principal || '') && !admin)) return { error: 'not_found' };
    await pool.query(
      "UPDATE hivv_mem_events SET detail = '{\"purged\":true}'::jsonb WHERE item_id = $1",
      [itemId]);
    await _appendEvent(itemId, 'delete', String(principal || ''), { purged: true });
    await pool.query('DELETE FROM hivv_mem_items WHERE item_id = $1', [itemId]);
    await pool.query('DELETE FROM hivv_mem_access WHERE item_id = $1', [itemId]);
    return { ok: true, item_id: itemId };
  }
  _loadLocalOnce();
  const i = mem.items.findIndex((x) => x.item_id === itemId);
  if (i < 0) return { error: 'not_found' };
  if (mem.items[i].principal !== String(principal || '') && !admin) return { error: 'not_found' };
  for (const e of mem.events) {
    if (e.item_id === itemId) e.detail = { purged: true };
  }
  await _appendEvent(itemId, 'delete', String(principal || ''), { purged: true });
  mem.items.splice(i, 1);
  for (let j = (mem.access || []).length - 1; j >= 0; j--) {
    if (mem.access[j].item_id === itemId) mem.access.splice(j, 1);
  }
  _saveLocal();
  return { ok: true, item_id: itemId };
}


// ==========================================================================
// M2 - search (law 9: report which engine answered, never block)
// ==========================================================================
// Three modes in one function: filters (exact), full-text (fts), trgm
// fallback. Local mode uses the same token-overlap scorer CODEMEM uses
// (_mem_score parity) so a hub hit and a local hit rank identically.

function _tokens(q) {
  return String(q || '').toLowerCase().split(/[^a-z0-9]+/).filter((t) => t.length > 1);
}

// CODEMEM parity: count query tokens the text carries
function _overlapScore(query, text) {
  const toks = _tokens(query);
  if (!toks.length) return 0;
  const hay = new Set(_tokens(text));
  let n = 0;
  for (const t of toks) if (hay.has(t)) n++;
  return n;
}

// deterministic contextual weighting (plan section 7): scope +3, verified
// +2, recency half-life 30d, superseded -4. Constants documented, not learned.
function _contextBoost(item, opts) {
  let b = 0;
  if (opts.scope && item.scope === opts.scope) b += 3;
  if (opts.scope_key && item.scope_key === opts.scope_key) b += 3;
  if (item.status === 'verified' || item.status === 'accepted') b += 2;
  if (item.status === 'superseded') b -= 4;
  if (item.status === 'rejected' || item.status === 'stale') b -= 2;
  const ageDays = (Date.now() - Date.parse(item.created_at)) / 86400000;
  b += Math.max(0, 3 - ageDays / 10);   // recency: +3 now, 0 at 30d
  return b;
}

// K1.5: which ENGINE answered, and how long it took — the denominator
// behind every "search relevance" number K2 will aggregate. Never throws.
function _countSearch(engine, startedMs) {
  try {
    const t = require('./telemetry');
    t.counter('memory_searches_total', { engine: engine || 'unknown' });
    t.histogram('memory_search_ms', { engine: engine || 'unknown' }, Date.now() - (startedMs || Date.now()));
  } catch (_e) { /* telemetry must never break a search */ }
}

async function search(q, opts = {}) {
  const _searchStarted = Date.now();
  const {
    principal = '', scopes = [], admin = false,
    scope = null, category = null, status = null, tag = null,
    limit = 20,
  } = opts;
  const lim = Math.max(1, Math.min(Number(limit) || 20, MAX.search));
  const query = String(q || '').trim();
  const identified = _identified({ scopes, admin });

  if (pool) {
    await ensureSchema();
    const params = [String(principal || ''), identified];
    let where = _visibleWhere();
    if (scope) { params.push(scope); where += ` AND i.scope = $${params.length}`; }
    if (category && CATEGORIES.includes(category)) { params.push(category); where += ` AND i.category = $${params.length}`; }
    if (status && STATUSES.includes(status)) { params.push(status); where += ` AND i.status = $${params.length}`; }
    if (tag) { params.push(tag); where += ` AND $${params.length} = ANY(i.tags)`; }

    let engine = 'fts';
    let ranked = [];
    if (query) {
      // pass 1: full-text — OR semantics, not AND. websearch_to_tsquery
      // spaces words into `a & b & c`, and with NO stemming ('simple') one
      // inflected word kills the whole match (found live: "lease lock
      // crashed bee" → 0 hits against "leases … locks"). Search must RANK
      // partial matches, not demand every token. Tokens are already
      // sanitized to [a-z0-9]+ by _tokens(), so joining with | cannot
      // inject a tsquery operator.
      const orQuery = _tokens(query).join(' | ');
      // each pass gets ITS OWN trailing params — the base array (identity +
      // filters, $1..$n) is shared, so a fallback never carries a param it
      // does not reference (Postgres rejects that: 42P18).
      const qIdx = params.length + 1;
      const fts = await pool.query(
        `SELECT i.*, ts_rank(i.search_tsv, to_tsquery('simple', $${qIdx})) AS rank
            FROM hivv_mem_items i
           WHERE ${where}
             AND (i.expires_at IS NULL OR i.expires_at > NOW())
             AND i.search_tsv @@ to_tsquery('simple', $${qIdx})
           ORDER BY rank DESC, i.updated_at DESC
           LIMIT $${qIdx + 1}`,
        params.concat([orQuery || query, lim]));
      ranked = fts.rows;
      // pass 2: trgm/ILIKE fallback — only when FTS found nothing. These
      // match on the RAW query (the OR-joined tsquery string would be
      // literal garbage inside similarity() / LIKE), so push it as its own
      // param. The extension may be absent: the trgm query errors and we
      // degrade to core ILIKE (law 9 — say which engine answered).
      if (!ranked.length) {
        engine = 'trgm';
        const rawIdx = params.length + 1;
        const trgmParams = params.concat([query, lim]);
        try {
          const tr = await pool.query(
            `SELECT i.*, similarity(COALESCE(i.title,'') || ' ' || COALESCE(i.body,''), $${rawIdx}) AS rank
                FROM hivv_mem_items i
               WHERE ${where}
                 AND (i.expires_at IS NULL OR i.expires_at > NOW())
                 AND (COALESCE(i.title,'') || ' ' || COALESCE(i.body,'')) % $${rawIdx}
               ORDER BY rank DESC LIMIT $${rawIdx + 1}`,
            trgmParams);
          ranked = tr.rows;
        } catch (_e) {
          engine = 'ilike';
          const il = await pool.query(
            `SELECT i.*, 0.5 AS rank FROM hivv_mem_items i
              WHERE ${where}
                AND (i.expires_at IS NULL OR i.expires_at > NOW())
                AND (LOWER(i.title) LIKE '%' || LOWER($${rawIdx}) || '%'
                     OR LOWER(i.body) LIKE '%' || LOWER($${rawIdx}) || '%')
              ORDER BY i.updated_at DESC LIMIT $${rawIdx + 1}`,
            trgmParams);
          ranked = il.rows;
        }
      }
    } else {
      engine = 'filter';
      const f = await pool.query(
        `SELECT i.*, 0 AS rank FROM hivv_mem_items i
          WHERE ${where} AND (i.expires_at IS NULL OR i.expires_at > NOW())
          ORDER BY i.updated_at DESC LIMIT $${params.length + 1}`,
        params.concat([lim]));
      ranked = f.rows;
    }

    const items = ranked.map((it) => ({
      item: it,
      why: {
        engine,
        rank: Math.round((Number(it.rank) || 0) * 1000) / 1000,
        boost: _contextBoost(it, opts),
        terms: query ? _tokens(query).slice(0, 8) : [],
      },
    }));
    _countSearch(engine, _searchStarted);
    return { ok: true, engine, query_digest: _digest(query), count: items.length, items };
  }

  // -- local mode: token overlap parity with CODEMEM's _mem_score ----------
  _loadLocalOnce();
  const now = Date.now();
  const scored = [];
  for (const it of mem.items) {
    if (!_canRead(it, { principal, scopes, admin })) continue;
    if (it.expires_at && Date.parse(it.expires_at) <= now) continue;
    if (scope && it.scope !== scope) continue;
    if (category && it.category !== category) continue;
    if (status && it.status !== status) continue;
    if (tag && !(it.tags || []).includes(tag)) continue;
    const hay = `${it.title} ${it.body} ${(it.tags || []).join(' ')}`;
    const s = query ? _overlapScore(query, hay) : 1;
    if (query && s <= 0) continue;
    scored.push({ item: it, raw: s + _contextBoost(it, opts) });
  }
  scored.sort((a, b) => b.raw - a.raw || String(b.item.updated_at).localeCompare(String(a.item.updated_at)));
  const cut = scored.slice(0, lim);
  _countSearch('local', _searchStarted);
  return {
    ok: true, engine: 'local', query_digest: _digest(query), count: cut.length,
    items: cut.map((s) => ({
      item: s.item,
      why: { engine: 'local', rank: s.raw, boost: _contextBoost(s.item, opts),
             terms: query ? _tokens(query).slice(0, 8) : [] },
    })),
  };
}

function _digest(q) {
  if (!q) return null;
  return crypto.createHash('sha256').update(String(q)).digest('hex');
}

// ==========================================================================
// M2 - the context package (the token-saver, plan section 7)
// ==========================================================================
// Fills buckets in order, truncates bodies before dropping items, stops at
// the token budget, and says truncated. One request inherits a week of work.

function _approxTokens(s) { return Math.ceil(String(s || '').length / 4); }

async function context(args = {}, opts = {}) {
  const { q = '', project = '', limit = 40, budget = MAX.context_budget } = args;
  const out = await search(q, Object.assign({}, opts, {
    scope_key: project || null, limit,
  }));
  if (out.error) return out;

  const buckets = { memories: [], decisions: [], problems: [], procedures: [],
    attempts: [], commitments: [], unresolved: [] };
  const seen = new Set();
  let used = 0;
  let truncated = false;

  const pick = (item, bucket) => {
    if (seen.has(item.item_id)) return;
    const body = item.body.length > 300 ? item.body.slice(0, 300) + '…' : item.body;
    const cost = _approxTokens(item.title) + _approxTokens(body) + 20;
    if (used + cost > budget) { truncated = true; return; }
    seen.add(item.item_id);
    used += cost;
    buckets[bucket].push({
      item_id: item.item_id, title: item.title, body,
      category: item.category, status: item.status, scope: item.scope,
      tags: item.tags, updated_at: item.updated_at,
    });
  };

  for (const hit of out.items) {
    const it = hit.item;
    if (it.category === 'architectural' || (it.status === 'accepted' && it.category === 'semantic')) pick(it, 'decisions');
    else if (it.status === 'rejected' || it.status === 'stale') pick(it, 'problems');
    else if (it.category === 'procedural') pick(it, 'procedures');
    else if (it.status === 'superseded') pick(it, 'attempts');
    else if (it.category === 'commitment' && it.status !== 'accepted') pick(it, 'commitments');
    else if (it.status === 'proposed' || it.status === 'observed') pick(it, 'unresolved');
    else pick(it, 'memories');
    if (used >= budget) { truncated = true; break; }
  }

  // relations among returned ids only (never a reason to fetch more)
  const ids = [...seen];
  let relations = [];
  if (pool && ids.length) {
    await ensureSchema();
    const r = await pool.query(
      `SELECT src, dst, kind FROM hivv_mem_relations
        WHERE src = ANY($1::uuid[]) AND dst = ANY($1::uuid[]) LIMIT 50`, [ids]);
    relations = r.rows;
  } else if (mem.relations) {
    relations = mem.relations.filter((x) => seen.has(x.src) && seen.has(x.dst)).slice(0, 50);
  }

  return {
    ok: true, engine: out.engine, query_digest: out.query_digest,
    budget_tokens: budget, used_tokens: used, truncated,
    relations, counts: Object.fromEntries(Object.entries(buckets).map(([k, v]) => [k, v.length])),
    ...buckets,
  };
}

// ==========================================================================
// M3 - evidence, verify, relate, share, unshare, feedback, events, stats,
//      export
// ==========================================================================

async function _loadItem(itemId, opts) {
  const r = await get(itemId, opts);   // law 2 rides get: 404 when invisible
  if (r.error) return r;
  return r;
}

async function verify(itemId, { status = 'verified', basis = null, evidence = null } = {}, opts = {}) {
  const r = await _loadItem(itemId, opts);
  if (r.error) return r;
  const item = r.item;
  if (item.principal !== String(opts.principal || '') && !opts.admin) {
    return { error: 'not_found' };   // verifying someone else's memory = write
  }
  // law 4: verification needs grounds - evidence row OR an explicit basis
  const hasEvidence = (r.evidence || []).length > 0;
  if (status === 'verified' && !hasEvidence && !basis) {
    return { error: 'verify_needs_basis', hint: 'pass {basis:"…"} or attach evidence first' };
  }
  if (evidence) {
    const e = await addEvidence(itemId, evidence, opts);
    if (e.error) return e;
  }
  const up = await update(itemId, { status }, Object.assign({}, opts, {
    action: status === 'rejected' ? 'reject' : 'verify',
  }));
  if (up.error) return up;
  if (basis) await _appendEvent(itemId, 'verify', String(opts.principal || ''), { basis: String(basis).slice(0, 2000) });
  return { ok: true, item: up.item };
}

async function addEvidence(itemId, body = {}, opts = {}) {
  const r = await _loadItem(itemId, opts);
  if (r.error) return r;
  if (r.item.principal !== String(opts.principal || '') && !_canWrite(r.item, opts)) {
    return { error: 'not_found' };
  }
  const kind = EVIDENCE_KINDS.includes(body.kind) ? body.kind : 'note';
  const ref = body.ref ? String(body.ref).trim().slice(0, 500) : null;
  const note = body.note ? String(body.note).trim().slice(0, 2000) : null;
  if (!ref && !note) return { error: 'invalid', hint: 'evidence needs a ref or a note' };
  const actor = String(opts.principal || '');
  if (pool) {
    await ensureSchema();
    const e = await pool.query(
      `INSERT INTO hivv_mem_evidence (item_id, kind, ref, note, actor)
       VALUES ($1,$2,$3,$4,$5) RETURNING *`, [itemId, kind, ref, note, actor]);
    await _appendEvent(itemId, 'verify', actor, { evidence: kind });
    return { ok: true, evidence: e.rows[0] };
  }
  _loadLocalOnce();
  const ev = { evidence_id: (mem.evidence || []).length + 1, item_id: itemId,
    kind, ref, note, actor, created_at: new Date().toISOString() };
  if (!mem.evidence) mem.evidence = [];
  mem.evidence.push(ev);
  await _appendEvent(itemId, 'verify', actor, { evidence: kind });
  _saveLocal();
  return { ok: true, evidence: ev };
}

async function relate(srcId, dstId, kind = 'related', opts = {}) {
  if (!RELATION_KINDS.includes(kind)) return { error: 'invalid', field: 'kind', allowed: RELATION_KINDS };
  if (!UUID_RE.test(String(dstId || ''))) return { error: 'invalid', field: 'dst' };
  if (String(srcId) === String(dstId)) return { error: 'invalid', hint: 'a memory cannot relate to itself' };
  const a = await _loadItem(srcId, opts);
  if (a.error) return a;
  const b = await _loadItem(dstId, opts);   // both ends must be visible
  if (b.error) return { error: 'not_found', hint: 'the destination must be visible to you too' };
  const actor = String(opts.principal || '');
  if (pool) {
    await ensureSchema();
    const r = await pool.query(
      `INSERT INTO hivv_mem_relations (src, dst, kind, principal)
       VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING RETURNING src, dst, kind`,
      [srcId, dstId, kind, actor]);
    if (!r.rows.length) return { error: 'exists', hint: 'that relation already exists' };
    await _appendEvent(srcId, 'relate', actor, { dst: dstId, kind });
    return { ok: true, relation: r.rows[0] };
  }
  _loadLocalOnce();
  if (!mem.relations) mem.relations = [];
  if (mem.relations.some((x) => x.src === srcId && x.dst === dstId && x.kind === kind)) {
    return { error: 'exists', hint: 'that relation already exists' };
  }
  const rel = { src: srcId, dst: dstId, kind, principal: actor, created_at: new Date().toISOString() };
  mem.relations.push(rel);
  await _appendEvent(srcId, 'relate', actor, { dst: dstId, kind });
  _saveLocal();
  return { ok: true, relation: rel };
}

// share: grant per-item OR per-scope access. Ownership check first - you can
// only grant what you own (a write grant does not confer re-sharing).
async function share(itemId, { principal, permission = 'read', scope_key = null, expires_at = null } = {}, opts = {}) {
  if (!principal || !String(principal).trim()) return { error: 'invalid', field: 'principal', hint: 'who to grant to' };
  const p = String(principal).trim().slice(0, 128);
  if (p === String(opts.principal || '')) return { error: 'invalid', hint: 'you already own this' };
  const r = await _loadItem(itemId, opts);
  if (r.error) return r;
  const item = r.item;
  if (item.principal !== String(opts.principal || '') && !opts.admin) {
    return { error: 'not_found', hint: 'only the owner can share' };
  }
  const perm = permission === 'write' ? 'write' : 'read';
  const actor = String(opts.principal || '');
  // a scope grant only makes sense when it matches the item's scope
  const sKey = scope_key ? String(scope_key).trim().slice(0, 120) : null;
  if (sKey && sKey !== item.scope_key) {
    return { error: 'invalid', field: 'scope_key', hint: 'the grant scope must match the memory\'s scope' };
  }
  if (pool) {
    await ensureSchema();
    const r2 = await pool.query(
      `INSERT INTO hivv_mem_access (scope_key, item_id, principal, permission, granted_by, expires_at)
       VALUES ($1,$2,$3,$4,$5,$6)
       ON CONFLICT DO NOTHING
       RETURNING scope_key, item_id, principal, permission, granted_by, expires_at`,
      [sKey, sKey ? null : itemId, p, perm, actor, expires_at]);
    if (!r2.rows.length) return { error: 'exists', hint: 'that grant already exists' };
    await _appendEvent(itemId, 'share', actor, { to: p, permission: perm, scope_key: sKey });
    return { ok: true, grant: r2.rows[0] };
  }
  _loadLocalOnce();
  if (!mem.access) mem.access = [];
  const dup = mem.access.some((g) => g.principal === p && g.permission === perm
    && (sKey ? g.scope_key === sKey : g.item_id === itemId));
  if (dup) return { error: 'exists', hint: 'that grant already exists' };
  const grant = { scope_key: sKey, item_id: sKey ? null : itemId, principal: p,
    permission: perm, granted_by: actor, expires_at: expires_at || null,
    created_at: new Date().toISOString() };
  mem.access.push(grant);
  await _appendEvent(itemId, 'share', actor, { to: p, permission: perm, scope_key: sKey });
  _saveLocal();
  return { ok: true, grant };
}

async function unshare(itemId, { principal = null, permission = null, scope_key = null } = {}, opts = {}) {
  const r = await _loadItem(itemId, opts);
  if (r.error) return r;
  if (r.item.principal !== String(opts.principal || '') && !opts.admin) {
    return { error: 'not_found', hint: 'only the owner can revoke' };
  }
  const actor = String(opts.principal || '');
  if (pool) {
    await ensureSchema();
    const params = [itemId];
    let where = 'item_id = $1';
    if (principal) { params.push(String(principal).trim()); where += ` AND principal = $${params.length}`; }
    if (permission) { params.push(permission === 'write' ? 'write' : 'read'); where += ` AND permission = $${params.length}`; }
    if (scope_key) { params.push(String(scope_key).trim()); where += ` AND scope_key = $${params.length}`; }
    const r2 = await pool.query(`DELETE FROM hivv_mem_access WHERE ${where} RETURNING principal`, params);
    if (r2.rowCount) await _appendEvent(itemId, 'unshare', actor, { removed: r2.rowCount });
    return { ok: true, removed: r2.rowCount };
  }
  _loadLocalOnce();
  if (!mem.access) return { ok: true, removed: 0 };
  let removed = 0;
  for (let i = mem.access.length - 1; i >= 0; i--) {
    const g = mem.access[i];
    if (g.item_id !== itemId) continue;
    if (principal && g.principal !== String(principal).trim()) continue;
    if (permission && g.permission !== (permission === 'write' ? 'write' : 'read')) continue;
    if (scope_key && g.scope_key !== String(scope_key).trim()) continue;
    mem.access.splice(i, 1); removed++;
  }
  if (removed) await _appendEvent(itemId, 'unshare', actor, { removed });
  _saveLocal();
  return { ok: true, removed };
}

async function feedback(itemId, { useful = true, query = null, note = null } = {}, opts = {}) {
  const r = await _loadItem(itemId, opts);
  if (r.error) return r;
  const digest = query ? _digest(query) : null;   // law 10: digest, never raw
  const actor = String(opts.principal || '');
  const noteS = note ? String(note).trim().slice(0, 1000) : null;
  if (pool) {
    await ensureSchema();
    const f = await pool.query(
      `INSERT INTO hivv_mem_feedback (item_id, principal, useful, query_digest, note)
       VALUES ($1,$2,$3,$4,$5) RETURNING feedback_id`,
      [itemId, actor, Boolean(useful), digest, noteS]);
    await _appendEvent(itemId, 'feedback', actor, { useful: Boolean(useful) });
    _countFeedback(Boolean(useful));
    return { ok: true, feedback_id: f.rows[0].feedback_id };
  }
  _loadLocalOnce();
  if (!mem.feedback) mem.feedback = [];
  const fb = { feedback_id: mem.feedback.length + 1, item_id: itemId, principal: actor,
    useful: Boolean(useful), query_digest: digest, note: noteS,
    created_at: new Date().toISOString() };
  mem.feedback.push(fb);
  await _appendEvent(itemId, 'feedback', actor, { useful: Boolean(useful) });
  _saveLocal();
  _countFeedback(Boolean(useful));
  return { ok: true, feedback_id: fb.feedback_id };
}

// K1.5: feedback VOLUME (the usefulness RATE is K2 — it needs n + a window).
function _countFeedback(useful) {
  try {
    require('./telemetry').counter('memory_feedback_total', { outcome: useful ? 'useful' : 'not_useful' });
  } catch (_e) { /* ignore */ }
}

async function events(itemId, opts = {}) {
  if (!UUID_RE.test(String(itemId || ''))) return { error: 'not_found' };
  const r = await _loadItem(itemId, opts);   // visibility before history
  if (r.error) {
    // TOMBSTONE PATH: the item is gone, so ownership cannot ride the row.
    // The create event's ACTOR column survives the content scrub (delete
    // purges detail, never actors) — that actor, or an operator, may read
    // the history. Anyone else still gets 404 (existence is protected).
    const owner = await _tombstoneOwner(itemId);
    if (!owner || (owner !== String(opts.principal || '') && !opts.admin)) {
      return { error: 'not_found' };
    }
  }
  if (pool) {
    await ensureSchema();
    const e = await pool.query(
      'SELECT event_id, action, actor, detail, at FROM hivv_mem_events WHERE item_id = $1 ORDER BY event_id DESC LIMIT 200',
      [itemId]);
    return { events: e.rows, tombstone: r.error === 'not_found' };
  }
  _loadLocalOnce();
  return {
    events: mem.events.filter((x) => x.item_id === itemId).slice(-200).reverse(),
    tombstone: r.error === 'not_found',
  };
}

async function _tombstoneOwner(itemId) {
  if (pool) {
    try {
      await ensureSchema();
      const e = await pool.query(
        "SELECT actor FROM hivv_mem_events WHERE item_id = $1 AND action = 'create' LIMIT 1",
        [itemId]);
      return e.rows[0] ? e.rows[0].actor : null;
    } catch (_e) { return null; }
  }
  _loadLocalOnce();
  const e = mem.events.find((x) => x.item_id === itemId && x.action === 'create');
  return e ? e.actor : null;
}

async function stats(opts = {}) {
  const { principal = '', scopes = [], admin = false } = opts;
  const identified = _identified({ scopes, admin });
  if (pool) {
    await ensureSchema();
    const p = [String(principal || ''), identified];
    const byScope = await pool.query(
      `SELECT i.scope, count(*)::int AS n FROM hivv_mem_items i
        WHERE ${_visibleWhere()} GROUP BY i.scope`, p);
    const byCategory = await pool.query(
      `SELECT i.category, count(*)::int AS n FROM hivv_mem_items i
        WHERE ${_visibleWhere()} GROUP BY i.category`, p);
    const byStatus = await pool.query(
      `SELECT i.status, count(*)::int AS n FROM hivv_mem_items i
        WHERE ${_visibleWhere()} GROUP BY i.status`, p);
    let recent = [];
    if (identified) {
      const rr = await pool.query(
        `SELECT e.action, e.at, left(e.detail::text, 200) AS detail FROM hivv_mem_events e
          WHERE e.item_id IN (SELECT item_id FROM hivv_mem_items i WHERE ${_visibleWhere()})
          ORDER BY e.at DESC LIMIT 20`, p);
      recent = rr.rows;
    }
    // K1.9: THE READER FOR THE WRITE-ONLY STORE. hivv_mem_feedback had an
    // INSERT and no query anywhere in the repo — usefulness was collected
    // and dropped. Two laws hold here: (a) visibility — feedback counts
    // only through items YOU can see, joined on the same predicate as every
    // other read; (b) law 2 — the rate carries its n, and is null (never 0)
    // when nothing was ever said.
    let feedback = { useful: null, not_useful: null, total: null, rate: null, n: 0 };
    try {
      const fb = await pool.query(
        `SELECT count(*)::int AS total,
                count(*) FILTER (WHERE f.useful)::int AS useful
           FROM hivv_mem_feedback f
           JOIN hivv_mem_items i ON i.item_id = f.item_id
          WHERE ${_visibleWhere()}`, p);
      const total = Number(fb.rows[0].total) || 0;
      const useful = Number(fb.rows[0].useful) || 0;
      feedback = {
        useful, not_useful: total - useful, total,
        rate: total > 0 ? Math.round((useful / total) * 1000) / 1000 : null,
        n: total,
      };
    } catch (_e) { /* feedback is an extra, never a failure */ }

    // K2.3 — FRESHNESS & VERIFICATION. by_status already counts the
    // lifecycle; what was missing is AGE (how long has the oldest unverified
    // claim sat there?) and the verification RATE with its denominator.
    // Law 2: rate null at n=0, age null when nothing is unverified.
    let health = {
      verification_rate: null, verification_n: 0,
      unverified: null, oldest_unverified_days: null,
      stale: null, superseded: null, expired_soon: null,
    };
    try {
      const h = await pool.query(
        `SELECT count(*)::int AS unverified,
                count(*) FILTER (WHERE i.status = 'stale')::int AS stale,
                count(*) FILTER (WHERE i.status = 'superseded')::int AS superseded,
                count(*) FILTER (WHERE i.expires_at IS NOT NULL
                                  AND i.expires_at < NOW() + interval '7 days')::int AS expiring,
                EXTRACT(EPOCH FROM (NOW() - min(i.created_at) FILTER (
                  WHERE i.status IN ('proposed','observed')))) / 86400 AS oldest_days
           FROM hivv_mem_items i
          WHERE ${_visibleWhere()}`, p);
      const row = h.rows[0] || {};
      const verified = (byStatus.rows.find((r) => r.status === 'verified') || {}).n || 0;
      const accepted = (byStatus.rows.find((r) => r.status === 'accepted') || {}).n || 0;
      const total = byScope.rows.reduce((s, r) => s + r.n, 0);
      const judged = verified + accepted +
        ((byStatus.rows.find((r) => r.status === 'rejected') || {}).n || 0);
      health = {
        // of the items a human has JUDGED, how many landed accepted/verified
        verification_rate: judged > 0
          ? Math.round(((verified + accepted) / judged) * 1000) / 1000 : null,
        verification_n: judged,
        unverified: Number(row.unverified) || 0,
        oldest_unverified_days: row.oldest_days == null
          ? null : Math.round(Number(row.oldest_days) * 10) / 10,
        stale: Number(row.stale) || 0,
        superseded: Number(row.superseded) || 0,
        expired_soon: Number(row.expiring) || 0,
        total,
      };
    } catch (_e) { /* health is an extra, never a failure */ }

    const total = byScope.rows.reduce((s, r) => s + r.n, 0);
    return {
      ok: true, identified, total,
      by_scope: Object.fromEntries(byScope.rows.map((r) => [r.scope, r.n])),
      by_category: Object.fromEntries(byCategory.rows.map((r) => [r.category, r.n])),
      by_status: Object.fromEntries(byStatus.rows.map((r) => [r.status, r.n])),
      feedback,
      health,
      recent, // empty for anonymous - the public projection (law 2)
    };
  }
  _loadLocalOnce();
  const visible = mem.items.filter((i) => _canRead(i, opts));
  const count = (key) => visible.reduce((m, i) => { m[i[key]] = (m[i[key]] || 0) + 1; return m; }, {});
  const byStatus = count('status');
  // K1.9 local-first twin: same reader, same laws, over the file store —
  // feedback only counts on items YOU can see; rate is null at n=0.
  const visibleIds = new Set(visible.map((i) => i.item_id));
  const fbRows = (mem.feedback || []).filter((f) => visibleIds.has(f.item_id));
  const fbUseful = fbRows.filter((f) => f.useful).length;
  // K2.3 local twin: same health numbers, same null-at-no-data law.
  const judged = (byStatus.verified || 0) + (byStatus.accepted || 0) + (byStatus.rejected || 0);
  const unverifiedItems = visible.filter((i) => i.status === 'proposed' || i.status === 'observed');
  const oldestMs = unverifiedItems.length
    ? Date.now() - Math.min(...unverifiedItems.map((i) => Date.parse(i.created_at || Date.now())))
    : null;
  return {
    ok: true, identified, total: visible.length,
    by_scope: count('scope'), by_category: count('category'), by_status: byStatus,
    feedback: {
      useful: fbRows.length ? fbUseful : null,
      not_useful: fbRows.length ? fbRows.length - fbUseful : null,
      total: fbRows.length || null,
      rate: fbRows.length ? Math.round((fbUseful / fbRows.length) * 1000) / 1000 : null,
      n: fbRows.length,
    },
    health: {
      verification_rate: judged > 0
        ? Math.round((((byStatus.verified || 0) + (byStatus.accepted || 0)) / judged) * 1000) / 1000
        : null,
      verification_n: judged,
      unverified: unverifiedItems.length || null,
      oldest_unverified_days: oldestMs == null ? null : Math.round(oldestMs / 86400000 * 10) / 10,
      stale: byStatus.stale || null,
      superseded: byStatus.superseded || null,
      expired_soon: null,   // local store has no expiry sweep — no data, not 0
      total: visible.length,
    },
    recent: identified ? mem.events.slice(-20).reverse().map((e) => ({
      action: e.action, at: e.at, detail: JSON.stringify(e.detail).slice(0, 200),
    })) : [],
  };
}

async function exportAll(opts = {}) {
  const l = await list(Object.assign({}, opts, { limit: MAX.list }));
  if (l.error) return l;
  // portability (plan section 10): YOUR visible view, versioned envelope.
  // Grants are NOT exported - you export what you can see, not the doors.
  return {
    ok: true,
    format: 'hivv.memory.v1',
    exported_at: new Date().toISOString(),
    count: l.items.length,
    items: l.items,
  };
}

module.exports = {
  init, _reset, ensureSchema, sanitize, create, get, list, update, remove,
  search, context, verify, addEvidence, relate, share, unshare, feedback, events, stats, exportAll,
  // law-2 internals exported for the unit suite (the same predicate every read uses)
  _canRead, _canWrite, _identified, _visibleWhere, _appendEvent,
  CATEGORIES, STATUSES, SCOPES, RELATION_KINDS, EVIDENCE_KINDS, ALLOWED_FIELDS, MAX,
  _mem: () => mem,
  _loadLocal, _saveLocal,
};
