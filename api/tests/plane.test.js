// api/tests/plane.test.js — C7, control plane vs data plane.
//
// WHY: HIVV runs a PUBLIC network beside PRIVATE company instances. The only
// thing that keeps a discovery door from gradually publishing a company's
// topology is a classification with a safe default — because the person who
// adds the next route has not read this file.

const { test } = require('node:test');
const assert = require('node:assert/strict');

const plane = require('../lib/plane');

// ── P1: unknown ⇒ data ────────────────────────────────────────────────────
test('P1: an unclassifiable path is DATA, never public', () => {
  for (const p of ['/api/something-nobody-has-thought-about',
                   '/brand/new/endpoint', 'not-a-path', '', null, undefined]) {
    const c = plane.classify(p);
    assert.equal(c.plane, 'data', JSON.stringify(p) + ' must default to data');
    assert.equal(c.publicSafe, false);
    assert.match(c.reason, /P1/, 'the refusal must cite the rule that decided it');
  }
});

test('every known control-plane door is public-safe', () => {
  const control = [
    '/api/health', '/api/public/status', '/api/public/activity',
    '/api/observatory/privacy', '/api/observatory/manifest',
    '/api/capabilities', '/api/control/nodes',
    '/.well-known/hivv.json', '/.well-known/hivv-company.json',
    '/ai.txt', '/openapi.yaml',
    '/api/hivv/stats', '/api/partner/manifest',
    '/api/privacy/status', '/api/privacy/egress', '/api/privacy/manifest',
    '/api/company/manifest', '/api/company/status', '/api/company/egress',
    '/api/pulse/status',
  ];
  for (const p of control) {
    const c = plane.classify(p);
    assert.equal(c.publicSafe, true, p + ' is a control door, got ' + c.plane);
  }
});

test('every content-carrying door is DATA', () => {
  const data = [
    '/v1/chat/completions', '/api/chat', '/api/memory/search',
    '/api/mind/cards', '/api/auth/login', '/api/keys/donate',
    '/api/privacy/audit', '/api/company/audit',
    '/api/company/users', '/api/company/storage',
    '/api/provenance/requests', '/api/files/upload',
    '/api/agents/register', '/api/a2a', '/mcp',
  ];
  for (const p of data) {
    const c = plane.classify(p);
    assert.equal(c.plane, 'data', p + ' carries content, got ' + c.plane);
    assert.equal(c.publicSafe, false, p + ' must never be public-safe');
  }
});

// ── C7.3: discovery is not a backdoor ─────────────────────────────────────
test('C7.3: no data-plane path is reachable through the public surface', () => {
  // The whole law, stated as one invariant: if classify() says a path carries
  // content, it can never also be public-safe. Any future rule that puts a
  // content path in both lists fails here.
  const sample = [
    '/v1/chat/completions', '/api/memory/search', '/api/auth/login',
    '/api/privacy/audit', '/api/company/users', '/mcp', '/api/a2a',
    '/api/keys/donate', '/api/agents/register', '/api/provenance/requests',
  ];
  for (const p of sample) {
    const c = plane.classify(p);
    assert.equal(c.publicSafe, false,
      p + ' is classified ' + c.plane + ' yet marked public-safe — that is the backdoor');
    assert.notEqual(c.reason, undefined, 'every classification carries a reason');
  }
});

test('a query string does not change the classification', () => {
  assert.equal(plane.classify('/api/memory/search?limit=10').plane, 'data');
  assert.equal(plane.classify('/api/health?verbose=1').publicSafe, true);
});

// ── P2: control handlers do not read private content ──────────────────────
test('P2: a control handler that reads memory is refused', () => {
  const clean = plane.assertNoPrivateContent('stats', { touches: ['node count', 'models'] });
  assert.equal(clean.ok, true);

  const dirty = plane.assertNoPrivateContent('stats', { touches: ['memory.stats'] });
  assert.equal(dirty.ok, false);
  assert.match(dirty.problem, /P2/);
  assert.match(dirty.problem, /misclassified/, 'the refusal must say what to do about it');

  for (const t of ['prompts', 'document.store', 'embedding.search', 'secret.key', 'credential']) {
    assert.equal(plane.assertNoPrivateContent('x', { touches: [t] }).ok, false, t + ' is private');
  }
});

// ── P4: a company instance is not a hive node ─────────────────────────────
test('P4: a company instance must not advertise hive membership', () => {
  assert.equal(plane.assertNoHiveMembership({ hive: true }, { edition: 'company' }).ok, false);
  assert.equal(plane.assertNoHiveMembership({ joined: true }, { edition: 'company' }).ok, false);
  assert.equal(plane.assertNoHiveMembership({ hive: false }, { edition: 'company' }).ok, true);
  // a public hive instance legitimately says so
  assert.equal(plane.assertNoHiveMembership({ hive: true }, { edition: 'global' }).ok, true);
  // malformed payload never throws
  assert.equal(plane.assertNoHiveMembership(null, { edition: 'company' }).ok, true);
});

// ── P5: refusals are actionable ───────────────────────────────────────────
test('P5: a refusal names the plane, the path and the fix', () => {
  const r = plane.refuse('/api/memory/search');
  assert.equal(r.ok, false);
  assert.equal(r.status, 404);
  assert.equal(r.error, 'plane_refused');
  assert.equal(r.path, '/api/memory/search');
  assert.equal(r.plane, 'data');
  assert.ok(r.reason, 'it says why');
  assert.ok(r.fix, 'it says what to do');
});

test('classify is pure — the same path always gives the same answer', () => {
  const a = plane.classify('/api/observatory/privacy');
  const b = plane.classify('/api/observatory/privacy');
  assert.deepEqual(a, b, 'no hidden state, no clock, no randomness');
});
