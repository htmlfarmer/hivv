// api/tests/node-registration.test.js — registering a bee must not 500.
//
// WHAT HAPPENED
// --------------
// registerNode() built its node object with
//
//     hw_id: nodeData.hw_id || existingNode?.hw_id || ''
//
// but "existingNode" is declared INSIDE the
// "if (this.nodes.has(nodeId)) { ... }" block, and that block has closed by
// the time the object literal is built. It was out of scope — a ReferenceError
// waiting to happen.
//
// It never happened, because of || short-circuiting: with hw_id present the
// right-hand side is never evaluated, so every hw_id registration succeeded.
// The endpoint explicitly allows a TOKEN instead of an hw_id
// (server.js: "must provide hw_id or token"), and THAT path evaluated the
// dead reference and returned:
//
//     500 {"error":"existingNode is not defined"}
//
// Reproduced live. The fix uses "existing", which is declared at function
// scope on the line above and is already used for secret, secret_seen and
// volunteer in the same literal.
//
// Run with:  cd api && node --test tests/node-registration.test.js

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const REPO = path.resolve(__dirname, '..', '..');

function freshOrchestrator() {
  // A clean instance per test: the constructor loads persisted nodes from
  // nodes.json, and a test that leaves a node behind would poison the next.
  const Orchestrator = require(path.join(REPO, 'api', 'lib', 'orchestrator.js'));
  return new Orchestrator();
}

test('registering with an hw_id works', () => {
  const orch = freshOrchestrator();
  const node = orch.registerNode({ id: 'reg-hw-probe', name: 'probe', hw_id: 'HW-1' });
  assert.equal(node.node_id, 'reg-hw-probe');
  assert.equal(node.hw_id, 'HW-1');
  orch.nodes.delete('reg-hw-probe');
});

test('registering with a TOKEN and no hw_id must not throw', () => {
  // This is the path that returned 500: nodeData.hw_id is falsy, so
  // "nodeData.hw_id || existingNode?.hw_id" had to evaluate the right side,
  // and existingNode is not in scope there.
  const orch = freshOrchestrator();
  // The value must be unique per run — registerNode persists to
  // nodes.json, and a fixed value collides with its own previous run;
  // the collision branch then appends an octet ('tok-abc--abc') and this
  // test fails on run two.
  const tok = 'tok-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8);
  let node;
  assert.doesNotThrow(() => {
    node = orch.registerNode({ id: 'reg-token-probe', name: 'probe', token: tok });
  }, 'registerNode threw for a token-based registration');
  // NOTE on the id: registerNode does `nodeId = nodeData.token || nodeData.id`,
  // so a body token WINS over an explicit id. The real CLI sends them
  // equal ({id: stable_id, token: stable_id}) so it never matters, but
  // pin the precedence here rather than assume it.
  assert.equal(node.node_id, tok, 'a body token wins over an explicit id');
  assert.equal(node.hw_id, '', 'no hw_id was presented, so none is stored');
  // Delete the id it ACTUALLY registered under — the token won, so the
  // node is 'tok-abc', not 'reg-token-probe'. Deleting the wrong key left
  // it behind, and the next run hit the collision branch and produced
  // 'tok-abc--abc' (this test is order-dependent without this).
  orch.nodes.delete(node.node_id);
});

test('registering with neither still yields a valid object', () => {
  const orch = freshOrchestrator();
  const node = orch.registerNode({ id: 'reg-bare-probe', name: 'probe' });
  assert.ok(node && typeof node === 'object');
  assert.equal(node.hw_id, '');
  assert.ok(node.name, 'a name is always present');
  orch.nodes.delete('reg-bare-probe');
});

test('the fix uses the in-scope variable, not the block-scoped one', () => {
  const src = fs.readFileSync(path.join(REPO, 'api', 'lib', 'orchestrator.js'), 'utf8');
  const start = src.indexOf('registerNode(nodeData)');
  assert.ok(start > 0, 'registerNode must exist');
  const body = src.slice(start, start + 6000);
  assert.ok(!/existingNode\?\.hw_id/.test(body),
    'registerNode still references the block-scoped existingNode in the node literal');
  assert.ok(/nodeData\.hw_id \|\| existing\?\.hw_id/.test(body),
    'registerNode must fall back to the function-scoped existing');
});

// ── hardware fingerprint: stored, preserved across the register rebuild,
//    replaced only by a real NIC change — and NEVER accepted as proof ──────

test('mac_fp is stored and survives a re-register without it', () => {
  const orch = freshOrchestrator();
  const MAC = 'd'.repeat(64);
  const id = 'reg-mac-probe-' + Date.now().toString(36);
  const node = orch.registerNode({ id, name: 'probe', hw_id: 'HW-MAC', mac_fp: MAC, mac_count: 2 });
  assert.equal(node.mac_fp, MAC, 'registerNode must store mac_fp');
  assert.equal(node.mac_count, 2);

  // The object is REBUILT on every register — an older CLI that sends no
  // mac_fp must not erase what we know (the hw_id/tools trap).
  const again = orch.registerNode({ id, name: 'probe', hw_id: 'HW-MAC' });
  assert.equal(again.mac_fp, MAC, 're-register without mac_fp must preserve it');

  // A NEW fingerprint replaces it — that is a real NIC change, and guard
  // compares against exactly this transition.
  const moved = orch.registerNode({ id, name: 'probe', hw_id: 'HW-MAC', mac_fp: 'e'.repeat(64) });
  assert.equal(moved.mac_fp, 'e'.repeat(64));
  orch.nodes.delete(id);
});

test('mac_fp also lands from the metrics bag (heartbeat path)', () => {
  const orch = freshOrchestrator();
  const id = 'reg-mac-metrics-' + Date.now().toString(36);
  const node = orch.registerNode({ id, name: 'probe', metrics: { mac_fp: 'f'.repeat(64), mac_count: 1 } });
  assert.equal(node.mac_fp, 'f'.repeat(64), 'metrics.mac_fp must be promoted');
  orch.nodes.delete(id);
});

test('THE LAW: mac_fp is never proof of identity', () => {
  const bee = require(path.join(REPO, 'api', 'lib', 'bee-identity.js'));
  // A caller presenting the CORRECT mac_fp but no secret and no hw_id
  // cannot claim a known bee id — the MAC is spoofable and the hub cannot
  // verify it (L2 stops at the router), so it is detection, not auth.
  const res = bee.authorizeClaim({
    existing: { node_id: 'x' }, requestedId: 'x',
    hwId: null, secret: null, macFp: 'a'.repeat(64), existingMacFp: 'a'.repeat(64),
    existingHwId: null, existingSecret: null,
  });
  assert.equal(res.ok, false, 'a matching mac_fp must never authorize a claim');
  assert.equal(res.code, 'BEE_ID_TAKEN');
  // ...and the proof reader never extracts a MAC field from the request.
  const proof = bee.readBeeProof({ headers: {}, body: { hw_id: 'h', mac_fp: 'm', mac_count: 3 } });
  assert.equal(proof.macFp, undefined);
  assert.equal(proof.mac_fp, undefined);
  assert.equal(proof.hwId, 'h');
});
