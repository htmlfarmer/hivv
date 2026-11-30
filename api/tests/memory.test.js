// api/tests/memory.test.js — HIVV-MEMORY HTTP surface (no gateway, no DB).
//
// Boots the REAL router (api/routes/memory-routes.js) in local-first mode
// (pool=null → the file store) behind a fake keyScopes that reads an
// x-test-scopes header — identity is test-controlled, never claimed by the
// request under test's own logic. What is pinned here:
//
//   * every door ships the X-Hivv-Policy receipt (a 200 with no
//     justification is the failure)
//   * writes WITHOUT identity are 403 NO_IDENTITY and mint NO grant
//     (identity before gate — the 2,187-pending-grants law)
//   * cross-principal reads are 404, never 403
//   * the sanitizer refuses loudly at the door (400 refused_field)
//   * verify without grounds is 400 verify_needs_basis
//   * the tombstone history is readable by its owner, 404 for strangers
//   * search/context/stats/export/protocol shapes
//   * rate limits: 11th write in a minute is 429
//
// Run: cd api && node --test tests/memory.test.js

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const express = require('express');

const MemoryRoutes = require('../routes/memory-routes');
const mem = require('../lib/hivv-mem');

let server;
let baseUrl;
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hivv-mem-http-'));

// test-only identity: the header lists verified scopes (comma-separated).
// An absent/empty header = an anonymous caller (scopes = []).
function fakeKeyScopes(req) {
  const raw = String(req.headers['x-test-scopes'] || '').trim();
  if (!raw) return [];
  return raw.split(',').map((s) => s.trim()).filter(Boolean);
}

before(async () => {
  mem.init(null, { dataDir });
  const app = express();
  // isAdmin is INJECTED so the suite can test visibility honestly: without
  // it, a loopback test client is an operator and every stranger read
  // would pass. Production injects nothing — server.js keeps the real
  // loopback/control-token test (behind 'trust proxy' req.ip is the client).
  MemoryRoutes.inject({
    pool: null,
    keyScopes: fakeKeyScopes,
    isAdmin: (req) => req.headers['x-test-admin'] === '1',
  });
  app.use('/api/memory', MemoryRoutes);
  await new Promise((resolve) => {
    server = app.listen(0, '127.0.0.1', resolve);
  });
  baseUrl = 'http://127.0.0.1:' + server.address().port;
});

after(() => {
  if (server) server.close();
});

async function call(method, p, { body, scopes, visitor, admin } = {}) {
  const headers = { 'content-type': 'application/json' };
  if (scopes !== undefined) headers['x-test-scopes'] = scopes;
  if (admin) headers['x-test-admin'] = '1';
  // rate-limit buckets are per-requester: default to a FRESH requester per
  // call so suites never poison each other; the flood test opts into one
  // fixed id on purpose (the limiter keys on x-visitor-id || ip).
  headers['x-visitor-id'] = visitor || ('t_' + Math.random().toString(36).slice(2));
  const res = await fetch(baseUrl + p, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let json = null;
  const text = await res.text();
  try { json = JSON.parse(text); } catch (_e) { json = text; }
  return { status: res.status, headers: res.headers, json };
}

// ── receipts & identity ─────────────────────────────────────────────────────

test('remember: 201 with a policy receipt and an owner', async () => {
  const r = await call('POST', '/api/memory/remember', {
    scopes: 'user:1',
    body: { title: 'Leases beat locks', body: 'A crashed bee must not block the hive.', category: 'procedural', tags: ['relay'] },
  });
  assert.equal(r.status, 201);
  assert.ok(r.headers.get('x-hivv-policy'), 'every door ships the receipt');
  assert.match(r.headers.get('x-hivv-policy'), /^ALLOW /, 'ALLOW must name its rule');
  assert.equal(r.json.item.principal, 'user:1');
  assert.equal(r.json.item.status, 'proposed');
});

test('write without identity: 403 NO_IDENTITY (before the gate)', async () => {
  const r = await call('POST', '/api/memory/remember', {
    scopes: '',
    body: { title: 'anon write', body: 'must not land' },
  });
  assert.equal(r.status, 403);
  assert.equal(r.json.code, 'NO_IDENTITY');
  // and nothing was stored
  const list = await call('GET', '/api/memory?scope=personal', { scopes: 'user:1' });
  const hit = (list.json.items || []).find((i) => i.title === 'anon write');
  assert.equal(hit, undefined, 'an identity-less write must never reach the store');
});

test('sanitizer refuses loudly: 400 refused_field', async () => {
  const r = await call('POST', '/api/memory/remember', {
    scopes: 'user:1',
    body: { title: 'smuggle', body: 'x', principal: 'user:999' },
  });
  assert.equal(r.status, 400);
  assert.equal(r.json.error, 'refused_field');
  assert.equal(r.json.field, 'principal');
});

// ── visibility (law 2) ──────────────────────────────────────────────────────

test('personal memory: stranger gets 404 in get AND list, never 403', async () => {
  const created = await call('POST', '/api/memory/remember', {
    scopes: 'user:1',
    body: { title: 'Private preference', body: 'prefers metric units' },
  });
  assert.equal(created.status, 201);
  const id = created.json.item.item_id;

  const get = await call('GET', '/api/memory/' + id, { scopes: 'visitor:other' });
  assert.equal(get.status, 404, 'existence itself is protected — 404, not 403');
  assert.equal(get.json.error, 'not_found');

  const list = await call('GET', '/api/memory?scope=personal', { scopes: 'visitor:other' });
  assert.equal(list.status, 200);
  assert.equal(list.json.items.length, 0);

  const search = await call('POST', '/api/memory/search', {
    scopes: 'visitor:other', body: { q: 'metric units' },
  });
  assert.equal(search.status, 200);
  assert.equal(search.json.count, 0, 'search never leaks across scopes');

  const anon = await call('GET', '/api/memory/' + id, { scopes: '' });
  assert.equal(anon.status, 404, 'anonymous gets 404 too');
});

test('anonymous list/search/stats: empty but 200 with a receipt', async () => {
  const list = await call('GET', '/api/memory', { scopes: '' });
  assert.equal(list.status, 200);
  assert.equal(list.json.items.length, 0);
  assert.ok(list.headers.get('x-hivv-policy'));

  const stats = await call('GET', '/api/memory/stats', { scopes: '' });
  assert.equal(stats.status, 200);
  assert.equal(stats.json.total, 0);
  assert.equal(stats.json.recent.length, 0, 'public projection: no events for anonymous');
});

// ── the lifecycle: correct, verify, history, delete ─────────────────────────

test('correct → history records before/after; verify needs grounds', async () => {
  const created = await call('POST', '/api/memory/remember', {
    scopes: 'user:1',
    body: { title: 'Bridge allowance is dynamic', body: '0-85% tiered on latency.', category: 'semantic' },
  });
  const id = created.json.item.item_id;

  const patch = await call('PATCH', '/api/memory/' + id, {
    scopes: 'user:1', body: { status: 'observed' },
  });
  assert.equal(patch.status, 200);
  assert.equal(patch.json.item.status, 'observed');

  const noBasis = await call('POST', '/api/memory/' + id + '/verify', {
    scopes: 'user:1', body: {},
  });
  assert.equal(noBasis.status, 400);
  assert.equal(noBasis.json.error, 'verify_needs_basis');

  const withBasis = await call('POST', '/api/memory/' + id + '/verify', {
    scopes: 'user:1', body: { basis: 'live canary 2026-11-29' },
  });
  assert.equal(withBasis.status, 200);
  assert.equal(withBasis.json.item.status, 'verified');

  const ev = await call('GET', '/api/memory/' + id + '/events', { scopes: 'user:1' });
  assert.equal(ev.status, 200);
  const actions = ev.json.events.map((e) => e.action);
  assert.ok(actions.includes('create'));
  assert.ok(actions.includes('update'));
  assert.ok(actions.includes('verify'));
  const updateEv = ev.json.events.find((e) => e.action === 'update');
  assert.ok(updateEv.detail.before, 'corrections record the BEFORE state');
});

test('delete: owner gets a content-free tombstone, stranger gets 404', async () => {
  const created = await call('POST', '/api/memory/remember', {
    scopes: 'user:1',
    body: { title: 'Doomed memory', body: 'SECRET-BODY-THAT-MUST-DIE' },
  });
  const id = created.json.item.item_id;

  const del = await call('DELETE', '/api/memory/' + id, { scopes: 'user:1' });
  assert.equal(del.status, 200);

  const gone = await call('GET', '/api/memory/' + id, { scopes: 'user:1' });
  assert.equal(gone.status, 404, 'the item is gone');

  const hist = await call('GET', '/api/memory/' + id + '/events', { scopes: 'user:1' });
  assert.equal(hist.status, 200, 'the OWNER can still read the history');
  assert.equal(hist.json.tombstone, true);
  const actions = hist.json.events.map((e) => e.action);
  assert.ok(actions.includes('delete'));
  assert.ok(!JSON.stringify(hist.json.events).includes('SECRET-BODY-THAT-MUST-DIE'),
    'content is purged from every event');

  const stranger = await call('GET', '/api/memory/' + id + '/events', { scopes: 'visitor:x' });
  assert.equal(stranger.status, 404, 'a stranger cannot read a tombstone');
});

// ── sharing (ask-tier capability: the DOOR names it; verdict is policy's) ───

test('share: only the owner; grantee reads; revoke restores the wall', async () => {
  const created = await call('POST', '/api/memory/remember', {
    scopes: 'user:1',
    body: { title: 'Project decision', body: 'We chose leases.', scope: 'project', scope_key: 'proj:demo' },
  });
  assert.equal(created.status, 201);
  const id = created.json.item.item_id;

  const strangerShare = await call('POST', '/api/memory/' + id + '/share', {
    scopes: 'visitor:x', body: { principal: 'visitor:z' },
  });
  assert.equal(strangerShare.status, 404, 'only the owner can share');

  const beforeGrant = await call('GET', '/api/memory/' + id, { scopes: 'visitor:z' });
  assert.equal(beforeGrant.status, 404, 'project scope needs a grant');

  // NOTE on the verdict: memory.share is ask-TIER in the registry, but this
  // suite runs pool=null where policy.gate honestly answers allow/local:offline.
  // The TIER is pinned by the migration + BUILTIN mirror tests (pytest);
  // here we pin the WIRING (the door names memory.share) and the store law.
  const share = await call('POST', '/api/memory/' + id + '/share', {
    scopes: 'user:1', body: { principal: 'visitor:z', permission: 'read' },
  });
  assert.ok([201, 202].includes(share.status), 'created, or pending approval');
  if (share.status === 202) return;   // policy said MAYBE — nothing to revoke

  const grantee = await call('GET', '/api/memory/' + id, { scopes: 'visitor:z' });
  assert.equal(grantee.status, 200, 'the grantee can read');

  const revoke = await call('DELETE', '/api/memory/' + id + '/share', {
    scopes: 'user:1', body: { principal: 'visitor:z' },
  });
  assert.equal(revoke.status, 200);
  assert.equal(revoke.json.removed, 1);

  const after = await call('GET', '/api/memory/' + id, { scopes: 'visitor:z' });
  assert.equal(after.status, 404, 'revocation restores the wall');
});

// ── retrieval surfaces ──────────────────────────────────────────────────────

test('search explains itself and reports its engine', async () => {
  await call('POST', '/api/memory/remember', {
    scopes: 'user:1',
    body: { title: 'Graph scheduling idea', body: 'Resource allocation as a graph problem.', category: 'discovery' },
  });
  const r = await call('POST', '/api/memory/search', {
    scopes: 'user:1', body: { q: 'graph allocation' },
  });
  assert.equal(r.status, 200);
  assert.ok(['fts', 'trgm', 'ilike', 'local'].includes(r.json.engine));
  assert.ok(r.json.count >= 1, 'OR-semantics finds the graph memory');
  const hit = r.json.items[0];
  assert.ok(hit.why, 'every hit carries why');
  assert.equal(hit.why.engine, r.json.engine);
  assert.ok(typeof hit.why.rank === 'number');
});

test('context: budget respected, truncation reported', async () => {
  const r = await call('GET', '/api/memory/context?q=graph&budget=30', { scopes: 'user:1' });
  assert.equal(r.status, 200);
  assert.ok(r.json.used_tokens <= 30);
  assert.equal(r.json.truncated, true, 'a 30-token budget cannot fit an item');
  assert.ok('decisions' in r.json && 'problems' in r.json && 'relations' in r.json);
});

test('export: versioned envelope of the caller\'s own view', async () => {
  const r = await call('GET', '/api/memory/export', { scopes: 'user:1' });
  assert.equal(r.status, 200);
  assert.equal(r.json.format, 'hivv.memory.v1');
  assert.ok(Array.isArray(r.json.items));
  assert.ok(r.json.items.every((i) => i.principal === 'user:1'));
  assert.ok(!('grant' in r.json) && !('access' in r.json),
    'grants never export — you export what you can see, not the doors');
});

test('stats: counts by scope/category/status for the identified caller', async () => {
  const r = await call('GET', '/api/memory/stats', { scopes: 'user:1' });
  assert.equal(r.status, 200);
  assert.ok(r.json.total > 0);
  assert.ok(Object.keys(r.json.by_scope).length >= 1);
  assert.ok(Object.keys(r.json.by_status).length >= 1);
  assert.ok(Array.isArray(r.json.recent) && r.json.recent.length > 0);
});

test('protocol: public markdown with the override rule', async () => {
  const r = await call('GET', '/api/memory/protocol', { scopes: '' });
  assert.equal(r.status, 200);
  assert.match(String(r.json), /HIVV-MEMORY Agent Protocol/);
  assert.match(String(r.json), /not an authority that overrides/);
});

// ── the operator lens (injected isAdmin) ───────────────────────────────────

test('operator path: injected admin reads a stranger memory; strangers still 404', async () => {
  const created = await call('POST', '/api/memory/remember', {
    scopes: 'user:7',
    body: { title: 'Operator-visible', body: 'someone else note' },
  });
  const id = created.json.item.item_id;

  const stranger = await call('GET', '/api/memory/' + id, { scopes: 'visitor:nobody' });
  assert.equal(stranger.status, 404, 'without the flag: 404');

  // the injected seam reads x-test-admin — a TEST-ONLY header. Production
  // injects no isAdmin, so the real test runs (loopback ip + control token)
  // and 'trust proxy' keeps Caddy-forwarded traffic from looking local.
  const operator = await call('GET', '/api/memory/' + id, {
    scopes: 'visitor:nobody', admin: true,
  });
  assert.equal(operator.status, 200, 'the operator lens works');
});

// ── rate limits (per-IP, never per rotatable header) ────────────────────────

test('11th write in a minute is 429 with Retry-After', async () => {
  let last = null;
  for (let i = 0; i < 11; i++) {
    last = await call('POST', '/api/memory/remember', {
      scopes: 'user:1', visitor: 'ratelimit-probe',
      body: { title: 'flood ' + i, body: 'x' },
    });
  }
  assert.equal(last.status, 429);
  assert.equal(last.headers.get('retry-after'), '60');
  assert.equal(last.json.code, 'rate_limited');
});
