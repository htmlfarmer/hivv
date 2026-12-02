// api/tests/match.test.js — HIVV-MATCH: the ontology, the engine, the learner.
//
// Pure unit tests — no gateway, no database, no network. Everything runs in
// local-first mode (pool === null), which is the configuration the laws in
// api/lib/match.js are written for.
//
// THE FOUR LAWS pinned here:
//   1. local-first   — full match/feedback/settle path with no Postgres
//   2. digest-only   — the raw query never appears in any stored row
//   3. bounded learn — multiplier ∈ [0.80, 1.25], unknown = 0.5 not 0
//   4. explainable   — every result carries named components + why-concepts
//
// Run: node --test api/tests/match.test.js
const test = require('node:test');
const assert = require('node:assert');
const http = require('node:http');

// The neural layer is OFF for tests by default: these must be deterministic
// on ANY box (a host with ollama/llama.cpp running must not turn a
// `deterministic` assertion into a hybrid one). Individual tests opt in by
// deleting this and calling embed._reset().
process.env.HIVV_MATCH_EMBED = '0';

const ont = require('../lib/match-ontology');
const match = require('../lib/match');
const embed = require('../lib/embed');
const caps = require('../lib/capabilities');

// local-first: builtin registry, no database, no embedder unless a test says so
caps.init(null);
match.init(null);

const FAKE_NODES = [
  { node_id: 'n1', name: 'sat-bee',
    local_models: [{ model: 'llava-vision' }], tools: ['web_search'],
    cpu_model: 'RTX 4090', volunteer: true },
  { node_id: 'n2', name: 'lang-bee',
    local_models: [{ model: 'gemma-4' }], tools: ['translate', 'web_search'] },
  { node_id: 'n3', name: 'med-bee',
    local_models: [{ model: 'meditron-7b' }], tools: ['file_read', 'web_fetch'] },
  { node_id: 'n4', name: 'pix-bee',
    local_models: [{ model: 'stable-diffusion-xl' }], tools: [] },
  { node_id: 'n5', name: 'data-bee',
    local_models: [{ model: 'qwen-coder' }], tools: ['code_interpreter', 'file_read'] },
];

function fresh() {
  match._reset();
  embed._reset();
}

// ═══════════════════════════════════════════════════════════════════════════
// 1. the ontology
// ═══════════════════════════════════════════════════════════════════════════

test('the flagship query resolves to geospatial + vision (the whole point)', () => {
  const r = ont.resolve('Analyze satellite imagery and identify agricultural changes');
  const ids = r.concepts.map((c) => c.id);
  assert.strictEqual(ids[0], 'geospatial', `top concept was ${ids[0]}`);
  assert.ok(ids.includes('vision'), 'vision must be present (imagery)');
  assert.strictEqual(ont.bucketOf(r.concepts), 'geospatial+vision');
});

test('phrase aliases match before tokens: "remote sensing" is one concept', () => {
  const r = ont.resolve('we need remote sensing expertise');
  assert.ok(r.concepts.some((c) => c.id === 'geospatial'));
});

test('the ontology does not lie: stopword-laden phrases resolve to nothing', () => {
  // "state of the art" is an intentional phrase hit; the same words in a
  // different order must NOT fire the bag-of-words fallback.
  assert.ok(ont.resolve('the art of war and the state').concepts.length === 0);
  assert.ok(ont.resolve('state of the art').concepts.some((c) => c.id === 'research'));
  assert.strictEqual(ont.resolve('what time is it in jinja uganda').concepts.length, 0);
});

test('registry keys map to concepts; unknown keys fall back, never throw', () => {
  assert.strictEqual(ont.conceptOf('web.fetch'), 'fetch');
  assert.strictEqual(ont.conceptOf('speech.voice-to-text'), 'speech_stt');
  assert.strictEqual(ont.conceptOf('image.generate'), 'image_gen');
  assert.strictEqual(ont.conceptOf('human.approval'), null);
  assert.strictEqual(ont.conceptOf('tool.zzz'), null);
  assert.strictEqual(ont.conceptOf(null), null);
  // dotted fallback: a future `tool.translate` still lands on translation
  assert.strictEqual(ont.conceptOf('tool.translation'), 'translation');
});

test('hierarchy propagates child → parent at 0.7, ratios preserved', () => {
  const p = ont.propagate(new Map([['geospatial', 2]]));
  assert.strictEqual(p.get('geospatial'), 2);      // seeds keep their weight
  assert.strictEqual(Math.round(p.get('vision') * 100) / 100, 1.4);
  assert.ok(Math.abs(p.get('media') - 0.98) < 1e-9); // 2 · 0.7²
  // array form seeds at 1
  const q = ont.propagate(['geospatial']);
  assert.strictEqual(q.get('vision'), 0.7);
});

test('task verbs recruit their families — and "detect" is no longer vision', () => {
  const analyze = ont.resolve('please analyze this for me');
  assert.ok(analyze.concepts.some((c) => c.id === 'data'));
  // regression: a text parser that "Detects JSON" is classification, not
  // image detection (found while building the engine — verb over-recruitment)
  const detect = ont.resolve('Detects JSON, CSV or plain text');
  assert.ok(detect.concepts.some((c) => c.id === 'ml'));
  assert.ok(!detect.concepts.some((c) => c.id === 'vision'),
    'detect must not recruit vision any more');
});

// ═══════════════════════════════════════════════════════════════════════════
// 2. the deterministic engine (hashing, vectors, idf)
// ═══════════════════════════════════════════════════════════════════════════

test('fnv1a is deterministic and seed-sensitive (signed hashing needs both)', () => {
  assert.strictEqual(match.fnv1a('satellite', 0x811c9dc5), match.fnv1a('satellite', 0x811c9dc5));
  assert.notStrictEqual(match.fnv1a('satellite', 0x811c9dc5), match.fnv1a('satellite', 0x9e3779b9));
  assert.strictEqual(match.fnv1a('', 0x811c9dc5), 0x811c9dc5);
});

test('vectors are L2-normalized; cosine lives in [-1, 1]', () => {
  const idf = () => 1;
  const a = match.vectorize(['satellite', 'imagery', '::geospatial'], idf, 10);
  const b = match.vectorize(['remote', 'sensing', '::geospatial'], idf, 10);
  const norm = Math.sqrt(a.reduce((s, v) => s + v * v, 0));
  assert.ok(Math.abs(norm - 1) < 1e-9, `norm=${norm}`);
  const d = match.dot(a, b);
  assert.ok(d >= -1 && d <= 1);
  // shared concept pseudo-tokens beat shared stop-adjacent words
  const c = match.vectorize(['zzz-unrelated'], idf, 10);
  assert.ok(match.dot(a, b) > match.dot(a, c));
});

test('idf prefers rare words: a ubiquitous token is worth less than a rare one', () => {
  const docs = [
    { tokens: ['the', 'bee', 'x1'] }, { tokens: ['the', 'bee', 'x2'] },
    { tokens: ['the', 'bee', 'x3'] }, { tokens: ['the', 'satellite', 'y'] },
  ];
  const { idfOf } = match.makeIdf(docs);
  assert.ok(idfOf('the') < idfOf('satellite'), 'common < rare');
  assert.ok(idfOf('brandnewtoken') > idfOf('the'), 'unseen is rarest');
});

// ═══════════════════════════════════════════════════════════════════════════
// 3. matching end-to-end (local-first, no DB)
// ═══════════════════════════════════════════════════════════════════════════

test('a match returns ranked results with named components and why-concepts', async () => {
  fresh();
  const out = await match.match({
    query: 'Analyze satellite imagery and identify agricultural changes',
    nodes: FAKE_NODES, topK: 8,
  });
  assert.ok(out.match_id, 'a match_id is minted (the feedback handle)');
  assert.ok(/^engine=|deterministic|hybrid$/.test(out.engine));
  assert.strictEqual(out.engine, 'deterministic'); // no embedder in this test
  assert.ok(out.results.length > 0);
  for (const r of out.results) {
    assert.ok(r.key.includes(':'), 'keys are kind:id');
    assert.ok(r.score >= 0 && r.score <= 1, `score ${r.score}`);
    const c = r.components;
    for (const k of ['semantic', 'lexical', 'ontology', 'learned', 'multiplier']) {
      assert.ok(Number.isFinite(c[k]), `${r.key} component ${k}`);
    }
    assert.ok(Array.isArray(r.why));
  }
  // the formula's constants ride along in the receipt
  assert.strictEqual(Object.keys(out.weights).length, 3);
  const sum = Object.values(out.weights).reduce((s, v) => s + v, 0);
  assert.ok(Math.abs(sum - 1) < 1e-9, `weights sum ${sum}`);
});

test('among BEES, the vision/geospatial bee wins the satellite task', async () => {
  fresh();
  const out = await match.match({
    query: 'Analyze satellite imagery and identify agricultural changes',
    nodes: FAKE_NODES, kinds: ['node'], topK: 5, log: false,
  });
  assert.ok(out.results.length >= 2);
  assert.strictEqual(out.results[0].node_id, 'n1',
    `expected sat-bee first, got ${out.results[0].node_id} (${out.results[0].label})`);
  assert.ok(out.results[0].why.includes('vision') || out.results[0].why.includes('geospatial'));
});

test('an unrelated task ranks the RIGHT bee, not the satellite one', async () => {
  fresh();
  const out = await match.match({
    query: 'translate this contract from urdu into english',
    nodes: FAKE_NODES, kinds: ['node'], topK: 5, log: false,
  });
  assert.strictEqual(out.results[0].node_id, 'n2', 'lang-bee must win a translation task');
});

test('kinds filter, top_k, and validation behave', async () => {
  fresh();
  const capsOnly = await match.match({
    query: 'generate an image of a cat', nodes: FAKE_NODES,
    kinds: ['capability'], topK: 3, log: false,
  });
  assert.ok(capsOnly.results.every((r) => r.kind === 'capability'));
  assert.ok(capsOnly.results.length <= 3);

  await assert.rejects(() => match.match({ query: '   ', nodes: [] }),
    (e) => e.status === 400);
  await assert.rejects(() => match.match({ query: 'x'.repeat(4100), nodes: [] }),
    (e) => e.status === 400);
});

test('no bees at all → capabilities and tools still answer (partial hive)', async () => {
  fresh();
  const out = await match.match({
    query: 'transcribe this podcast', nodes: [], topK: 5, log: false,
  });
  assert.ok(out.results.length > 0, 'registry + toolkit docs exist without a single bee');
  assert.ok(out.results.every((r) => r.kind !== 'node'));
});

// ═══════════════════════════════════════════════════════════════════════════
// 4. LAW 2 — digest-only storage
// ═══════════════════════════════════════════════════════════════════════════

test('the raw query never reaches the store — digest and vector only', async () => {
  fresh();
  const query = 'Analyze satellite imagery and identify agricultural changes';
  const out = await match.match({ query, nodes: FAKE_NODES, topK: 3 });
  const row = match._memLog().find((r) => r.match_id === out.match_id);
  assert.ok(row, 'the match was logged');
  const serialized = JSON.stringify(row);
  assert.ok(!serialized.includes('satellite imagery'), 'no raw text in the row');
  assert.strictEqual(row.query_digest, match.digest(query));
  assert.notStrictEqual(row.query_digest, query);
  assert.strictEqual(row.query_len, query.length);
  assert.strictEqual(row.query_digest.length, 64);
  // the vector is a lossy projection: numbers, not words
  assert.ok(Array.isArray(row.vector) && row.vector.length === match.DIM);
});

// ═══════════════════════════════════════════════════════════════════════════
// 5. LAW 3 — the learner, bounded
// ═══════════════════════════════════════════════════════════════════════════

test('multiplier: no data → 1.0; extremes clamp to [0.80, 1.25]', () => {
  assert.strictEqual(match.multiplier(match.posterior(0, 0)), 1);
  assert.strictEqual(match.multiplier(1), match.MULT_MAX);
  assert.strictEqual(match.multiplier(0), match.MULT_MIN);
  assert.ok(match.MULT_MIN <= 1 && 1 <= match.MULT_MAX);
  // small evidence nudges, never shoves
  const oneWin = match.posterior(1, 0);
  assert.ok(match.multiplier(oneWin) > 1 && match.multiplier(oneWin) < 1.1);
});

test('feedback raises the posterior; provenance may not override a human', async () => {
  fresh();
  const out = await match.match({
    query: 'Analyze satellite imagery', nodes: FAKE_NODES, topK: 3,
  });
  const mid = out.match_id;
  const topKey = out.results[0].key;

  // human says it worked
  const fb = await match.settle(mid, true, 'feedback', topKey);
  assert.strictEqual(fb.outcome, 'success');
  assert.strictEqual(fb.outcome_source, 'feedback');
  const wk = match.weightKey('geospatial+vision', topKey);
  const w1 = (await match.getWeights([wk])).get(wk);
  assert.strictEqual(w1.success, 1);
  assert.strictEqual(w1.fail, 0);

  // an automatic provenance signal arriving later must NOT flip a human's call
  const after = await match.settle(mid, false, 'provenance', topKey);
  assert.strictEqual(after.outcome, 'success', 'human feedback wins');

  // the same query now scores that doc with a nudge
  const out2 = await match.match({
    query: 'Analyze satellite imagery', nodes: FAKE_NODES, topK: 3, log: false,
  });
  const hit = out2.results.find((r) => r.key === topKey);
  assert.ok(hit, 'the chosen doc is still in the results');
  assert.ok(hit.components.multiplier > 1, `mult=${hit.components.multiplier}`);
  assert.ok(hit.learned && hit.learned.success === 1);
});

test('provenance settles a pending match (the automatic half)', async () => {
  fresh();
  const out = await match.match({ query: 'translate to french', nodes: FAKE_NODES, log: true });
  const settled = await match.settle(out.match_id, false, 'provenance');
  assert.strictEqual(settled.outcome, 'failure');
  assert.strictEqual(settled.outcome_source, 'provenance');
  // settling twice from provenance is a no-op (idempotent)
  const again = await match.settle(out.match_id, true, 'provenance');
  assert.strictEqual(again.outcome, 'failure', 'pending-only rule holds');
});

test('weight counts are capped — a year of old evidence cannot outrank fresh signal', async () => {
  fresh();
  const key = 'test::node:old';
  for (let i = 0; i < 150; i++) await match.bumpWeight(key, true);
  const w = (await match.getWeights([key])).get(key);
  assert.ok(w.success + w.fail <= match.WEIGHT_CAP,
    `total ${w.success + w.fail} exceeded the cap`);
  assert.ok(w.success > 0, 'the cap shrinks, it does not erase');
});

test('unknown weight is 0.5 (posterior) — never 0, never a penalty', async () => {
  fresh();
  const out = await match.match({
    query: 'summarize this paper', nodes: FAKE_NODES, topK: 2, log: false,
  });
  for (const r of out.results) {
    assert.strictEqual(r.components.learned, 0.5);
    assert.strictEqual(r.components.multiplier, 1);
    assert.strictEqual(r.learned, null, 'no data says null, not zero');
  }
});

test('settle on an unknown id returns null (the feedback door 404s)', async () => {
  fresh();
  const row = await match.settle('00000000-0000-0000-0000-000000000000', true, 'feedback');
  assert.strictEqual(row, null);
});

// ═══════════════════════════════════════════════════════════════════════════
// 6. the router hook + intent explanation
// ═══════════════════════════════════════════════════════════════════════════

test('scoreNodes keys by node_id AND name; intentOf explains the resolve', async () => {
  fresh();
  const map = await match.scoreNodes('Analyze satellite imagery', FAKE_NODES);
  assert.ok(map instanceof Map);
  assert.ok(map.has('n1'));
  assert.ok(map.has('sat-bee'), 'callers holding nodes by name get them too');
  for (const v of map.values()) {
    assert.ok(v.score >= 0 && v.score <= 1);
    assert.ok(Array.isArray(v.why));
  }
  const intent = match.intentOf('Analyze satellite imagery');
  assert.strictEqual(intent.bucket, 'geospatial+vision');
  assert.strictEqual(intent.concepts[0].id, 'geospatial');
  assert.strictEqual(intent.query_digest.length, 64);
});

// ═══════════════════════════════════════════════════════════════════════════
// 7. the optional neural layer — fallback first, then a live fake embedder
// ═══════════════════════════════════════════════════════════════════════════

test('an unreachable embedder never blocks a match (engine stays deterministic)', async () => {
  delete process.env.HIVV_MATCH_EMBED;   // opt IN, then point at a dead port
  fresh();
  embed._setFound({ kind: 'openai', base: 'http://127.0.0.1:9', model: 'nope-embed' });
  try {
    const out = await match.match({
      query: 'Analyze satellite imagery', nodes: FAKE_NODES, topK: 3, log: false,
    });
    assert.strictEqual(out.engine, 'deterministic');
    assert.ok(out.results.length > 0, 'the deterministic core answered anyway');
    assert.ok(!('semantic_fallback' in out.results[0].components),
      'no hybrid claim without hybrid evidence');
  } finally {
    process.env.HIVV_MATCH_EMBED = '0';
    fresh();
  }
});

test('three consecutive embed failures cool the embedder down (found != capable)', async () => {
  // The hub-box bug (2026-12-01): ollama LISTED nomic-embed-text so the
  // probe cached positive, but every embed crashed with CUDA OOM — every
  // search paid EMBED_TIMEOUT_MS for a guaranteed failure. The probe checks
  // presence; three straight failures must stop believing it.
  delete process.env.HIVV_MATCH_EMBED;   // opt in, then point at a dead port
  fresh();
  embed._setFound({ kind: 'openai', base: 'http://127.0.0.1:9', model: 'nope-embed' });
  try {
    assert.ok(await embed.resolveEmbedder(), 'within the budget the probe is still believed');
    assert.equal(await embed.embed(['one']), null, 'failure 1');
    assert.equal(await embed.embed(['two']), null, 'failure 2');
    assert.ok(await embed.resolveEmbedder(), 'two failures — still probing');
    assert.equal(await embed.embed(['three']), null, 'failure 3');
    assert.equal(await embed.resolveEmbedder(), null,
      'THREE failures — presence is no longer believed (negative cache)');
    assert.equal(embed.enabled(), false,
      'the engine honestly reports deterministic instead of paying the tax');
    // and the cooldown is bounded: after the retry window it probes again
    assert.equal(embed.status().endpoint, null, 'status reports no endpoint while cooled down');
  } finally {
    process.env.HIVV_MATCH_EMBED = '0';
    fresh();
  }
});

test('a live embedding endpoint upgrades the semantic component to hybrid', async () => {
  fresh();
  // fake embedder on an ephemeral loopback port — no fixed ports, no network
  const server = http.createServer((req, res) => {
    const send = (obj) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(obj));
    };
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      if (req.url === '/v1/models') return send({ data: [{ id: 'fake-embed-model' }] });
      if (req.url === '/v1/embeddings') {
        const parsed = JSON.parse(body || '{}');
        const inputs = Array.isArray(parsed.input) ? parsed.input : [parsed.input];
        // a toy vector: length-4, seeded by the text — same text ⇒ same vector
        return send({
          data: inputs.map((t) => {
            const h = match.fnv1a(String(t), 0x811c9dc5);
            return { embedding: [(h % 97) / 97, ((h >> 8) % 89) / 89, ((h >> 16) % 83) / 83, 1] };
          }),
        });
      }
      res.writeHead(404); res.end('{}');
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const oldUrl = process.env.HIVV_MATCH_EMBED_URL;
  const oldModel = process.env.HIVV_MATCH_EMBED_MODEL;
  delete process.env.HIVV_MATCH_EMBED;   // opt in to the neural layer
  process.env.HIVV_MATCH_EMBED_URL = `http://127.0.0.1:${port}/v1/embeddings`;
  process.env.HIVV_MATCH_EMBED_MODEL = 'fake-embed-model';
  try {
    embed._reset();
    const out = await match.match({
      query: 'Analyze satellite imagery', nodes: FAKE_NODES, topK: 3, log: false,
    });
    assert.strictEqual(out.engine, 'hybrid');
    const c = out.results[0].components;
    assert.ok(Number.isFinite(c.semantic_fallback),
      'the deterministic value is kept as semantic_fallback');
    assert.ok(c.semantic >= 0 && c.semantic <= 1);
    const st = embed.status();
    assert.ok(st.enabled && st.model === 'fake-embed-model');
  } finally {
    if (oldUrl === undefined) delete process.env.HIVV_MATCH_EMBED_URL;
    else process.env.HIVV_MATCH_EMBED_URL = oldUrl;
    if (oldModel === undefined) delete process.env.HIVV_MATCH_EMBED_MODEL;
    else process.env.HIVV_MATCH_EMBED_MODEL = oldModel;
    process.env.HIVV_MATCH_EMBED = '0';
    embed._reset();
    server.close();
    fresh();
  }
});

// ═══════════════════════════════════════════════════════════════════════════
// 8. stability — deterministic output for comparison runs
// ═══════════════════════════════════════════════════════════════════════════

test('the same query against the same hive ranks identically every time', async () => {
  fresh();
  const q = 'Analyze satellite imagery and identify agricultural changes';
  const a = await match.match({ query: q, nodes: FAKE_NODES, topK: 5, log: false });
  const b = await match.match({ query: q, nodes: FAKE_NODES, topK: 5, log: false });
  assert.deepStrictEqual(
    a.results.map((r) => [r.key, r.score]),
    b.results.map((r) => [r.key, r.score]),
  );
  assert.strictEqual(a.query_digest, b.query_digest);
});

// ── HIVV-MIND integration: cards are index source #4 (MIND plan §2) ────────
test('cards index as kind:"card" docs with visibility — and an empty mind changes nothing', async () => {
  const mind = require('../lib/mind');
  match._reset();
  mind._reset();
  mind.init(null);

  // empty mind store → buildIndex succeeds with zero card docs (the
  // local-install case: no cards is a valid configuration, like no toolkit)
  const bare = await match.ensureIndex([]);
  assert.strictEqual(bare.docs.some((d) => d.kind === 'card'), false);

  await mind.publish(
    { title: 'Satellite crop rotation notes', abstract: 'Advertised abstraction.',
      visibility: 'public' },
    { principal: 'visitor:t' });
  const idx = await match.ensureIndex([]);
  const card = idx.docs.find((d) => d.kind === 'card');
  assert.ok(card, 'a published card must reach the shared index');
  assert.strictEqual(card.visibility, 'public');
  assert.ok(card.key.startsWith('card:'));

  // visibility rides the doc so match() can cut hive cards for anon callers
  await mind.publish(
    { title: 'Hive-only annotation study', abstract: 'Not for strangers.' },
    { principal: 'visitor:t' });
  const idx2 = await match.ensureIndex([]);
  const hiveCard = idx2.docs.find((d) => d.label === 'Hive-only annotation study');
  assert.strictEqual(hiveCard.visibility, 'hive');

  match._reset();
  mind._reset();
});

test('the query vector uses the CORPUS idf (the indexCache.idf fix)', async () => {
  const mind = require('../lib/mind');
  const ont = require('../lib/match-ontology');
  match._reset();
  mind._reset();
  mind.init(null);

  // 'alpha' is in every card, 'rareword' in none of the others → different df
  for (const title of ['alpha ubiquitous alpha', 'alpha again', 'alpha once more']) {
    await mind.publish({ title, abstract: 'alpha content here', visibility: 'public' },
      { principal: 'visitor:t' });
  }
  const idx = await match.ensureIndex([]);
  const q = 'rareword alpha';
  const { concepts } = ont.resolve(q);
  const tokens = match.docTokens(q, concepts.map((c) => c.id));
  const expected = Array.from(match.vectorize(tokens, idx.idf, idx.n));
  const bucket = ont.bucketOf(concepts);
  const { qVec } = await match.scoreDocs(q, idx.docs, bucket, { missNeuralDocs: false });
  const got = Array.from(qVec);
  const round = (a) => a.map((v) => Math.round(v * 1e9) / 1e9);
  // exact agreement with the corpus-weighted vector: under the old bug
  // scoreDocs read indexCache.idfOf (always undefined) and fell back to the
  // CONSTANT log(2) — every token mis-weighted against doc vectors that
  // carried the real corpus idf.
  assert.deepStrictEqual(round(got), round(expected));
  // and the idf itself must actually discriminate: a token in every doc is
  // worth less than one in none of them
  assert.ok(idx.idf('alpha', idx.n) < idx.idf('rareword', idx.n));

  match._reset();
  mind._reset();
});
// ══════════════════════════════════════════════════════════════════════════
// K2.8 — LABELED RETRIEVAL EVAL (eval-suites/retrieval/labeled.json)
// ══════════════════════════════════════════════════════════════════════════
test('retrieval eval scores the real fixture with honest n', async () => {
  const r = await match.retrievalEval({ k: 5 });
  assert.equal(r.ok, true, 'the shipped fixture must score: ' + (r.error || ''));
  assert.ok(r.n > 0, 'n must be positive');
  assert.equal(r.n + r.skipped_missing, r.fixture_total_cases,
    'n + skipped must equal the fixture size — nothing is silently dropped');
  assert.ok(r.precision_at_k >= 0 && r.precision_at_k <= 1, 'precision in [0,1]');
  assert.ok(r.recall_at_k >= 0 && r.recall_at_k <= 1, 'recall in [0,1]');
  assert.ok(r.hit_rate >= 0 && r.hit_rate <= 1, 'hit rate in [0,1]');
  assert.match(r.law, /skipped and reported/, 'the skip law travels with the numbers');
  for (const c of r.cases) {
    assert.ok(['scored', 'skipped_missing'].includes(c.state),
      'case state must be a known vocabulary: ' + c.state);
    if (c.state === 'skipped_missing') assert.ok(c.reason, 'a skipped case says why');
  }
});

test('all labels missing -> insufficient_data, never a confident 0 (law 2)', async () => {
  const r = await match.retrievalEval({
    fixture: { cases: [{ id: 'ghost', query: 'nothing', relevant: ['tool:does_not_exist_xyz'] }] },
  });
  assert.equal(r.ok, false);
  assert.equal(r.state, 'insufficient_data');
  assert.equal(r.n, 0, 'n is 0, and the STATE is insufficient_data — not a 0% score');
  assert.equal(r.skipped_missing, 1, 'the missing label is counted, not hidden');
});

test('an unreadable fixture is absent with the reason', async () => {
  const r = await match.retrievalEval({ fixture: '/nonexistent/retrieval.json' });
  assert.equal(r.ok, false);
  assert.equal(r.state, 'absent');
  assert.match(r.error, /unreadable/);
});

test('an eval run never pollutes the settle ledger (log:false)', async () => {
  match._reset();
  const before = match._memLog().length;
  await match.retrievalEval({
    fixture: { k: 1, cases: [{ id: 'quiet', query: 'calculator', relevant: ['tool:calculator'] }] },
  });
  assert.equal(match._memLog().length, before,
    'retrievalEval must not write match_log rows — an eval is not a user choice');
});
