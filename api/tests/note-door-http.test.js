#!/usr/bin/env node
// api/tests/note-door-http.test.js — the TARGETED NOTE door, over REAL HTTP.
//
// note-door.test.js asserts the door's SOURCE is shaped right. This one
// actually mounts the router on an ephemeral port and drives it, because a
// source-shape test can pass while the handler misbehaves: the payload that
// lands in the inbox is the thing that reaches a human, so it is the thing
// worth asserting.
//
// THE LAW THIS PINS: a note is TEXT. The enqueued payload carries exactly
// {text, severity, from, node} — no ops, no signature, no plan. If anyone
// ever grows the door towards the repair door's shape, the key-set assertion
// below goes red.
//
// Auth: requireControlAuth lets 127.0.0.1 through, so this exercises the
// happy path without a token. The GATE itself is pinned in note-door.test.js
// (it is shared with every write door in the file — removing it would open
// repair and update-all too, which is why it is asserted there, not re-tested
// per route here).
//
// Run with:  cd api && node --test tests/note-door-http.test.js

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');

const router = require('../routes/control-routes.js');

// A minimal orchestrator: the two things the note door reads.
const queued = [];
const orch = {
  nodes: new Map([
    ['khoji', { node_id: 'khoji', name: 'khoji' }],
    ['yalla', { node_id: 'yalla', name: 'yalla' }],
  ]),
  enqueueInbox(nodeId, msg) {
    const id = 'm_test_' + queued.length;
    queued.push({ nodeId, msg, id });
    return id;
  },
};

let server, base;

before(async () => {
  router.inject(orch);
  const app = express();
  app.use(express.json());
  app.use('/api/control', router);
  await new Promise((resolve) => {
    server = app.listen(0, '127.0.0.1', resolve);
  });
  base = 'http://127.0.0.1:' + server.address().port;
});

after(() => { if (server) server.close(); });

async function post(path, body) {
  const r = await fetch(base + path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  let parsed = null;
  try { parsed = await r.json(); } catch (_e) { /* non-JSON body */ }
  return { status: r.status, body: parsed };
}

test('a well-formed note is queued and acknowledged with its id', async () => {
  const before = queued.length;
  const { status, body } = await post('/api/control/agents/khoji/note', {
    text: 'your LAN ip has gone stale - re-register',
    severity: 'warn',
    from: 'operator',
  });
  assert.equal(status, 200, JSON.stringify(body));
  assert.equal(body.ok, true);
  assert.ok(body.id, 'the caller needs the id to reason about delivery');
  assert.equal(queued.length, before + 1);

  const entry = queued[queued.length - 1];
  assert.equal(entry.nodeId, 'khoji', 'the note goes to the named bee only');
  assert.equal(entry.msg.type, 'note', 'the kind the CLI dispatches on');
  assert.equal(entry.msg.payload.text, 'your LAN ip has gone stale - re-register');
  assert.equal(entry.msg.payload.severity, 'warn');
});

test('THE PAYLOAD IS TEXT — exactly four keys, nothing executable', async () => {
  // The whole safety argument for this door. The repair door beside it
  // carries ops/signature/plan ON PURPOSE; a note must never grow them.
  queued.length = 0;
  await post('/api/control/agents/khoji/note', { text: 'hello' });
  assert.equal(queued.length, 1);
  const payload = queued[0].msg.payload;
  assert.deepEqual(Object.keys(payload).sort(),
    ['from', 'node', 'severity', 'text'],
    'a note payload must carry exactly these four fields');
  for (const forbidden of ['ops', 'signature', 'plan', 'command', 'exec']) {
    assert.ok(!(forbidden in payload), 'payload must not carry ' + forbidden);
  }
});

test('severity defaults to info when the caller omits it', async () => {
  queued.length = 0;
  const { status, body } = await post('/api/control/agents/khoji/note',
    { text: 'plain message' });
  assert.equal(status, 200);
  assert.equal(body.message.payload.severity, 'info');
});

test('an unknown node is 404, not a silent enqueue into the void', async () => {
  queued.length = 0;
  const { status, body } = await post('/api/control/agents/nobody/note',
    { text: 'hello' });
  assert.equal(status, 404);
  assert.match(String(body.error), /not found/i);
  assert.equal(queued.length, 0, 'nothing may be queued for a node that does not exist');
});

test('empty text is refused — a note with no words reaches nobody', async () => {
  queued.length = 0;
  const { status, body } = await post('/api/control/agents/khoji/note',
    { text: '   ' });
  assert.equal(status, 400);
  assert.match(String(body.error), /text required/);
  assert.equal(queued.length, 0);
});

test('oversized text is refused before it can fill the inbox file', async () => {
  queued.length = 0;
  const { status, body } = await post('/api/control/agents/khoji/note',
    { text: 'x'.repeat(1001) });
  assert.equal(status, 400);
  assert.match(String(body.error), /too long/);
  assert.equal(queued.length, 0);
});

test('an unknown severity is refused, not silently downgraded', async () => {
  // A severity the CLI does not print would render as nothing on the
  // receiving box — the message would be lost without anyone knowing.
  queued.length = 0;
  const { status, body } = await post('/api/control/agents/khoji/note',
    { text: 'hello', severity: 'catastrophic' });
  assert.equal(status, 400);
  assert.match(String(body.error), /severity/);
  assert.equal(queued.length, 0, 'a refused note must not be queued anyway');
});

test('the three severities the CLI prints are all accepted', async () => {
  for (const sev of ['info', 'warn', 'urgent']) {
    const { status } = await post('/api/control/agents/khoji/note',
      { text: 'hello', severity: sev });
    assert.equal(status, 200, sev + ' must be accepted');
  }
});

test('a note carries the bee name so a queued-by-id note still reads right', async () => {
  queued.length = 0;
  await post('/api/control/agents/yalla/note', { text: 'hi' });
  assert.equal(queued[0].msg.payload.node, 'yalla');
});

test('every queued note went to ONE bee — no broadcast side effect', async () => {
  // The point of the command is targeting. A note to khoji must never
  // appear in another bee's inbox.
  queued.length = 0;
  await post('/api/control/agents/khoji/note', { text: 'only khoji' });
  const targets = new Set(queued.map((q) => q.nodeId));
  assert.deepEqual([...targets], ['khoji']);
});
