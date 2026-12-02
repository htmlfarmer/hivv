// api/tests/obs-correlate.test.js — THE CORRELATION ENGINE (K3.2/K3.3).
//
// The law pinned here (plan §0 law 6): A GROUP EXISTS ONLY BECAUSE OF
// EVIDENCE. Similarity alone never merges — five unrelated findings stay
// five findings, and every group can say WHY it exists.
//
// Also pinned: obs-deps (the registry) reads obs-health's COMPONENTS rather
// than keeping a second copy, and 'host' is not a free connector — the
// substrate everything stands on must not merge the whole hive.
//
// Run: cd api && node --test tests/obs-correlate.test.js

const test = require('node:test');
const assert = require('node:assert/strict');

const { correlate } = require('../lib/obs-correlate');
const obsDeps = require('../lib/obs-deps');
const obsHealth = require('../lib/obs-health');

// ── the registry (K3.1) ─────────────────────────────────────────────────────

test('the registry READS obs-health components — one source, no drift', () => {
  const fromHealth = obsHealth.COMPONENTS.map((c) => c.id).sort();
  const fromDeps = obsDeps.componentIds().sort();
  assert.deepEqual(fromDeps, fromHealth,
    'a second copy of the component graph would drift within a week');
});

test('componentOfFinding maps advice kinds onto real components', () => {
  assert.equal(obsDeps.componentOfFinding({ kind: 'slo', id: 'slo.chat.availability' }), 'chat');
  assert.equal(obsDeps.componentOfFinding({ kind: 'slo', id: 'slo.tool.availability' }), 'toolkit');
  assert.equal(obsDeps.componentOfFinding({ kind: 'slo', id: 'slo.relay.availability' }), 'queue');
  assert.equal(obsDeps.componentOfFinding({ kind: 'guard' }), 'bees');
  assert.equal(obsDeps.componentOfFinding({ kind: 'fleet' }), 'bees');
  assert.equal(obsDeps.componentOfFinding({ kind: 'latency' }), 'chat');
  assert.equal(obsDeps.componentOfFinding({ kind: 'mystery_kind' }), null,
    'an unknown kind maps to null and is never guessed into a group');
  assert.equal(obsDeps.componentOfFinding(null), null);
});

test('related() returns the PATH as evidence, and unrelated stays unrelated', () => {
  const db2chat = obsDeps.related('database', 'chat');
  assert.equal(db2chat.connected, true);
  assert.ok(db2chat.path.includes('database') && db2chat.path.includes('chat'),
    'the path names both ends');
  assert.ok(db2chat.hops >= 1);

  assert.equal(obsDeps.related('chat', 'chat').hops, 0, 'same component is 0 hops');
  assert.equal(obsDeps.related('nope', 'chat').connected, false, 'unknown component never connects');
  assert.equal(obsDeps.related(null, 'chat').connected, false);
});

test('host is not a free connector — everything stands on it', () => {
  // redis and database both depend on host (1 hop each). Their shortest
  // path is redis-host-database (2 hops), which is REAL and allowed.
  const siblings = obsDeps.related('redis', 'database');
  assert.equal(siblings.connected, true, 'two hops through host is a real story');
  assert.ok(siblings.hops <= 3);
  // The law in the other direction: maxHop bounds the blast radius, so a
  // distant pair cannot meet at host as a hub of degree N.
  const far = obsDeps.related('database', 'bees');
  // database-host-gateway-orchestrator-bees = 4 hops > default maxHop 3
  if (far.connected) assert.ok(far.hops <= 3, 'connected means within maxHop');
});

// ── the engine (K3.2) ───────────────────────────────────────────────────────

test('LAW: no evidence, no union — similar findings stay separate', () => {
  const r = correlate([
    { id: 'a', component: 'bees', ts: 1000 },
    { id: 'b', component: 'bees', ts: 99999999 },     // far outside the window
    { id: 'c', component: null, ts: 1001 },           // no component, no shared id
    { id: 'd', component: null, ts: 1002 },
  ]);
  assert.equal(r.groups.length, 0, 'nothing shares evidence here');
  assert.equal(r.ungrouped.length, 4, 'every finding survives ungrouped');
  assert.match(r.law, /similarity alone never merges/);
});

test('a shared trace_id merges across ANY time gap — a trace is exact', () => {
  const r = correlate([
    { id: 'a', trace_id: 't1', ts: 1000 },
    { id: 'b', trace_id: 't1', ts: 999999999 },
  ]);
  assert.equal(r.groups.length, 1);
  assert.equal(r.groups[0].size, 2);
  assert.equal(r.groups[0].evidence[0].type, 'shared_id');
  assert.equal(r.groups[0].evidence[0].key, 'trace_id');
});

test('same component inside the window merges; outside it does not', () => {
  const inside = correlate([
    { id: 'a', component: 'chat', ts: 1000 },
    { id: 'b', component: 'chat', ts: 1000 + 60_000 },
  ]);
  assert.equal(inside.groups.length, 1, 'one minute apart, same component');
  assert.equal(inside.groups[0].evidence[0].type, 'same_component');

  const outside = correlate([
    { id: 'a', component: 'chat', ts: 1000 },
    { id: 'b', component: 'chat', ts: 1000 + 10 * 60_000 },
  ]);
  assert.equal(outside.groups.length, 0, 'ten minutes apart is not one incident');
});

test('dependency-related components merge WITH the path attached', () => {
  const r = correlate([
    { id: 'db', component: 'database', ts: 1000 },
    { id: 'api', component: 'chat', ts: 1000 + 30_000 },
  ]);
  assert.equal(r.groups.length, 1, 'database and chat are dependency-related');
  const ev = r.groups[0].evidence.find((e) => e.type === 'dependency');
  assert.ok(ev, 'the evidence names the dependency');
  assert.ok(Array.isArray(ev.path) && ev.path.length >= 2, 'the PATH is the evidence');
  assert.equal(ev.path[0], 'database');
  assert.equal(ev.path[ev.path.length - 1], 'chat');
});

test('the plan example: five findings, ONE group, evidence on every merge', () => {
  const now = 1_000_000;
  const r = correlate([
    { id: 'lat', kind: 'latency', component: 'chat', ts: now },
    { id: 'db', kind: 'db', component: 'database', ts: now + 5000 },
    { id: 'q', kind: 'queue', component: 'queue', ts: now + 8000 },
    { id: 'nb', kind: 'node', component: 'bees', ts: now + 12_000 },
    { id: 'rt', kind: 'routing', component: 'router', ts: now + 15_000 },
  ]);
  assert.equal(r.groups.length, 1, 'one incident, five sources');
  assert.equal(r.groups[0].size, 5);
  assert.ok(r.groups[0].evidence.length >= 4, 'every merge carries its why');
  for (const e of r.groups[0].evidence) {
    assert.ok(e.type, 'evidence always has a type');
  }
  assert.ok(r.groups[0].components.length >= 3, 'the group names its components');
});

test('singletons are never inflated into groups', () => {
  const r = correlate([
    { id: 'lonely', component: 'chat', ts: 1000 },
    { id: 'far', component: 'redis', ts: 1000 + 60 * 60_000 },
  ]);
  assert.equal(r.groups.length, 0);
  assert.equal(r.ungrouped.length, 2, 'lone findings keep their identity');
});

test('evidence is deduped — the same shared id twice is one reason', () => {
  const r = correlate([
    { id: 'a', trace_id: 't9', task_id: 'k9', ts: 1000 },
    { id: 'b', trace_id: 't9', task_id: 'k9', ts: 1001 },
    { id: 'c', trace_id: 't9', task_id: 'k9', ts: 1002 },
  ]);
  assert.equal(r.groups.length, 1);
  const types = r.groups[0].evidence.map((e) => `${e.type}:${e.key}:${e.value}`);
  assert.equal(new Set(types).size, types.length, 'no duplicate reasons');
  assert.equal(r.groups[0].evidence.length, 2, 'trace and task, each once');
});

test('groups are ordered largest first and carry a span', () => {
  // database and bees are 4 hops apart (database-host-gateway-orchestrator-
  // bees) — beyond maxHop, so they stay TWO stories even inside one window.
  // (chat and bees would merge: 3 hops is a real dependency chain, which is
  // exactly what the plan example wants.)
  const now = 5000;
  const r = correlate([
    { id: 'x1', component: 'database', ts: now },
    { id: 'x2', component: 'database', ts: now + 1000 },
    { id: 'y1', component: 'bees', ts: now },
    { id: 'y2', component: 'bees', ts: now + 2000 },
    { id: 'y3', component: 'bees', ts: now + 3000 },
  ]);
  assert.equal(r.groups.length, 2, '4 hops apart — two stories, not one');
  assert.equal(r.groups[0].size, 3, 'largest first');
  assert.equal(r.groups[1].size, 2);
  assert.equal(r.groups[0].span_ms, 3000, 'span = last member - first member');
});

test('the engine is deterministic — same input, same groups', () => {
  const input = [
    { id: 'a', component: 'chat', ts: 1000, trace_id: 't' },
    { id: 'b', component: 'database', ts: 2000, trace_id: 't' },
    { id: 'c', component: 'bees', ts: 3000 },
  ];
  const r1 = correlate(input);
  const r2 = correlate(input);
  assert.deepEqual(
    r1.groups.map((g) => ({ s: g.size, c: g.components, e: g.evidence.length })),
    r2.groups.map((g) => ({ s: g.size, c: g.components, e: g.evidence.length })),
    'a correlation engine that changes its mind between calls is not evidence');
});

test('empty and garbage input never throw', () => {
  assert.deepEqual(correlate([]).groups, []);
  assert.deepEqual(correlate(null).groups, []);
  assert.deepEqual(correlate(undefined).ungrouped, []);
  const mixed = correlate([null, undefined, { id: 'ok', component: 'chat', ts: 1 }]);
  assert.equal(mixed.ungrouped.length, 1, 'null members are skipped, not crashed on');
});
