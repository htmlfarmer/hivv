#!/usr/bin/env node
// api/tests/kwaai-repair.test.js — the `kwaai` op on the SIGNED repair channel.
//
// WHY THIS IS ITS OWN FILE
// `hivv kwaai start --node <bee>` rides the same door as `hivv repair`: the
// hub validates, signs with the bee's own secret, and the bee re-validates.
// Two things can go wrong and neither is visible from the CLI:
//
//   1. THE ALLOWLIST DRIFTS. If the hub's `REPAIR_OPS` lacks `kwaai` (or the
//      bee's does), one side refuses a plan the other happily made — the
//      operator sees a failure they caused nowhere.
//   2. THE ACTION GETS STRIPPED. The hub's op mapper falls through to
//      `return { op: name }` for any op without an explicit branch, which
//      DROPS `action`. The bee then refuses its own plan for having no
//      action. A test that only checked "200 OK" would pass while the plan
//      that arrives is unrunnable — so these assert the SIGNED PAYLOAD.
//
// Run with:  cd api && node --test tests/kwaai-repair.test.js

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');

const router = require('../routes/control-routes.js');

const SECRET = 'a'.repeat(64);
const queued = [];
const orch = {
  nodes: new Map([
    ['masjid', { node_id: 'masjid', name: 'masjid', secret: SECRET }],
    ['nosecret', { node_id: 'nosecret', name: 'nosecret' }],
  ]),
  enqueueInbox(nodeId, msg) {
    queued.push({ nodeId, msg });
    return 'm_' + queued.length;
  },
};

let server, base;

before(async () => {
  router.inject(orch);
  const app = express();
  app.use(express.json());
  app.use('/api/control', router);
  await new Promise((r) => { server = app.listen(0, '127.0.0.1', r); });
  base = 'http://127.0.0.1:' + server.address().port;
});

after(() => { if (server) server.close(); });

async function repair(nodeId, ops, extra) {
  const r = await fetch(base + '/api/control/agents/' + nodeId + '/repair', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(Object.assign({ ops: ops, ttl_s: 300 }, extra || {})),
  });
  let body = null;
  try { body = await r.json(); } catch (_e) { /* non-JSON */ }
  return { status: r.status, body };
}

test('kwaai is in the hub allowlist', () => {
  const src = require('fs').readFileSync(
    require('path').join(__dirname, '..', 'routes', 'control-routes.js'), 'utf8');
  const list = src.split('REPAIR_OPS = new Set(')[1].split(')')[0];
  assert.ok(list.includes("'kwaai'"),
    'the hub must be able to sign a kwaai plan');
});

test('a valid kwaai plan is signed AND keeps its action', async () => {
  queued.length = 0;
  const { status, body } = await repair('masjid', [{ op: 'kwaai', action: 'start' }]);
  assert.equal(status, 200, JSON.stringify(body));
  assert.ok(body.plan_id, 'a plan must be minted');
  const op = (body.ops || []).find((o) => o.op === 'kwaai');
  assert.ok(op, 'the op must survive into the signed plan');
  // THE bug this guards: without an explicit branch the mapper returns just
  // the op name and drops `action`, so the bee refuses its own plan.
  assert.equal(op.action, 'start',
    'action must be in the SIGNED payload — dropping it makes the plan unrunnable');
  assert.equal(queued.length, 1, 'exactly one inbox entry');
  assert.equal(queued[0].nodeId, 'masjid');
  assert.equal(queued[0].msg.type, 'repair');
});

test('boot rides the plan when given, and is a real boolean', async () => {
  const { status, body } = await repair(
    'masjid', [{ op: 'kwaai', action: 'stop', boot: false }]);
  assert.equal(status, 200, JSON.stringify(body));
  const op = body.ops.find((o) => o.op === 'kwaai');
  assert.equal(op.action, 'stop');
  assert.strictEqual(op.boot, false,
    'a false boot must not be dropped as falsy');
});

test('an action outside the closed set is REFUSED, not signed', async () => {
  queued.length = 0;
  const { status } = await repair(
    'masjid', [{ op: 'kwaai', action: 'uninstall --purge' }]);
  assert.equal(status, 400);
  assert.equal(queued.length, 0, 'a refused plan must never reach an inbox');
});

test('a non-boolean boot is refused', async () => {
  queued.length = 0;
  const { status } = await repair(
    'masjid', [{ op: 'kwaai', action: 'start', boot: 'yes' }]);
  assert.equal(status, 400);
  assert.equal(queued.length, 0);
});

test('kwaai with NO action is refused', async () => {
  queued.length = 0;
  const { status } = await repair('masjid', [{ op: 'kwaai' }]);
  assert.equal(status, 400,
    'an op with no action is exactly the stripped-plan case');
  assert.equal(queued.length, 0);
});

test('a mixed plan is all-or-nothing', async () => {
  // Pre-validation is atomic: one bad op rejects the WHOLE plan, so a valid
  // kwaai op can never ride alongside an invalid one.
  queued.length = 0;
  const { status } = await repair('masjid', [
    { op: 'kwaai', action: 'start' },
    { op: 'kwaai', action: 'rm -rf' },
  ]);
  assert.equal(status, 400);
  assert.equal(queued.length, 0, 'nothing may be queued from a rejected plan');
});

test('a node with no secret cannot be sent a plan at all', async () => {
  queued.length = 0;
  const { status } = await repair('nosecret', [{ op: 'kwaai', action: 'start' }]);
  assert.equal(status, 409, 'signing needs the bee secret');
  assert.equal(queued.length, 0);
});

test('an unknown node is 404', async () => {
  const { status } = await repair('ghost', [{ op: 'kwaai', action: 'start' }]);
  assert.equal(status, 404);
});
