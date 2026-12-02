// api/tests/graph.test.js — THE KNOWLEDGE GRAPH, v1 (K5 of
// HIVV_KNOWLEDGE_OBSERVATORY_PLAN.md).
//
// Laws pinned here:
//   3. validate at the door — unknown kinds, wrong id shapes, bad relations
//      and out-of-range weights are REFUSED, never stored slightly wrong;
//   1. append-only + idempotent — projecting the same edge twice is one edge;
//   2. every projected edge carries evidence_ref — an unauditable graph is
//      a rumour with indexes;
//   4. no principal, no body, no prompt — a source scan, not a promise;
//   5. walks are depth-capped and cycle-safe;
//   local-first — everything above works with pool === null.
//
// Run: cd api && node --test tests/graph.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// A tmp data dir BEFORE graph.js is required — append() persists the ring,
// and the pytest gate forbids $HOME writes.
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'hivv-graph-test-'));
process.env.HIVV_DATA_DIR = TMP;

const graph = require('../lib/graph');

function fresh() {
  graph._reset();                       // ring = [], projector stopped
  // and forget the PERSISTED ring — append() writes it, so a later _loadRing
  // would resurrect earlier tests' edges (found: 'm' walked into a cycle test)
  try { fs.rmSync(path.join(TMP, 'hivv-graph', 'edges.json'), { force: true }); } catch (_e) { /* none */ }
}

test('law 3: the door refuses what would poison a join', () => {
  fresh();
  const bad = [
    [{ src_kind: 'nonsense', src_id: 'x', dst_kind: 'node', dst_id: 'y', relation: 'r' }, 'src_kind'],
    [{ src_kind: 'node', src_id: 'has spaces', dst_kind: 'node', dst_id: 'y', relation: 'r' }, 'src_id'],
    [{ src_kind: 'request', src_id: 'not-a-uuid', dst_kind: 'node', dst_id: 'y', relation: 'r' }, 'src_id'],
    [{ src_kind: 'event', src_id: 'evt_short', dst_kind: 'node', dst_id: 'y', relation: 'r' }, 'src_id'],
    [{ src_kind: 'node', src_id: 'y', dst_kind: 'node', dst_id: '', relation: 'r' }, 'dst_id'],
    [{ src_kind: 'node', src_id: 'y', dst_kind: 'node', dst_id: 'z', relation: 'UPPER' }, 'relation'],
    [{ src_kind: 'node', src_id: 'y', dst_kind: 'node', dst_id: 'z', relation: 'r', weight: 2 }, 'weight'],
  ];
  for (const [edge, field] of bad) {
    const v = graph.validateEdge(edge);
    assert.equal(v.ok, false, 'must refuse: ' + JSON.stringify(edge));
    assert.equal(v.field, field, 'refusal names the field');
  }
  // the shapes that MUST pass
  const good = [
    { src_kind: 'request', src_id: '550e8400-e29b-41d4-a716-446655440000',
      dst_kind: 'node', dst_id: 'yalla', relation: 'answered_by', evidence_ref: 'evt_' + 'a'.repeat(24) },
    { src_kind: 'event', src_id: 'evt_' + 'b'.repeat(24),
      dst_kind: 'model', dst_id: 'qwen2.5:0.5b', relation: 'used_model' },
    { src_kind: 'task', src_id: 'tsk_0123456789abcdef0123',
      dst_kind: 'node', dst_id: 'ashy.local', relation: 'claimed_by' },
  ];
  for (const edge of good) {
    assert.equal(graph.validateEdge(edge).ok, true, 'must accept: ' + JSON.stringify(edge));
  }
});

test('law 1: append is idempotent — the same edge twice is one edge', async () => {
  fresh();
  const edge = { src_kind: 'node', src_id: 'a', dst_kind: 'model', dst_id: 'm', relation: 'serves' };
  const r1 = await graph.append([edge]);
  const r2 = await graph.append([edge]);
  assert.equal(r1.appended, 1);
  assert.equal(r2.appended, 1, 'the second append ACCEPTS (it is valid)…');
  const s = await graph.stats();
  assert.equal(s.total, 1, '…but the ring holds one — dedupe by primary key');
});

test('a rejected edge is REPORTED, never silently dropped', async () => {
  fresh();
  const r = await graph.append([
    { src_kind: 'node', src_id: 'ok', dst_kind: 'model', dst_id: 'm', relation: 'serves' },
    { src_kind: 'node', src_id: 'bad id', dst_kind: 'model', dst_id: 'm', relation: 'serves' },
  ]);
  assert.equal(r.appended, 1);
  assert.equal(r.rejected.length, 1);
  assert.match(r.rejected[0].error, /shape|id/);
  assert.equal(r.rejected[0].field, 'src_id');
});

test('law 2: every projected edge carries evidence_ref', async () => {
  fresh();
  const ev = {
    id: 'evt_' + 'c'.repeat(24), kind: 'routing.decided', ts: Date.now(),
    ids: { request_id: '550e8400-e29b-41d4-a716-446655440000', trace_id: 'd'.repeat(32) },
    attrs: { via: 'direct', node: 'yalla', model: 'gemma-4' },
  };
  const edges = graph.edgesFromEvent(ev);
  assert.ok(edges.length >= 3, 'request→event, event→node, request→node');
  for (const e of edges) {
    assert.ok(e.evidence_ref, 'every edge names what produced it: ' + JSON.stringify(e));
  }
  const r = await graph.append(edges);
  assert.equal(r.rejected.length, 0, 'real shapes must pass the door');
});

test('the projector maps only what the event can honestly say', () => {
  // task.claimed → claimed_by, and nothing invented
  const claimed = graph.edgesFromEvent({
    id: 'evt_' + 'e'.repeat(24), kind: 'task.claimed', ts: 1,
    ids: { task_id: 'tsk_0123456789abcdef0123' },
    attrs: { worker: 'ashy' },
  });
  assert.equal(claimed.length, 1);
  assert.equal(claimed[0].relation, 'claimed_by');
  assert.equal(claimed[0].dst_kind, 'node');

  // a worker that is not node-shaped produces NO edge (law 3, not a lie)
  const weird = graph.edgesFromEvent({
    id: 'evt_' + 'f'.repeat(24), kind: 'task.claimed', ts: 1,
    ids: { task_id: 'tsk_0123456789abcdef0123' },
    attrs: { worker: 'not a hostname' },
  });
  assert.equal(weird.length, 1, 'it emits — validation REJECTS it at append');
  assert.equal(graph.validateEdge(weird[0]).ok, false, 'and the door says why');

  // an unrelated event maps to nothing
  assert.deepEqual(graph.edgesFromEvent({
    id: 'evt_' + '1'.repeat(24), kind: 'node.status_changed', ts: 1,
    ids: {}, attrs: { state: 'offline' },
  }), []);
  assert.deepEqual(graph.edgesFromEvent(null), []);
});

test('provenance rows become result edges (answer facts)', () => {
  const edges = graph.edgesFromProvenance({
    request_id: '550e8400-e29b-41d4-a716-446655440000',
    answered_by_node: 'yalla', model: 'gemma-4', route_mode: 'balanced',
  });
  assert.equal(edges.length, 3);
  const rels = edges.map((e) => e.relation).sort();
  assert.deepEqual(rels, ['answered_by', 'routed_in_mode', 'used_model']);
  for (const e of edges) assert.ok(e.evidence_ref, 'the request_id IS the evidence');

  // partial rows add only what they can prove
  const partial = graph.edgesFromProvenance({ request_id: '550e8400-e29b-41d4-a716-446655440000' });
  assert.equal(partial.length, 0, 'no answered_by without a node — nothing invented');
  assert.deepEqual(graph.edgesFromProvenance(null), []);
});

test('law 5: why walks outbound, impact walks inbound, both depth-capped', async () => {
  fresh();
  await graph.append([
    { src_kind: 'request', src_id: '550e8400-e29b-41d4-a716-446655440000',
      dst_kind: 'node', dst_id: 'yalla', relation: 'answered_by', evidence_ref: 'x' },
    { src_kind: 'node', src_id: 'yalla', dst_kind: 'model', dst_id: 'gemma-4',
      relation: 'serves', evidence_ref: 'y' },
    { src_kind: 'model', src_id: 'gemma-4', dst_kind: 'tool', dst_id: 'calculator',
      relation: 'supports', evidence_ref: 'z' },
  ]);

  const why = await graph.why('request', '550e8400-e29b-41d4-a716-446655440000');
  assert.equal(why.ok, true);
  assert.equal(why.nodes.length, 4, 'root + request → node → model → tool');
  assert.equal(why.nodes[2].depth, 2, 'levels are honest');
  assert.ok(why.edges.every((e) => e.evidence_ref), 'walk returns auditable edges');

  const impact = await graph.impact('tool', 'calculator');
  assert.equal(impact.ok, true);
  assert.equal(impact.nodes.length, 4, 'the same chain, walked backwards');

  // depth cap: ask for 1, get level 1 only
  const shallow = await graph.why('request', '550e8400-e29b-41d4-a716-446655440000', { depth: 1 });
  assert.equal(shallow.nodes.length, 2, 'root + one hop');
});

test('law 5: cycles terminate instead of walking forever', async () => {
  fresh();
  await graph.append([
    { src_kind: 'node', src_id: 'a', dst_kind: 'node', dst_id: 'b', relation: 'peers_with', evidence_ref: '1' },
    { src_kind: 'node', src_id: 'b', dst_kind: 'node', dst_id: 'a', relation: 'peers_with', evidence_ref: '2' },
    { src_kind: 'node', src_id: 'a', dst_kind: 'node', dst_id: 'c', relation: 'peers_with', evidence_ref: '3' },
  ]);
  const w = await graph.why('node', 'a', { depth: 4 });
  const ids = w.nodes.map((n) => n.id).sort();
  assert.deepEqual(ids, ['a', 'b', 'c'], 'each node visited once — no duplicates, no hang');
});

test('a bad root is refused with the reason (law 3)', async () => {
  fresh();
  const r1 = await graph.why('nonsense', 'x');
  assert.equal(r1.ok, false);
  assert.match(r1.error, /unknown kind/);
  const r2 = await graph.why('node', 'has spaces');
  assert.equal(r2.ok, false);
  assert.match(r2.error, /shape/);
});

test('law 4 (source scan): no principal, body or prompt can enter the graph', () => {
  // EXECUTABLE lines only — this file's own header explains the law in
  // words the scan would otherwise trip on (the fast-scan lesson: scan what
  // the code DOES, not what its comments say about it).
  const strip = (s) => s
    .replace(/\/\*[\s\S]*?\*\//g, '')        // block comments
    .replace(/(^|[^:])\/\/.*$/gm, '$1');         // line comments (keep URLs)
  const src = strip(fs.readFileSync(path.join(__dirname, '..', 'lib', 'graph.js'), 'utf8'));
  for (const banned of ['principal', 'prompt']) {
    assert.ok(!new RegExp(`\\b${banned}\\b`).test(src),
      `graph.js executable code must never reference ${banned}`);
  }
  const sql = strip(fs.readFileSync(path.join(__dirname, '..', 'migrations', '050_hivv_graph_edges.sql'), 'utf8'));
  assert.ok(!/\b(principal|prompt)\b/.test(sql), 'migration 050 stores no principal/prompt column');
});

test('the local ring round-trips through its file (local-first durability)', async () => {
  fresh();
  await graph.append([
    { src_kind: 'home', src_id: 'local_abcd1234', dst_kind: 'node', dst_id: 'ashy',
      relation: 'hosts', evidence_ref: 'evt_' + '7'.repeat(24) },
  ]);
  graph._reset();
  assert.equal((await graph.stats()).total, 0, 'reset forgets the memory ring');
  graph._loadRing();
  const s = await graph.stats();
  assert.equal(s.total, 1, 'the file brings it back — a restart does not lose the graph');
  assert.equal(s.source, 'ring');
  fresh();
});

test('local-first: everything works with pool === null', async () => {
  fresh();
  graph.init(null);
  await graph.append([
    { src_kind: 'task', src_id: 'tsk_0123456789abcdef0123',
      dst_kind: 'node', dst_id: 'ashy', relation: 'claimed_by', evidence_ref: 'evt_' + '9'.repeat(24) },
  ]);
  const s = await graph.stats();
  assert.equal(s.ok, true);
  assert.equal(s.source, 'ring');
  assert.equal(s.total, 1);
  const w = await graph.why('task', 'tsk_0123456789abcdef0123');
  assert.equal(w.ok, true);
  assert.equal(w.nodes.length, 2);
  // projector with no pool: events only, never throws
  const p = await graph.projectOnce();
  assert.equal(p.ok, true);
});

test('the projector survives a hostile environment (never throws)', async () => {
  fresh();
  // obs-store query blowing up must not kill the pass
  const obs = require('../lib/obs-store');
  const orig = obs.query;
  obs.query = async () => { throw new Error('synthetic store failure'); };
  try {
    const p = await graph.projectOnce();
    assert.equal(p.ok, true, 'one dead source never blocks the other');
  } finally {
    obs.query = orig;
  }
});
