// api/lib/mind.js — HIVV-MIND: the card layer (HIVV_MIND_PLAN.md).
//
// Every home may ADVERTISE an abstraction of its private knowledge base;
// the underlying documents never leave the home. This file is the store,
// the sanitizer, and the visibility law. Scoring is NOT here — search and
// similar route through api/lib/match.js (one engine, one IDF space, one
// set of named components; a second scorer would drift).
//
// LAWS kept here:
//   1. A CARD IS AN ADVERTISEMENT, NEVER A DOCUMENT. sanitize() accepts
//      exactly ALLOWED_FIELDS and REFUSES everything else (400 refused_field)
//      BEFORE any store sees the body — a privacy boundary rejects loudly,
//      because a silently-dropped field teaches the caller nothing and the
//      day the drop logic breaks, the caller has already assumed it worked.
//      Server-computed fields (card_id, concepts, principal) are equally
//      unaccepted: you cannot forge another home's identity onto a card.
//   2. OPT-IN OR IT DOES NOT EXIST. Nothing is seeded (a seeded card would
//      be sample data pretending to be a mind — the agent-fleet law).
//      Retract is always free.
//   3. QUERIES ARE DIGESTS — search lives in match.js, which stores only
//      sha256 + the lossy hashed vector (its law 2).
//   4. LOCAL-FIRST: pool === null → a bounded memory ring. No DB, no
//      network, no model required to advertise or discover.
//   5. VISIBILITY ON EVERY READ PATH. 'public' → everyone; 'hive' → a
//      VERIFIED identity (scopes from keyScopesOf) or an operator. An
//      anonymous reader never learns a hive card EXISTS — 404, not 403.
//   6. FINGERPRINTS ARE QUERY-ONLY and both sides opt in (dedupe:true).
//      They are never listed, never enumerable — a membership oracle over
//      an explicitly opted-in set, documented as such (plan §4.3).

const crypto = require('crypto');
const ont = require('./match-ontology');
const matchLib = require('./match');

let pool = null;
let nodeSource = null;          // () => live nodes — injected by routes so
                                // mind and match build the SAME shared index

const KINDS = ['research', 'project', 'problem', 'solution', 'expertise', 'idea'];
const VISIBILITIES = ['public', 'hive'];
const LINK_KINDS = ['related', 'cites', 'solves', 'extends'];
const ALLOWED_FIELDS = new Set([
  'title', 'abstract', 'kind', 'tags', 'visibility', 'doc_count', 'url',
  'fingerprint', 'fingerprint_algo', 'dedupe',
]);
const MAX = {
  title: 200, abstract: 1000, tags: 10, tag_len: 40, url: 300,
  cards: 500, links: 2000, fps: 2000, dedupe_batch: 50, concepts: 16,
};
const FP_RE = /^[0-9a-f]{64}$/;
const URL_RE = /^https?:\/\/[^\s]{1,300}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// local-first ring (pool === null)
const mem = { cards: [], links: [], fps: new Map() };   // fps: fp → Set(card_id)

let schemaReady = false;

function init(pgPool) { pool = pgPool || null; schemaReady = false; }
function setNodeSource(fn) { nodeSource = typeof fn === 'function' ? fn : null; }

function _reset() {
  mem.cards.length = 0;
  mem.links.length = 0;
  mem.fps.clear();
  schemaReady = false;
}

function _invalidate() { try { matchLib.invalidateIndex(); } catch (_e) { /* no match yet */ } }

function _identified(opts = {}) {
  return Boolean(opts.admin || (Array.isArray(opts.scopes) && opts.scopes.length));
}

// The visibility law — used by EVERY read path (law 5).
function canSee(card, opts = {}) {
  if (!card) return false;
  if (card.visibility === 'public') return true;
  return _identified(opts);
}

// ── sanitizer (law 1) ──────────────────────────────────────────────────────
// Pure: never touches the store. Returns {card, fingerprint} or {error, ...}.
function sanitize(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { error: 'invalid_body' };
  }
  for (const k of Object.keys(body)) {
    if (!ALLOWED_FIELDS.has(k)) {
      return { error: 'refused_field', field: String(k).slice(0, 64) };
    }
  }
  const title = String(body.title == null ? '' : body.title).trim();
  if (!title || title.length > MAX.title) {
    return { error: 'invalid', field: 'title', hint: `1..${MAX.title} chars` };
  }
  const abstract = String(body.abstract == null ? '' : body.abstract).trim();
  if (!abstract || abstract.length > MAX.abstract) {
    return { error: 'invalid', field: 'abstract', hint: `1..${MAX.abstract} chars` };
  }
  const kind = String(body.kind || 'research').trim();
  if (!KINDS.includes(kind)) return { error: 'invalid', field: 'kind', allowed: KINDS };
  const visibility = String(body.visibility || 'hive').trim();
  if (!VISIBILITIES.includes(visibility)) {
    return { error: 'invalid', field: 'visibility', allowed: VISIBILITIES };
  }
  let tags = [];
  if (body.tags !== undefined && body.tags !== null) {
    if (!Array.isArray(body.tags)) return { error: 'invalid', field: 'tags' };
    if (body.tags.length > MAX.tags) {
      return { error: 'invalid', field: 'tags', hint: `<=${MAX.tags} tags` };
    }
    for (const t of body.tags) {
      const s = String(t == null ? '' : t).trim();
      if (!s) continue;
      if (s.length > MAX.tag_len) {
        return { error: 'invalid', field: 'tags', hint: `each tag <=${MAX.tag_len} chars` };
      }
      if (!tags.includes(s)) tags.push(s);
    }
  }
  let doc_count = null;
  if (body.doc_count !== undefined && body.doc_count !== null) {
    const n = Number(body.doc_count);
    if (!Number.isInteger(n) || n < 0 || n > 1000000) {
      return { error: 'invalid', field: 'doc_count', hint: 'integer 0..1000000' };
    }
    doc_count = n;
  }
  let url = null;
  if (body.url !== undefined && body.url !== null && body.url !== '') {
    url = String(body.url).trim();
    if (!URL_RE.test(url)) return { error: 'invalid', field: 'url', hint: 'http(s), <=300 chars' };
  }
  // fingerprints: an EXPLICIT per-document opt-in (law 6)
  let fingerprint = null;
  if (body.fingerprint !== undefined && body.fingerprint !== null && body.fingerprint !== '') {
    const fp = String(body.fingerprint).toLowerCase().trim();
    if (!FP_RE.test(fp)) return { error: 'invalid', field: 'fingerprint', hint: 'sha256 hex (64)' };
    if (body.dedupe !== true) {
      return {
        error: 'dedupe_opt_in_required', field: 'dedupe',
        hint: 'a fingerprint publishes only with dedupe:true — it is a membership oracle by design',
      };
    }
    // PSI upgrade (v2): plain digests are refused — a raw sha256 is a
    // membership oracle for EVERYONE; an OPRF output is opaque to everyone
    // except the key holder (lib/oprf.js documents the residual honestly)
    if (body.fingerprint_algo !== 'oprf-v1') {
      return {
        error: 'invalid', field: 'fingerprint_algo',
        hint: 'fingerprints must be OPRF outputs: blind → POST /api/mind/oprf → '
          + 'unblind (hivv mind dedupe/advertise --dedupe does this for you); '
          + 'a plain digest is a membership oracle and is refused',
      };
    }
    fingerprint = fp;
  } else if (body.dedupe === true) {
    return { error: 'invalid', field: 'dedupe', hint: 'dedupe:true needs a fingerprint' };
  }
  return { card: { title, abstract, kind, tags, visibility, doc_count, url }, fingerprint };
}

// server-computed: the ontology concepts of the ADVERTISEMENT (never of any
// document — there is no document here to resolve)
function conceptsOf(card) {
  const text = [card.title, card.abstract, ...card.tags].join(' ');
  const resolved = ont.resolve(text);
  return resolved.concepts.map((c) => c.id).slice(0, MAX.concepts);
}

// ── schema self-heal (Known Issue 6 — a failing migration only warns) ──────
async function ensureSchema() {
  if (!pool || schemaReady) return;
  await pool.query(`
    CREATE TABLE IF NOT EXISTS hivv_mind_cards (
      card_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      principal TEXT NOT NULL,
      node_id TEXT,
      kind TEXT NOT NULL DEFAULT 'research'
        CHECK (kind IN ('research','project','problem','solution','expertise','idea')),
      title TEXT NOT NULL CHECK (char_length(title) BETWEEN 1 AND 200),
      abstract TEXT NOT NULL CHECK (char_length(abstract) BETWEEN 1 AND 1000),
      tags TEXT[] NOT NULL DEFAULT '{}'
        CHECK (array_length(tags, 1) IS NULL OR array_length(tags, 1) <= 10),
      concepts TEXT[] NOT NULL DEFAULT '{}',
      visibility TEXT NOT NULL DEFAULT 'hive'
        CHECK (visibility IN ('public','hive')),
      doc_count INT CHECK (doc_count IS NULL OR (doc_count >= 0 AND doc_count <= 1000000)),
      url TEXT CHECK (url IS NULL OR url ~ '^https?://'),
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )`);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS hivv_mind_links (
      src UUID NOT NULL REFERENCES hivv_mind_cards(card_id) ON DELETE CASCADE,
      dst TEXT NOT NULL,
      kind TEXT NOT NULL DEFAULT 'related'
        CHECK (kind IN ('related','cites','solves','extends')),
      principal TEXT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      CHECK (dst ~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
             OR dst ~ '^https?://'),
      PRIMARY KEY (src, dst, kind)
    )`);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS hivv_mind_fingerprints (
      fp TEXT NOT NULL,
      card_id UUID NOT NULL REFERENCES hivv_mind_cards(card_id) ON DELETE CASCADE,
      principal TEXT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      PRIMARY KEY (fp, card_id)
    )`);
  await pool.query('CREATE INDEX IF NOT EXISTS idx_hivv_mind_cards_kind ON hivv_mind_cards (kind, created_at DESC)');
  await pool.query('CREATE INDEX IF NOT EXISTS idx_hivv_mind_cards_visibility ON hivv_mind_cards (visibility, created_at DESC)');
  await pool.query('CREATE INDEX IF NOT EXISTS idx_hivv_mind_cards_principal ON hivv_mind_cards (principal, created_at DESC)');
  await pool.query('CREATE INDEX IF NOT EXISTS idx_hivv_mind_cards_concepts ON hivv_mind_cards USING GIN (concepts)');
  await pool.query('CREATE INDEX IF NOT EXISTS idx_hivv_mind_links_dst ON hivv_mind_links (dst)');
  await pool.query('CREATE INDEX IF NOT EXISTS idx_hivv_mind_fingerprints_fp ON hivv_mind_fingerprints (fp)');
  // capability rows too — deploy only WARNS on a failed migration, so the
  // self-heal must carry the FULL statement set (the 034 lesson)
  await pool.query(`
    INSERT INTO hivv_capabilities (key, label, tier, description, default_verdict, requires_consent)
    VALUES ('knowledge.advertise', 'HIVV-MIND — advertise knowledge', 'side-effect',
            'Publish or retract a knowledge card or fingerprint — an abstraction of private knowledge leaves the home',
            'ask', true),
           ('knowledge.discover', 'HIVV-MIND — discover knowledge', 'read',
            'Search, list and relate knowledge cards that were PUBLISHED — reads only what already left the home',
            'allow', false)
    ON CONFLICT (key) DO NOTHING`);
  schemaReady = true;
}

// ── publish ────────────────────────────────────────────────────────────────
async function publish(body, { principal, node_id = null } = {}) {
  const s = sanitize(body);
  if (s.error) return s;
  const concepts = conceptsOf(s.card);

  if (pool) {
    await ensureSchema();
    const r = await pool.query(
      `INSERT INTO hivv_mind_cards
         (principal, node_id, kind, title, abstract, tags, concepts, visibility, doc_count, url)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
       RETURNING card_id, kind, title, abstract, tags, concepts, visibility, doc_count, url, created_at`,
      [principal, node_id, s.card.kind, s.card.title, s.card.abstract, s.card.tags,
       concepts, s.card.visibility, s.card.doc_count, s.card.url]);
    const card = { card_id: r.rows[0].card_id, principal, node_id, ...r.rows[0] };
    if (s.fingerprint) {
      await pool.query(
        'INSERT INTO hivv_mind_fingerprints (fp, card_id, principal) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING',
        [s.fingerprint, card.card_id, principal]);
    }
    _invalidate();
    return { ok: true, card, fingerprint_opt_in: Boolean(s.fingerprint) };
  }

  // local-first ring
  const card = {
    card_id: crypto.randomUUID(), principal, node_id,
    ...s.card, concepts,
    created_at: new Date().toISOString(),
  };
  mem.cards.unshift(card);
  if (mem.cards.length > MAX.cards) mem.cards.pop();
  if (s.fingerprint) {
    if (!mem.fps.has(s.fingerprint)) mem.fps.set(s.fingerprint, new Set());
    mem.fps.get(s.fingerprint).add(card.card_id);
    if (mem.fps.size > MAX.fps) {
      const first = mem.fps.keys().next().value;
      mem.fps.delete(first);
    }
  }
  _invalidate();
  return { ok: true, card, fingerprint_opt_in: Boolean(s.fingerprint) };
}

// ── retract (always free) ──────────────────────────────────────────────────
async function retract(cardId, principal, { admin = false } = {}) {
  if (!UUID_RE.test(String(cardId || ''))) return { error: 'not_found' };
  if (pool) {
    await ensureSchema();
    // incoming links first (outgoing cascade via the FK), then the card —
    // the principal check rides the DELETE itself, never a read-then-write
    await pool.query('DELETE FROM hivv_mind_links WHERE dst = $1', [cardId]);
    const r = await pool.query(
      'DELETE FROM hivv_mind_cards WHERE card_id = $1 AND ($3::boolean OR principal = $2) RETURNING card_id',
      [cardId, principal, Boolean(admin)]);
    if (!r.rowCount) return { error: 'not_found' };
    _invalidate();
    return { ok: true, card_id: cardId };
  }
  const i = mem.cards.findIndex((c) => c.card_id === cardId);
  if (i < 0) return { error: 'not_found' };
  if (!admin && mem.cards[i].principal !== principal) return { error: 'not_found' };
  mem.cards.splice(i, 1);
  for (let j = mem.links.length - 1; j >= 0; j--) {
    if (mem.links[j].src === cardId || mem.links[j].dst === cardId) mem.links.splice(j, 1);
  }
  for (const set of mem.fps.values()) set.delete(cardId);
  _invalidate();
  return { ok: true, card_id: cardId };
}

// ── reads (law 5: visibility on EVERY path) ────────────────────────────────
async function get(cardId, opts = {}) {
  if (!UUID_RE.test(String(cardId || ''))) return { error: 'not_found' };
  let card = null;
  if (pool) {
    await ensureSchema();
    const r = await pool.query('SELECT * FROM hivv_mind_cards WHERE card_id = $1', [cardId]);
    card = r.rows[0] || null;
  } else {
    card = mem.cards.find((c) => c.card_id === cardId) || null;
  }
  // a hive card is404 to an anonymous reader — never 403 (existence is
  // itself the thing visibility protects)
  if (!canSee(card, opts)) return { error: 'not_found' };
  return { card };
}

async function list({ kind = null, limit = 25, scopes = [], admin = false } = {}) {
  const identified = _identified({ scopes, admin });
  const lim = Math.max(1, Math.min(Number(limit) || 25, 100));
  if (pool) {
    await ensureSchema();
    const r = await pool.query(
      `SELECT * FROM hivv_mind_cards
        WHERE ($1::boolean OR visibility = 'public')
          AND ($2::text IS NULL OR kind = $2)
        ORDER BY created_at DESC LIMIT $3`,
      [identified, kind && KINDS.includes(kind) ? kind : null, lim]);
    return { cards: r.rows, identified };
  }
  const cards = mem.cards
    .filter((c) => (identified || c.visibility === 'public')
      && (!kind || c.kind === kind))
    .slice(0, lim);
  return { cards, identified };
}

// search — MATCH owns the scoring; mind owns the visibility filter (the
// match engine skips hive cards unless the caller is identified)
async function search(query, { topK = 10, principal = null, scopes = [], admin = false, log = true, cardKinds = null } = {}) {
  const out = await matchLib.match({
    query,
    topK,
    kinds: ['card'],
    cardKinds: Array.isArray(cardKinds) && cardKinds.length ? cardKinds : null,
    nodes: nodeSource ? nodeSource() : [],
    principal,
    log,
    identified: _identified({ scopes, admin }),
  });
  // K2.1 AUTO-SETTLE: a search that returned NOTHING produced no usable
  // output — settle it now. provenance may only touch pending rows, so a
  // later human feedback still outranks this inference. A search WITH
  // results stays pending until feedback arrives. No weight is bumped on a
  // zero-result settle: there is no doc to blame (settle skips a null key).
  if (out.match_id && Array.isArray(out.results) && !out.results.length) {
    matchLib.settle(out.match_id, false, 'provenance').catch(() => {});
  }
  return out;
}

// similar — the SAME engine, the SAME index idf, so "search" and "similar"
// can never disagree about what is related (plan §6)
async function similar(cardId, { topK = 10, scopes = [], admin = false } = {}) {
  const got = await get(cardId, { scopes, admin });
  if (got.error) return got;
  const card = got.card;
  const index = await matchLib.ensureIndex(nodeSource ? nodeSource() : []);
  const identified = _identified({ scopes, admin });
  const docs = index.docs.filter((d) => d.kind === 'card'
    && d.id !== cardId && (d.visibility === 'public' || identified));
  const qtext = [card.title, card.abstract, ...(card.tags || [])].join(' ');
  const { concepts } = ont.resolve(qtext);
  const bucket = ont.bucketOf(concepts);
  const { rows, engine } = await matchLib.scoreDocs(qtext, docs, bucket, { missNeuralDocs: false });
  const top = rows.slice(0, Math.max(1, Math.min(Number(topK) || 10, 50)));
  return { card_id: cardId, engine, results: top };
}

// ── links (declared relations) ─────────────────────────────────────────────
async function addLink({ src, dst, kind = 'related' } = {}, principal, { admin = false } = {}) {
  if (!UUID_RE.test(String(src || ''))) return { error: 'invalid', field: 'src' };
  if (!LINK_KINDS.includes(kind)) return { error: 'invalid', field: 'kind', allowed: LINK_KINDS };
  const dstStr = String(dst || '');
  const dstIsCard = UUID_RE.test(dstStr);
  const dstIsUrl = URL_RE.test(dstStr);
  if (!dstIsCard && !dstIsUrl) {
    return { error: 'invalid', field: 'dst', hint: 'a card id or an http(s) url' };
  }
  if (dstIsCard && dstStr.toLowerCase() === String(src).toLowerCase()) {
    return { error: 'invalid', field: 'dst', hint: 'a card cannot link to itself' };
  }
  // you declare relations about YOUR OWN advertisement (or any, as operator).
  // A non-owner may be told "not yours" only when the card is PUBLIC —
  // answering not_owner for a HIVE card would admit its existence to a
  // stranger (law 5: existence itself is what visibility protects).
  const owner = await get(src, { scopes: [principal].filter(Boolean), admin: true });
  if (owner.error) return { error: 'not_found', field: 'src' };
  if (!admin && owner.card.principal !== principal) {
    return owner.card.visibility === 'public'
      ? { error: 'not_owner', field: 'src' }
      : { error: 'not_found', field: 'src' };
  }
  if (dstIsCard) {
    // the target must exist AND be visible to the caller — linking a hive
    // card would leak its existence through your own public card
    const target = await get(dstStr, { scopes: [principal].filter(Boolean), admin });
    if (target.error) return { error: 'not_found', field: 'dst' };
  }
  if (pool) {
    await ensureSchema();
    await pool.query(
      `INSERT INTO hivv_mind_links (src, dst, kind, principal) VALUES ($1,$2,$3,$4)
       ON CONFLICT (src, dst, kind) DO NOTHING`,
      [src, dstStr, kind, principal]);
  } else {
    const dup = mem.links.some((l) => l.src === src && l.dst === dstStr && l.kind === kind);
    if (!dup) {
      mem.links.push({ src, dst: dstStr, kind, principal, created_at: new Date().toISOString() });
      if (mem.links.length > MAX.links) mem.links.shift();
    }
  }
  return { ok: true, src, dst: dstStr, kind };
}

async function linksOf(cardId, opts = {}) {
  const got = await get(cardId, opts);
  if (got.error) return got;
  let rows = [];
  if (pool) {
    await ensureSchema();
    const r = await pool.query(
      'SELECT src, dst, kind, principal, created_at FROM hivv_mind_links WHERE src = $1 OR dst = $1',
      [cardId]);
    rows = r.rows;
  } else {
    rows = mem.links.filter((l) => l.src === cardId || l.dst === cardId);
  }
  const outgoing = rows.filter((l) => l.src === cardId);
  const incoming = rows.filter((l) => l.dst === cardId);
  return { card_id: cardId, outgoing, incoming };
}

// ── fingerprints: duplicate detection without disclosure (law 6) ───────────
async function dedupe(fps, { scopes = [], admin = false } = {}) {
  const wanted = [...new Set((Array.isArray(fps) ? fps : [])
    .map((f) => String(f || '').toLowerCase().trim())
    .filter((f) => FP_RE.test(f)))].slice(0, MAX.dedupe_batch);
  if (!wanted.length) return { error: 'invalid', field: 'sha256s', hint: 'sha256 hex (64), <=50 per call' };
  const identified = _identified({ scopes, admin });

  let rows = [];
  if (pool) {
    await ensureSchema();
    const r = await pool.query(
      `SELECT f.fp, f.card_id, f.principal, c.node_id, c.title, c.visibility
         FROM hivv_mind_fingerprints f
         JOIN hivv_mind_cards c ON c.card_id = f.card_id
        WHERE f.fp = ANY($1)`,
      [wanted]);
    rows = r.rows;
  } else {
    for (const fp of wanted) {
      for (const cardId of (mem.fps.get(fp) || [])) {
        const c = mem.cards.find((x) => x.card_id === cardId);
        if (c) rows.push({ fp, card_id: cardId, principal: c.principal, node_id: c.node_id, title: c.title, visibility: c.visibility });
      }
    }
  }

  const matches = wanted.map((fp) => {
    const mine = rows.filter((r) => r.fp === fp);
    const out = { fp, count: mine.length };
    // holders are a list of WHOM — identity-gated. An anonymous querier gets
    // the count (the answer to "does anyone else hold this?") and no roster.
    if (identified && mine.length) {
      out.holders = mine.map((r) => ({
        home: r.node_id || null,
        principal: r.principal,
        card_id: r.card_id,
        title: r.visibility === 'public' || identified ? r.title : null,
      }));
    }
    return out;
  });
  return { matches, identified };
}

// ── topics: what the hive is advertising about (P3 adds the temporal rise) ─
async function topics({ days = 30, limit = 20, scopes = [], admin = false } = {}) {
  const identified = _identified({ scopes, admin });
  const lim = Math.max(1, Math.min(Number(limit) || 20, 100));
  const d = Math.max(1, Math.min(Number(days) || 30, 365));
  if (pool) {
    await ensureSchema();
    const r = await pool.query(
      `SELECT unnest(concepts) AS concept,
              COUNT(*)::int AS cards,
              COUNT(DISTINCT principal)::int AS homes
         FROM hivv_mind_cards
        WHERE ($1::boolean OR visibility = 'public')
          AND created_at > NOW() - ($2 || ' days')::interval
        GROUP BY concept
        ORDER BY cards DESC, concept
        LIMIT $3`,
      [identified, String(d), lim]);
    return { topics: r.rows, days: d, identified };
  }
  const cutoff = Date.now() - d * 86400000;
  const agg = new Map();
  for (const c of mem.cards) {
    if (!identified && c.visibility !== 'public') continue;
    if (Date.parse(c.created_at) < cutoff) continue;
    for (const concept of (c.concepts || [])) {
      const a = agg.get(concept) || { concept, cards: 0, homes: new Set() };
      a.cards += 1;
      a.homes.add(c.principal);
      agg.set(concept, a);
    }
  }
  const rows = [...agg.values()]
    .map((a) => ({ concept: a.concept, cards: a.cards, homes: a.homes.size }))
    .sort((x, y) => y.cards - x.cards || x.concept.localeCompare(y.concept))
    .slice(0, lim);
  return { topics: rows, days: d, identified };
}

// ── P2: previously solved problems ─────────────────────────────────────────
// Given a PROBLEM card: the solutions the hive has DECLARED (incoming
// 'solves' links) plus the nearest solution-kind cards when nobody linked
// yet. The problem must be visible to the caller and EVERY returned solution
// must be visible too (law 5, all the way down).
async function solutionsFor(cardId, { topK = 5, scopes = [], admin = false } = {}) {
  const got = await get(cardId, { scopes, admin });
  if (got.error) return got;
  const links = await linksOf(cardId, { scopes, admin });
  const linked = [];
  for (const l of (links.incoming || [])) {
    if (l.kind !== 'solves') continue;
    const s = await get(l.src, { scopes, admin });
    if (!s.error) linked.push(s.card);   // an invisible solution stays invisible
  }
  // nearest solution cards by the same engine — declared links first, then
  // similarity, so an unlinked but on-point answer still shows up
  const index = await matchLib.ensureIndex(nodeSource ? nodeSource() : []);
  const identified = _identified({ scopes, admin });
  const docs = index.docs.filter((d) => d.kind === 'card'
    && d.card_kind === 'solution' && d.id !== cardId
    && (d.visibility === 'public' || identified));
  const qtext = [got.card.title, got.card.abstract, ...(got.card.tags || [])].join(' ');
  const { concepts } = ont.resolve(qtext);
  const { rows, engine } = await matchLib.scoreDocs(
    qtext, docs, ont.bucketOf(concepts), { missNeuralDocs: false });
  const linkedSet = new Set(linked.map((c) => c.card_id));
  const similar = rows.filter((r) => !linkedSet.has(r.id))
    .slice(0, Math.max(1, Math.min(Number(topK) || 5, 20)));
  return { problem: got.card, linked, similar, engine };
}

// ── P2: related technical expertise ────────────────────────────────────────
// WHO has advertised knowledge about a concept (or, with no concept, every
// holder of advertised knowledge). Grouped per home; visibility filtered per
// caller — an anonymous reader only ever sees public homes.
async function expertise({ concept = null, limit = 20, scopes = [], admin = false } = {}) {
  const identified = _identified({ scopes, admin });
  const lim = Math.max(1, Math.min(Number(limit) || 20, 100));
  const want = concept ? String(concept).trim().slice(0, 64) : null;

  if (pool) {
    await ensureSchema();
    const r = await pool.query(
      "SELECT principal, node_id, "
      + "COUNT(*)::int AS cards, "
      // array_agg has NO LIMIT clause in Postgres — a LIMIT inside
      // array_agg(... ORDER BY ...) is a syntax error that only the PG path
      // can hit (found live by the post-deploy smoke: /api/mind/expertise
      // 500'd while every memory-mode unit test passed). Cap in JS.
      + "array_agg(title ORDER BY created_at DESC) AS sample, "
      + "array_agg(DISTINCT kind) AS kinds "
      + "FROM hivv_mind_cards "
      + "WHERE ($1::boolean OR visibility = 'public') "
      + "AND ($2::text IS NULL OR concepts @> ARRAY[$2::text]) "
      + "GROUP BY principal, node_id "
      + "ORDER BY cards DESC, principal "
      + "LIMIT $3",
      [identified, want, lim]);
    const rows = r.rows.map((row) => ({
      ...row,
      sample: (row.sample || []).slice(0, 3),
    }));
    return { expertise: rows, concept: want, identified };
  }

  const agg = new Map();
  for (const c of mem.cards) {
    if (!identified && c.visibility !== 'public') continue;
    if (want && !(c.concepts || []).includes(want)) continue;
    const key = c.principal + '|' + (c.node_id || '');
    const a = agg.get(key) || {
      principal: c.principal, node_id: c.node_id || null,
      cards: 0, sample: [], kinds: [],
    };
    a.cards += 1;
    if (a.sample.length < 3) a.sample.push(c.title);
    if (!a.kinds.includes(c.kind)) a.kinds.push(c.kind);
    agg.set(key, a);
  }
  const rows = [...agg.values()]
    .sort((x, y) => y.cards - x.cards || String(x.principal).localeCompare(String(y.principal)))
    .slice(0, lim);
  return { expertise: rows, concept: want, identified };
}

// ── P3: emerging ideas ─────────────────────────────────────────────────────
// TWO honest signals, deterministic first (plan §8):
//   rise    — a concept is emerging when it appears across >=2 DIFFERENT
//             homes in the current window AND rose against the prior window
//             (one home's diary is not a trend). No cards at all →
//             observed:false and concepts:null — null means no data, never 0.
//   novelty — a LINEAR autoencoder (top-2 PCA by power iteration, the
//             guard.js honest-PCA pattern) over concept multi-hots;
//             reconstruction error = "nothing like this was advertised
//             before". Below the data floor → insufficient_data, never a
//             fabricated score (the router reliability law, restated).
async function emerging({ days = 7, limit = 20, scopes = [], admin = false } = {}) {
  const identified = _identified({ scopes, admin });
  const win = Math.max(1, Math.min(Number(days) || 7, 60));
  const lim = Math.max(1, Math.min(Number(limit) || 20, 100));
  const spanMs = (win * 2) * 86400000;   // current window + prior window
  const now = Date.now();

  // ONE visibility-filtered read serves both signals (law 5, before math)
  let cards = [];
  if (pool) {
    await ensureSchema();
    const r = await pool.query(
      "SELECT card_id, principal, node_id, title, concepts, visibility, created_at "
      + "FROM hivv_mind_cards "
      + "WHERE created_at > NOW() - ($1 || ' days')::interval "
      + "AND ($2::boolean OR visibility = 'public') "
      + "LIMIT 2000",
      [String(win * 2), identified]);
    cards = r.rows;
  } else {
    cards = mem.cards.filter((c) => (identified || c.visibility === 'public')
      && (now - Date.parse(c.created_at)) < spanMs);
  }
  if (!cards.length) {
    return {
      rise: { observed: false, window_days: win, concepts: null, emerging: null },
      novelty: { state: 'insufficient_data', cards: null, n: 0, dims: 0 },
      identified,
    };
  }

  // ── rise: current window vs the prior window ───────────────────────────
  const curStart = now - win * 86400000;
  const cur = new Map();
  const prev = new Map();
  for (const c of cards) {
    const t = Date.parse(c.created_at);
    if (!Number.isFinite(t)) continue;
    const bucket = t >= curStart ? cur : prev;
    const principal = c.principal || 'anon';
    for (const concept of (c.concepts || [])) {
      const a = bucket.get(concept) || { n: 0, homes: new Set() };
      a.n += 1;
      a.homes.add(principal);
      bucket.set(concept, a);
    }
  }
  const rows = [...cur.entries()].map(([concept, a]) => {
    const p = prev.get(concept);
    const rising = a.n > (p ? p.n : 0);
    return {
      concept,
      cards: a.n,
      homes: a.homes.size,
      cards_prev: p ? p.n : 0,
      homes_prev: p ? p.homes.size : 0,
      rising,
      emerging: rising && a.homes.size >= 2,
    };
  }).sort((x, y) => y.cards - x.cards || x.concept.localeCompare(y.concept));
  const rise = {
    observed: true,
    window_days: win,
    concepts: rows.slice(0, lim),
    emerging: rows.filter((r) => r.emerging),
  };

  // ── novelty: linear AE over concept multi-hots ─────────────────────────
  const MIN_CARDS = 10;
  const MIN_DIMS = 3;
  const K = 2;                 // the honest small number (guard.js law)
  const ITERS = 60;
  const vocab = [...new Set(cards.flatMap((c) => c.concepts || []))].sort();
  let novelty;
  if (cards.length < MIN_CARDS || vocab.length < MIN_DIMS) {
    novelty = {
      state: 'insufficient_data', cards: null,
      n: cards.length, dims: vocab.length, need: { cards: MIN_CARDS, dims: MIN_DIMS },
    };
  } else {
    const idx = new Map(vocab.map((v, i) => [v, i]));
    const X = cards.map((c) => {
      const v = new Array(vocab.length).fill(0);
      for (const concept of (c.concepts || [])) {
        const i = idx.get(concept);
        if (i !== undefined) v[i] = 1;
      }
      return v;
    });
    const mean = new Array(vocab.length).fill(0);
    for (const row of X) for (let j = 0; j < row.length; j++) mean[j] += row[j];
    for (let j = 0; j < mean.length; j++) mean[j] /= X.length;
    const M = X.map((row) => row.map((x, j) => x - mean[j]));

    const dotArr = (a, b) => { let s = 0; for (let j = 0; j < a.length; j++) s += a[j] * b[j]; return s; };
    const comps = [];
    let work = M.map((r) => r.slice());
    for (let k = 0; k < K; k++) {
      // deterministic ASYMMETRIC init (all-ones is the degenerate direction)
      let v = vocab.map((_, j) => (j + 1));
      let vn = Math.sqrt(v.reduce((s, x) => s + x * x, 0));
      v = v.map((x) => x / vn);
      for (let it = 0; it < ITERS; it++) {
        const u = work.map((row) => dotArr(row, v));
        const nv = new Array(vocab.length).fill(0);
        for (let i = 0; i < work.length; i++) {
          const ui = u[i];
          if (!ui) continue;
          for (let j = 0; j < nv.length; j++) nv[j] += work[i][j] * ui;
        }
        const n2 = Math.sqrt(nv.reduce((s, x) => s + x * x, 0));
        if (n2 < 1e-12) break;
        let delta = 0;
        for (let j = 0; j < nv.length; j++) {
          nv[j] /= n2;
          delta = Math.max(delta, Math.abs(nv[j] - v[j]));
        }
        v = nv;
        if (delta < 1e-9) break;
      }
      comps.push(v.slice());
      for (let i = 0; i < work.length; i++) {   // deflate for the next component
        const proj = dotArr(work[i], v);
        if (!proj) continue;
        for (let j = 0; j < work[i].length; j++) work[i][j] -= proj * v[j];
      }
    }
    const scored = X.map((row, i) => {
      const x = M[i];
      let tot2 = 0;
      for (let j = 0; j < x.length; j++) tot2 += x[j] * x[j];
      if (tot2 < 1e-12) {
        return {   // a conceptless card cannot be assessed — null, never 0
          card_id: cards[i].card_id, title: cards[i].title,
          novelty: null, concepts: [],
        };
      }
      const recon = new Array(vocab.length).fill(0);
      for (const v of comps) {
        const p = dotArr(x, v);
        for (let j = 0; j < recon.length; j++) recon[j] += p * v[j];
      }
      let err2 = 0;
      for (let j = 0; j < x.length; j++) { const d = x[j] - recon[j]; err2 += d * d; }
      const ratio = Math.min(1, Math.sqrt(err2 / tot2));
      return {
        card_id: cards[i].card_id, title: cards[i].title,
        novelty: Math.round(ratio * 1000) / 1000,
        concepts: (cards[i].concepts || []).slice(0, 6),
      };
    }).sort((a, b) => (b.novelty ?? -1) - (a.novelty ?? -1)
      || String(a.card_id).localeCompare(String(b.card_id)));
    novelty = {
      state: 'ok', n: cards.length, dims: vocab.length, k: K,
      cards: scored.slice(0, lim),
    };
  }

  return { rise, novelty, identified };
}

// ── the index source (match.js buildIndex source #4) ───────────────────────
// Returns ALL cards — visibility filtering happens at scoring time (match()
// skips hive docs unless the caller is identified), because the index cache
// is shared and must stay viewer-independent.
async function listForIndex() {
  if (pool) {
    try {
      await ensureSchema();
      // bounded: the 60s index rebuild must never scan an unbounded table —
      // the freshest 2,000 advertisements are the discoverable set
      const r = await pool.query(
        'SELECT card_id, kind, title, abstract, tags, concepts, visibility, node_id '
        + 'FROM hivv_mind_cards ORDER BY created_at DESC LIMIT 2000');
      return r.rows.map((row) => ({
        id: row.card_id,
        label: row.title,
        text: [row.title, row.abstract, ...(row.tags || []), row.kind].join(' '),
        visibility: row.visibility,
        card_kind: row.kind,
        node_id: row.node_id || null,
      }));
    } catch (_e) {
      return [];   // no DB / no table — the index simply has no cards
    }
  }
  return mem.cards.map((c) => ({
    id: c.card_id,
    label: c.title,
    text: [c.title, c.abstract, ...(c.tags || []), c.kind].join(' '),
    visibility: c.visibility,
    card_kind: c.kind,
    node_id: c.node_id || null,
  }));
}

module.exports = {
  // constants (exported for the tests)
  KINDS, VISIBILITIES, LINK_KINDS, ALLOWED_FIELDS, MAX, FP_RE, URL_RE, UUID_RE,
  // lifecycle
  init, setNodeSource, ensureSchema, _reset,
  // law 1 — pure sanitizer, tested directly
  sanitize, conceptsOf, canSee,
  // writes
  publish, retract, addLink,
  // reads (law 5)
  get, list, search, similar, linksOf, dedupe, topics,
  // P2
  solutionsFor, expertise,
  // P3
  emerging,
  // match integration
  listForIndex,
  // local-first state, for tests
  _mem: () => mem,
};
