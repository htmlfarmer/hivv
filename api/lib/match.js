// api/lib/match.js — THE HIVV-MATCH ENGINE (HIVV_MATCH_PLAN.md §3).
//
// Answers one question: given free text, which capabilities / tools / bees in
// this hive fit it — and WHY, in named numbers.
//
// FOUR LAWS (the plan's, restated where they are enforced):
//   1. LOCAL-FIRST. pool === null is valid: the index, the log and the
//      learner all run from memory. Nothing here throws for want of Postgres.
//   2. NO RAW TEXT IS STORED. A match keeps sha256(query), its length, a
//      384-dim hashed vector (a lossy projection) and concept ids. The query
//      string itself never reaches the store — same law as provenance.
//   3. LEARNING NUDGES. The learned multiplier is clamped to
//      [MULT_MIN, MULT_MAX]; clear semantic evidence always wins.
//   4. EXPLAINABLE. Every score decomposes into {semantic, lexical, ontology}
//      × multiplier. No component is ever silently 0 — unknown learns = 0.5.
//
// SCORE (constants in one table, printed in every response):
//   base     = 0.50·semantic + 0.28·lexical + 0.22·ontology
//   post     = (success + 1) / (success + fail + 2)        Beta(1,1) prior
//   mult     = clamp(1 + 0.25·(2·post − 1), 0.80, 1.25)   no-data post=0.5 → 1.0
//   score    = clamp01(base × mult)
//
// The deterministic layer always answers. An embedding endpoint, when one is
// reachable (api/lib/embed.js), replaces ONLY the semantic component with a
// neural cosine — the receipt then says engine:"hybrid" and keeps the
// deterministic value as semantic_fallback. A matcher that blocks on an
// embedder hiccup is worse than no matcher.

'use strict';

const crypto = require('crypto');
const ont = require('./match-ontology');

// ── tuning (the one table) ─────────────────────────────────────────────────
const DIM = 384;                  // hashed vector width (384 = all-MiniLM's — on purpose)
const WEIGHTS = { semantic: 0.50, lexical: 0.28, ontology: 0.22 }; // sum = 1
const MULTIPLIER_SPAN = 0.25;     // ±25% at posterior extremes
const MULT_MIN = 0.80;
const MULT_MAX = 1.25;
const WEIGHT_CAP = 100;           // observations kept per weight key (older fades)
const INDEX_TTL_MS = 60_000;
const LOG_RING_MAX = 500;         // in-memory log cap (local-first)

// signed hashing: index from one hash, ±1 from an independent seed
const SEED_INDEX = 0x811c9dc5;
const SEED_SIGN = 0x9e3779b9;

// ── module state ───────────────────────────────────────────────────────────
let pool = null;               // Postgres pool or null (local-first)
let embedder = null;           // lazy: require('./embed') — optional neural layer
let indexCache = { at: 0, docs: [], idf: new Map(), n: 0, engine: 'deterministic' };
let schemaAttempted = false;
const memLog = [];             // newest-first ring, pool === null
const memWeights = new Map();  // key → {success, fail}
const neuralCache = new Map(); // textHash → vector (survives index rebuilds)

function init(pgPool) { pool = pgPool || null; }

// tests / index freshness
function _reset() {
  indexCache = { at: 0, docs: [], idf: new Map(), n: 0, engine: 'deterministic' };
  memLog.length = 0;
  memWeights.clear();
  neuralCache.clear();
  schemaAttempted = false;
}

// ── hashing & vectors ──────────────────────────────────────────────────────
function fnv1a(str, seed) {
  let h = seed >>> 0;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

// tokens → L2-normalized sparse-ish dense vector. Concept pseudo-tokens
// ("::geospatial") are what makes "satellite imagery" ≈ "remote sensing"
// without a model: the ontology collapses both onto the same id before hashing.
function vectorize(tokens, idfOf, n) {
  const tf = new Map();
  for (const t of tokens) tf.set(t, (tf.get(t) || 0) + 1);
  const acc = new Array(DIM).fill(0);
  for (const [t, c] of tf) {
    const w = (1 + Math.log(c)) * idfOf(t, n);
    const idx = fnv1a(t, SEED_INDEX) % DIM;
    const sign = (fnv1a(t, SEED_SIGN) & 1) ? -1 : 1;
    acc[idx] += sign * w;
  }
  let sum = 0;
  for (const v of acc) sum += v * v;
  const norm = Math.sqrt(sum);
  if (!norm) return acc;
  for (let i = 0; i < DIM; i++) acc[i] /= norm;
  return acc;
}

function dot(a, b) {
  let s = 0;
  const len = Math.min(a.length, b.length);
  for (let i = 0; i < len; i++) s += a[i] * b[i];
  return s;
}

function clamp01(v) { return v < 0 ? 0 : v > 1 ? 1 : v; }

// BM25-style idf; unseen tokens get the max (they are rare by definition)
function makeIdf(docs) {
  const df = new Map();
  for (const d of docs) {
    for (const t of new Set(d.tokens)) df.set(t, (df.get(t) || 0) + 1);
  }
  const n = docs.length;
  const idfOf = (t) => {
    const d = df.get(t) || 0;
    return Math.log(1 + (n - d + 0.5) / (d + 0.5));
  };
  return { idfOf, df, n };
}

// ── document tokens: content words + concept pseudo-tokens ────────────────
function docTokens(text, conceptIds) {
  const toks = ont.contentTokens(text).map(ont.stem);
  for (const id of conceptIds) {
    toks.push('::' + id, '::' + id); // concepts weigh double: they ARE the semantics
  }
  return toks;
}

// ── the index ──────────────────────────────────────────────────────────────
// Sources: live bees (caller-supplied) + the capability registry + the
// toolkit catalog. Rebuilt on TTL; the caller passes nodes each time so a
// fresh roster is picked up at the next rebuild.
async function buildIndex(nodes = []) {
  const caps = require('./capabilities');
  const toolkit = require('./toolkit');
  const docs = [];

  // 1. bees
  for (const node of nodes) {
    if (!node) continue;
    const nodeId = node.node_id || node.id || node.name || '';
    if (!nodeId) continue;
    const capKeys = caps.deriveNodeCaps(node);
    const modelNames = (node.local_models || [])
      .map((m) => (typeof m === 'string' ? m : (m.model || m.name || '')))
      .filter(Boolean);
    const text = [
      node.name || '', nodeId,
      ...(node.tools || []),
      ...modelNames,
      ...capKeys,
      node.cpu_model || '',
      node.volunteer ? 'volunteer donated compute' : '',
    ].filter(Boolean).join(' ');
    const resolved = ont.resolve(text);
    const cmap = new Map(resolved.concepts.map((c) => [c.id, c.weight]));
    // explicit capability mapping — a DECLARED registry capability outweighs
    // an incidental alias mention (1.5 floor, capped at 1 by propagate)
    for (const k of capKeys) {
      const cid = ont.conceptOf(k);
      if (cid && (cmap.get(cid) || 0) < 1.5) cmap.set(cid, 1.5);
    }
    docs.push(_mkDoc('node', nodeId, node.name || nodeId, text, cmap,
      { node_id: nodeId, name: node.name || nodeId, capabilities: capKeys }));
  }

  // 2. capability registry
  try {
    for (const c of caps.registryValues()) {
      if (!c || !c.key) continue;
      const text = [c.key, c.label || '', c.description || ''].filter(Boolean).join(' ');
      const resolved = ont.resolve(text);
      const cmap = new Map(resolved.concepts.map((x) => [x.id, x.weight]));
      const cid = ont.conceptOf(c.key);
      if (cid && (cmap.get(cid) || 0) < 1.5) cmap.set(cid, 1.5);
      docs.push(_mkDoc('capability', c.key, c.label || c.key, text, cmap,
        { tier: c.tier, default_verdict: c.default_verdict }));
    }
  } catch (_e) { /* registry unavailable — nodes still match */ }

  // 3. toolkit catalog
  try {
    for (const t of toolkit.allTools()) {
      if (!t || !t.name) continue;
      const text = [t.name, ...(t.aliases || []), t.description || '',
        t.capability || ''].filter(Boolean).join(' ');
      const resolved = ont.resolve(text);
      const cmap = new Map(resolved.concepts.map((x) => [x.id, x.weight]));
      const cid = t.capability ? ont.conceptOf(t.capability) : null;
      if (cid && (cmap.get(cid) || 0) < 1.5) cmap.set(cid, 1.5);
      docs.push(_mkDoc('tool', t.name, t.name, text, cmap,
        { capability: t.capability, runs_on: t.runs_on }));
    }
  } catch (_e) { /* no toolkit — fine */ }

  // 4. knowledge cards (HIVV-MIND) — an ADVERTISEMENT, never a document.
  // Absent mind store (local install) is fine, like the toolkit source.
  try {
    const mind = require('./mind');
    const cards = await mind.listForIndex();
    for (const c of cards) {
      const resolved = ont.resolve(c.text);
      const cmap = new Map(resolved.concepts.map((x) => [x.id, x.weight]));
      docs.push(_mkDoc('card', c.id, c.label, c.text, cmap, {
        visibility: c.visibility || 'hive',
        card_kind: c.card_kind || null,
        node_id: c.node_id || null,
      }));
    }
  } catch (_e) { /* no mind store — cards are simply not indexable here */ }

  const { idfOf, n } = makeIdf(docs);
  for (const d of docs) d.vec = vectorize(d.tokens, idfOf, n);
  const now = Date.now();
  indexCache = { at: now, docs, idf: idfOf, n, engine: 'deterministic' };
  return docs;
}

// conceptWeights: Map id → weight from ont.resolve() (relative strengths
// survive into the Jaccard); the pseudo-token stream uses the same key set.
function _mkDoc(kind, id, label, text, conceptWeights, extra = {}) {
  return {
    key: `${kind}:${id}`,
    kind, id, label, text,
    conceptIds: [...conceptWeights.keys()],
    concepts: ont.propagate(conceptWeights), // child → parent 0.7, ratios kept
    tokens: docTokens(text, [...conceptWeights.keys()]),
    vec: null,
    ...extra,
  };
}

async function ensureIndex(nodes) {
  const fresh = Date.now() - indexCache.at < INDEX_TTL_MS;
  if (!fresh || indexCache.docs.length === 0) await buildIndex(nodes || []);
  return indexCache;
}

// a card was published or retracted — the shared index must not wait out
// the 60s TTL (weights and the log ring survive; only the docs drop)
function invalidateIndex() {
  indexCache = { at: 0, docs: [], idf: new Map(), n: 0, engine: 'deterministic' };
}

// ── the neural layer (optional) ────────────────────────────────────────────
function getEmbedder() {
  if (embedder) return embedder;
  try { embedder = require('./embed'); } catch (_e) { embedder = null; }
  return embedder;
}

async function neuralVectors(texts) {
  const em = getEmbedder();
  if (!em || !em.enabled()) return null;
  try {
    const out = await em.embed(texts);
    if (!Array.isArray(out) || out.length !== texts.length) return null;
    return out;
  } catch (_e) { return null; }
}

function textHash(s) {
  return crypto.createHash('sha256').update(s).digest('hex').slice(0, 16);
}

// ── the learner ────────────────────────────────────────────────────────────
function posterior(success, fail) {
  return (success + 1) / (success + fail + 2); // Beta(1,1)
}

function multiplier(post) {
  const m = 1 + MULTIPLIER_SPAN * (2 * post - 1);
  return Math.min(MULT_MAX, Math.max(MULT_MIN, m));
}

function weightKey(bucket, docKey) { return `${bucket || ''}::${docKey}`; }

async function getWeights(keys) {
  const out = new Map();
  if (!keys.length) return out;
  if (pool) {
    try {
      const r = await pool.query(
        'SELECT key, success, fail FROM hivv_match_weights WHERE key = ANY($1::text[])',
        [keys]);
      for (const row of r.rows) out.set(row.key, { success: +row.success, fail: +row.fail });
      return out;
    } catch (e) {
      console.warn('[MATCH] weight read failed:', e.message);
    }
  }
  for (const k of keys) if (memWeights.has(k)) out.set(k, memWeights.get(k));
  return out;
}

async function bumpWeight(key, success) {
  const cur = (await getWeights([key])).get(key) || { success: 0, fail: 0 };
  let s = cur.success + (success ? 1 : 0);
  let f = cur.fail + (success ? 0 : 1);
  const total = s + f;
  if (total > WEIGHT_CAP) { // older evidence fades proportionally
    const k = WEIGHT_CAP / total;
    s = Math.round(s * k);
    f = Math.round(f * k);
  }
  if (pool) {
    try {
      await pool.query(
        `INSERT INTO hivv_match_weights (key, success, fail, updated_at)
         VALUES ($1, $2, $3, NOW())
         ON CONFLICT (key) DO UPDATE SET success = $2, fail = $3, updated_at = NOW()`,
        [key, s, f]);
      return;
    } catch (e) {
      console.warn('[MATCH] weight write failed:', e.message);
      return; // memory fallback would diverge from the DB — don't
    }
  }
  memWeights.set(key, { success: s, fail: f });
}

// ── the log (digest-only, law 2) ───────────────────────────────────────────
async function ensureSchema() {
  if (!pool || schemaAttempted) return;
  try {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS hivv_match_log (
        match_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        query_digest TEXT NOT NULL,
        query_len INT NOT NULL DEFAULT 0,
        vector REAL[],
        concepts TEXT[] NOT NULL DEFAULT '{}',
        results JSONB NOT NULL DEFAULT '[]'::jsonb,
        engine TEXT NOT NULL DEFAULT 'deterministic',
        principal TEXT,
        outcome TEXT NOT NULL DEFAULT 'pending',
        outcome_source TEXT,
        chosen TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )`);
    await pool.query(`
      CREATE TABLE IF NOT EXISTS hivv_match_weights (
        key TEXT PRIMARY KEY,
        success INT NOT NULL DEFAULT 0,
        fail INT NOT NULL DEFAULT 0,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )`);
    // Known Issue 6: a box whose migration never ran still gets the columns
    await pool.query(`ALTER TABLE hivv_request_provenance
      ADD COLUMN IF NOT EXISTS match_id TEXT`).catch(() => {});
    schemaAttempted = true;
  } catch (e) {
    console.warn('[MATCH] ensureSchema failed (will retry):', e.message);
  }
}

function digest(query) {
  return crypto.createHash('sha256').update(String(query), 'utf8').digest('hex');
}

async function logMatch(entry) {
  await ensureSchema();
  const {
    query, vector, concepts, results, engine, principal,
  } = entry;
  if (pool) {
    try {
      const r = await pool.query(
        `INSERT INTO hivv_match_log
           (query_digest, query_len, vector, concepts, results, engine, principal)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         RETURNING match_id`,
        [digest(query), String(query).length, vector,
          concepts, JSON.stringify(results), engine, principal || null]);
      return r.rows[0].match_id;
    } catch (e) {
      console.warn('[MATCH] log insert failed:', e.message);
      // fall through to memory so the caller still gets a match_id
    }
  }
  const row = {
    match_id: crypto.randomUUID(),
    query_digest: digest(query),
    query_len: String(query).length,
    vector, concepts, results, engine,
    principal: principal || null,
    outcome: 'pending', outcome_source: null, chosen: null,
    bucket: entry.bucket || '',
    created_at: new Date().toISOString(),
  };
  memLog.unshift(row);
  if (memLog.length > LOG_RING_MAX) memLog.pop();
  return row.match_id;
}

async function getMatch(id) {
  if (pool) {
    try {
      const r = await pool.query('SELECT * FROM hivv_match_log WHERE match_id = $1', [id]);
      return r.rows[0] || null;
    } catch (e) {
      console.warn('[MATCH] log read failed:', e.message);
      return null;
    }
  }
  return memLog.find((m) => m.match_id === id) || null;
}

// settle: outcome + the weight bump for the chosen doc.
// source 'feedback' may override anything; 'provenance' only settles pending
// (a human's explicit click outranks an automatic inference).
async function settle(matchId, success, source, chosen) {
  const row = await getMatch(matchId);
  if (!row) return null;
  if (source === 'provenance' && row.outcome !== 'pending') return row; // already settled
  // SQL rows have no bucket column: the stored concept list IS the bucket
  // (logMatch stored concepts in weight order — same top-2 as bucketOf)
  const bucket = row.bucket
    || (Array.isArray(row.concepts) ? row.concepts.slice(0, 2).join('+') : '');
  const docKey = chosen || topResultKey(row);
  if (docKey) {
    await bumpWeight(weightKey(bucket, docKey), !!success);
  }
  // K1.5: settles are the ground truth K2 aggregates — counted at the
  // moment of truth, split by HOW we learned (a click vs provenance).
  try {
    require('./telemetry').counter('match_settles_total', {
      outcome: success ? 'success' : 'failure',
      source: source || 'unknown',
    });
  } catch (_e) { /* ignore */ }
  if (pool) {
    try {
      const r = await pool.query(
        `UPDATE hivv_match_log
            SET outcome = $2, outcome_source = $3, chosen = COALESCE($4, chosen),
                updated_at = NOW()
          WHERE match_id = $1
          RETURNING *`,
        [matchId, success ? 'success' : 'failure', source, docKey || null]);
      return r.rows[0] || row;
    } catch (e) {
      console.warn('[MATCH] settle update failed:', e.message);
      return row;
    }
  }
  row.outcome = success ? 'success' : 'failure';
  row.outcome_source = source;
  if (docKey) row.chosen = docKey;
  return row;
}

function topResultKey(row) {
  const res = Array.isArray(row.results) ? row.results : [];
  return res.length ? res[0].key : null;
}

// ── scoring ────────────────────────────────────────────────────────────────
async function scoreDocs(query, docs, bucket, opts = {}) {
  const { concepts: qConcepts, tokens: qContent } = ont.resolve(query);
  // buildIndex stores the corpus idf FUNCTION under key "idf". This used to
  // read indexCache.idfOf — always undefined — so query vectors were built
  // with a constant weight while doc vectors carried the real corpus IDF:
  // two differently-weighted spaces scored against each other. Unknown must
  // degrade to the fallback, never to a silently wrong key.
  const idfOf = typeof indexCache.idf === 'function'
    ? indexCache.idf : (() => Math.log(1 + 1));
  const n = indexCache.n || 1;

  const qTokens = docTokens(query, qConcepts.map((c) => c.id));
  const qVec = vectorize(qTokens, idfOf, n);
  const qProp = ont.propagate(new Map(qConcepts.map((c) => [c.id, c.weight])));

  // lexical: IDF-weighted fraction of the query's content tokens present
  const qUnique = new Set(qContent.map(ont.stem));
  let qWeight = 0;
  for (const t of qUnique) qWeight += idfOf(t, n);

  // neural layer: resolve the embedder (cached probe — positive AND negative)
  // and embed the query once; doc vectors come from the cache.
  let qNeural = null;
  let engine = 'deterministic';
  const em = getEmbedder();
  if (em && await em.resolveEmbedder()) {
    const got = await neuralVectors([query]);
    if (got && got[0]) { qNeural = got[0]; engine = 'hybrid'; }
  }
  if (qNeural && opts.missNeuralDocs !== false) {
    // lazily embed any doc without a neural vector (cached by text hash)
    const missing = docs.filter((d) => !neuralCache.has(textHash(d.text)));
    if (missing.length) {
      const vecs = await neuralVectors(missing.map((d) => d.text));
      if (vecs) missing.forEach((d, i) => neuralCache.set(textHash(d.text), vecs[i]));
      else engine = 'deterministic'; // embedder died mid-flight: fall back
    }
  }

  // learned weights for every candidate up front (one query, not N)
  const keys = docs.map((d) => weightKey(bucket, d.key));
  const learned = await getWeights(keys);

  const rows = [];
  for (let i = 0; i < docs.length; i++) {
    const d = docs[i];
    let semantic;
    let semanticFallback = null;
    const dNeural = qNeural ? neuralCache.get(textHash(d.text)) : null;
    if (qNeural && dNeural) {
      semantic = clamp01(dot(qNeural, dNeural));
      semanticFallback = clamp01(dot(qVec, d.vec || []));
    } else {
      semantic = clamp01(dot(qVec, d.vec || []));
      if (engine === 'hybrid') engine = 'deterministic'; // this pair had no neural cover
    }

    let inter = 0, uni = 0;
    const allIds = new Set([...qProp.keys(), ...d.concepts.keys()]);
    for (const id of allIds) {
      const a = qProp.get(id) || 0;
      const b = d.concepts.get(id) || 0;
      inter += Math.min(a, b);
      uni += Math.max(a, b);
    }
    const ontology = uni ? inter / uni : 0;

    let overlap = 0;
    const dSet = new Set(d.tokens);
    for (const t of qUnique) if (dSet.has(t)) overlap += idfOf(t, n);
    const lexical = qWeight ? overlap / qWeight : 0;

    const w = learned.get(keys[i]) || { success: 0, fail: 0 };
    const post = posterior(w.success, w.fail);
    const mult = multiplier(post);
    const base = WEIGHTS.semantic * semantic + WEIGHTS.lexical * lexical
      + WEIGHTS.ontology * ontology;
    const score = clamp01(base * mult);

    const matched = qConcepts
      .filter((c) => d.concepts.has(c.id))
      .sort((a, b) => b.weight - a.weight)
      .slice(0, 3)
      .map((c) => c.id);

    rows.push({
      key: d.key, kind: d.kind, id: d.id, label: d.label,
      score: Math.round(score * 1000) / 1000,
      components: {
        semantic: Math.round(semantic * 1000) / 1000,
        lexical: Math.round(lexical * 1000) / 1000,
        ontology: Math.round(ontology * 1000) / 1000,
        learned: Math.round(post * 1000) / 1000,
        multiplier: Math.round(mult * 1000) / 1000,
        ...(semanticFallback != null
          ? { semantic_fallback: Math.round(semanticFallback * 1000) / 1000 } : {}),
      },
      why: matched,
      learned: (w.success || w.fail)
        ? { success: w.success, fail: w.fail, posterior: Math.round(post * 1000) / 1000 }
        : null,
      ...(d.kind === 'node'
        ? { node_id: d.node_id, name: d.name, capabilities: d.capabilities }
        : {}),
      ...(d.kind === 'capability'
        ? { tier: d.tier, default_verdict: d.default_verdict } : {}),
      ...(d.kind === 'tool'
        ? { capability: d.capability, runs_on: d.runs_on } : {}),
      ...(d.kind === 'card'
        ? { visibility: d.visibility, card_kind: d.card_kind, node_id: d.node_id } : {}),
    });
  }

  rows.sort((a, b) => b.score - a.score
    || a.label.localeCompare(b.label)); // stable: ties break on label
  return { rows, engine, qVec };
}

// ── the public match ───────────────────────────────────────────────────────
// opts: {query, topK, kinds, nodes, principal, log=true}
async function match(opts = {}) {
  const started = Date.now();
  const query = String(opts.query || '').trim();
  if (!query) throw Object.assign(new Error('query is required'), { status: 400 });
  if (query.length > 4000) throw Object.assign(new Error('query too long (4000 max)'), { status: 400 });

  const index = await ensureIndex(opts.nodes);
  const { concepts } = ont.resolve(query);
  const bucket = ont.bucketOf(concepts);

  let docs = index.docs;
  if (Array.isArray(opts.kinds) && opts.kinds.length) {
    docs = docs.filter((d) => opts.kinds.includes(d.kind));
  }
  // VISIBILITY LAW (mind.js law 5): a 'hive' card is invisible to an
  // unidentified caller — filtered BEFORE scoring, so it never reaches the
  // results, the log, or the count. The index stays viewer-independent;
  // this is the cut.
  if (!opts.identified) {
    docs = docs.filter((d) => d.kind !== 'card' || d.visibility !== 'hive');
  }
  // card SUB-kind filter (P2): e.g. only 'solution' cards for a solved-problem
  // search. Non-card docs are unaffected — this narrows the card set alone.
  if (Array.isArray(opts.cardKinds) && opts.cardKinds.length) {
    docs = docs.filter((d) => d.kind !== 'card' || opts.cardKinds.includes(d.card_kind));
  }
  const { rows, engine, qVec } = await scoreDocs(query, docs, bucket);
  const top = rows.slice(0, Math.max(1, Math.min(opts.topK || 10, 50)));

  const out = {
    match_id: null,
    engine,
    query_digest: digest(query),
    concepts: concepts.map((c) => ({ id: c.id, weight: c.weight })),
    bucket,
    results: top,
    weights: WEIGHTS,               // the formula's constants, in the receipt
    ms: Date.now() - started,
  };
  if (opts.log !== false) {
    out.match_id = await logMatch({
      query, // used ONLY for the digest inside logMatch — never stored
      vector: qVec, // 384-dim lossy projection (law 2: not reversible text)
      concepts: concepts.map((c) => c.id),
      results: top.map((r) => ({ key: r.key, score: r.score })),
      engine, principal: opts.principal, bucket,
    });
  }
  // K1.5: the intelligence layer was INVISIBLE to telemetry — zero counters
  // in mind/mem/match/net/pulse/guard. Search volume by engine is the
  // denominator every relevance rate later divides by.
  try {
    const t = require('./telemetry');
    t.counter('match_searches_total', { engine: engine || 'unknown' });
    t.histogram('match_search_ms', { engine: engine || 'unknown' }, Date.now() - started);
  } catch (_e) { /* telemetry must never break a search */ }
  return out;
}

// Router hook: per-node fit scores for an intent, in ONE pass.
// Returns Map(node_id → {score, why}) — absent node = NEUTRAL at the caller.
// The node NAME is keyed too: a caller may hold nodes by either identifier.
async function scoreNodes(query, nodes) {
  const index = await ensureIndex(nodes);
  const { concepts } = ont.resolve(query);
  const bucket = ont.bucketOf(concepts);
  const nodeDocs = index.docs.filter((d) => d.kind === 'node');
  const { rows } = await scoreDocs(query, nodeDocs, bucket, { missNeuralDocs: false });
  const out = new Map();
  for (const r of rows) {
    const val = { score: r.score, why: r.why };
    out.set(r.node_id || r.id, val);
    if (r.name && r.name !== (r.node_id || r.id)) out.set(r.name, val);
  }
  return out;
}

// what an intent resolves to — the dry-run's explanation block
function intentOf(query) {
  const { concepts } = ont.resolve(String(query || ''));
  return {
    concepts: concepts.map((c) => ({ id: c.id, weight: c.weight })),
    bucket: ont.bucketOf(concepts),
    query_digest: digest(query),
  };
}

module.exports = {
  // constants (exported for the factor tests)
  DIM, WEIGHTS, MULTIPLIER_SPAN, MULT_MIN, MULT_MAX, WEIGHT_CAP, INDEX_TTL_MS,
  // pieces
  fnv1a, vectorize, dot, clamp01, makeIdf, docTokens, posterior, multiplier,
  weightKey,
  // lifecycle
  init, match, scoreNodes, intentOf, buildIndex, ensureIndex, invalidateIndex,
  getWeights, bumpWeight, logMatch, getMatch, settle, ensureSchema, digest,
  // scoring, for MIND's similar door (one engine, one IDF space — plan §6)
  scoreDocs,
  // internals, for tests
  _reset, _indexCache: () => indexCache, _memLog: () => memLog,
  _memWeights: () => memWeights,
};
