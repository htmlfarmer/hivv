#!/usr/bin/env node
// api/tests/hivv-ownership.test.js — the cross-user laws of /api/hivv/*.
//
// WHY THIS EXISTS
// ---------------
// The isolation audit found the authorization store had NO ownership:
//   * GET  /authorize            returned EVERY member's pending requests
//   * POST /authorize/:id/decide let ANY logged-in member decide anyone's
//   * POST /action/deny          same hole
//   * GET  /events was world-readable (no auth at all — reproduced live
//     over https://hivv.org)
// All four are now pinned here with REAL requests over a REAL express
// mount: alice creates, bob is refused, admin may, anonymous is 401.
//
// Hermetic: server.js is stubbed in the require cache BEFORE the router
// resolves it (the router calls serverModule().getSession per request), so
// no gateway, no database, no network. Sessions come from an x-test-user
// header — the session plumbing itself is server.js's business, already
// covered elsewhere; this file tests the OWNERSHIP rules on top of it.
//
// Run with:  cd api && node --test tests/hivv-ownership.test.js

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const express = require('express');

// ── stub server.js in the require cache (before anything resolves it) ──────
const serverPath = require.resolve('../server.js');
const USERS = {
  alice: { userId: 'u_alice', username: 'alice', role: 'user' },
  bob: { userId: 'u_bob', username: 'bob', role: 'user' },
  admin: { userId: 'u_admin', username: 'admin', role: 'admin' },
};
require.cache[serverPath] = {
  id: serverPath,
  filename: serverPath,
  loaded: true,
  exports: {
    getSession: async (req) => {
      const who = req.headers['x-test-user'];
      return who && USERS[who] ? { ...USERS[who] } : null;
    },
    pool: null,
  },
};

const router = require('../lib/routes/hivv-routes.js');

let server, base;

before(async () => {
  const app = express();
  app.use(express.json());
  app.use('/api/hivv', router);
  await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
  base = 'http://127.0.0.1:' + server.address().port;
});

after(() => { if (server) server.close(); });

async function call(method, p, body, who) {
  const r = await fetch(base + p, {
    method,
    headers: {
      'content-type': 'application/json',
      ...(who ? { 'x-test-user': who } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  let doc = null;
  try { doc = await r.json(); } catch { /* non-JSON */ }
  return { status: r.status, body: doc };
}

// alice's world: one agent, two pending authorization requests
let agentId, reqDecide, reqDeny;

test('setup: alice creates an agent and two pending requests', async () => {
  const a = await call('POST', '/api/hivv/agents',
    { name: 'Alice Coder', type: 'coding' }, 'alice');
  assert.equal(a.status, 201, JSON.stringify(a.body));
  agentId = a.body.agent.id;

  const d = await call('POST', '/api/hivv/authorize',
    { from_agent: agentId, action: 'fs.write', target: '/etc/passwd' }, 'alice');
  assert.equal(d.status, 201, JSON.stringify(d.body));
  assert.equal(d.body.status, 'PENDING');
  reqDecide = d.body.request_id;

  const n = await call('POST', '/api/hivv/authorize',
    { from_agent: agentId, action: 'net.fetch', target: 'https://x' }, 'alice');
  assert.equal(n.status, 201);
  reqDeny = n.body.request_id;
});

test('GET /authorize is SCOPED: bob sees none of alice, admin sees all',
  async () => {
    const bob = await call('GET', '/api/hivv/authorize', null, 'bob');
    assert.equal(bob.status, 200);
    assert.equal(bob.body.authorizations.length, 0,
      `bob must not see alice's pending requests (got ${JSON.stringify(bob.body)})`);

    const alice = await call('GET', '/api/hivv/authorize', null, 'alice');
    const ids = alice.body.authorizations.map((x) => x.id);
    assert.ok(ids.includes(reqDecide) && ids.includes(reqDeny),
      'alice sees her own requests');

    const admin = await call('GET', '/api/hivv/authorize', null, 'admin');
    assert.ok(admin.body.authorizations.some((x) => x.id === reqDecide),
      'an admin sees every member s requests');
  });

test('POST /authorize/:id/decide is OWNER-OR-ADMIN', async () => {
  const anon = await call('POST', `/api/hivv/authorize/${reqDecide}/decide`,
    { decision: 'APPROVED' });
  assert.equal(anon.status, 401, 'anonymous is refused before ownership');

  const bob = await call('POST', `/api/hivv/authorize/${reqDecide}/decide`,
    { decision: 'APPROVED' }, 'bob');
  assert.equal(bob.status, 403,
    `bob must not decide alice's request (got ${bob.status} ${JSON.stringify(bob.body)})`);
  assert.equal(bob.body.code, 'NOT_OWNER');

  // still pending after bob's attempt — the refusal changed nothing
  const still = await call('GET', '/api/hivv/authorize?status=PENDING',
    null, 'alice');
  assert.ok(still.body.authorizations.some((x) => x.id === reqDecide),
    'a refused decision must leave the request pending');

  const alice = await call('POST', `/api/hivv/authorize/${reqDecide}/decide`,
    { decision: 'APPROVED' }, 'alice');
  assert.equal(alice.status, 200, JSON.stringify(alice.body));
  assert.equal(alice.body.status, 'ALLOWED');
});

test('POST /action/deny obeys the same owner-or-admin law', async () => {
  const bob = await call('POST', '/api/hivv/action/deny',
    { request_id: reqDeny, reason: 'not mine to deny' }, 'bob');
  assert.equal(bob.status, 403, JSON.stringify(bob.body));

  const admin = await call('POST', '/api/hivv/action/deny',
    { request_id: reqDeny, reason: 'blocked by policy' }, 'admin');
  assert.equal(admin.status, 200, JSON.stringify(admin.body));
  assert.equal(admin.body.status, 'DENIED');
});

test('GET /events requires auth AND scopes to your own agents', async () => {
  // the two decisions above wrote events onto alice's agent
  const anon = await call('GET', '/api/hivv/events');
  assert.equal(anon.status, 401,
    'the event log was world-readable — action/target for every member');

  const bob = await call('GET', '/api/hivv/events', null, 'bob');
  assert.equal(bob.status, 200);
  // demo events (user_demo's agents) are shared by design — the law is:
  // nothing from a REAL member's agent crosses to another member.
  const leaked = bob.body.events.filter((e) => e.agent_id === agentId);
  assert.equal(leaked.length, 0,
    `bob must not see alice's agent events (got ${JSON.stringify(leaked)})`);

  const alice = await call('GET', '/api/hivv/events', null, 'alice');
  assert.equal(alice.status, 200);
  const hers = alice.body.events.filter((e) => e.agent_id === agentId);
  assert.ok(hers.length >= 2,
    `alice sees her own agent's events (got ${hers.length} of ${alice.body.events.length})`);
});

test('the demo agent stays visible to every signed-in member', async () => {
  // user_demo's seeded agents are the shared demo data — scoping must not
  // silently empty the demo dashboard for signed-in members.
  const bob = await call('GET', '/api/hivv/agents', null, 'bob');
  assert.equal(bob.status, 200);
  assert.ok(bob.body.agents.some((a) => a.id === 'agent_sarah_demo'),
    'the shared demo agents remain listed');
});
