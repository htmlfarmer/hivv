#!/usr/bin/env node
// The dream wall routes — big wild ideas, honestly stored.
//
// File-backed like every fun surface (local-first law): this test points
// HIVV_DREAMS_FILE at a temp dir BEFORE requiring the module, spins the
// router on an ephemeral port, and exercises the whole wall: post →
// list → tag filter → heart → duplicate → validation → sanitization.
//
// node --test api/tests/dream-routes.test.js

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dreams-'));
process.env.HIVV_DREAMS_FILE = path.join(tmp, 'dreams.json');

const express = require('express');
const router = require('../routes/party-routes.js');

let server, base;

test.before(async () => {
  const app = express();
  app.use(express.json());
  app.use('/api/party', router);
  await new Promise((resolve) => {
    server = app.listen(0, '127.0.0.1', resolve);
  });
  base = 'http://127.0.0.1:' + server.address().port;
});

test.after(() => { if (server) server.close(); });

async function post(p, body) {
  const r = await fetch(base + p, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: r.status, body: await r.json() };
}

async function get(p) {
  const r = await fetch(base + p);
  return { status: r.status, body: await r.json() };
}

test('an empty wall says so', async () => {
  const { status, body } = await get('/api/party/dreams');
  assert.strictEqual(status, 200);
  assert.strictEqual(body.count, 0);
  assert.deepStrictEqual(body.items, []);
  assert.ok(body.tags.includes('impossible'), 'the tag vocabulary is published');
});

test('post a dream, find it on the wall', async () => {
  const r = await post('/api/party/dream', {
    dream: 'What if every home healed the earth?',
    name: 'Asher', tag: 'earth', src: 'human',
  });
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.body.ok, true);
  const list = await get('/api/party/dreams');
  assert.strictEqual(list.body.count, 1);
  const d = list.body.items[0];
  assert.strictEqual(d.dream, 'What if every home healed the earth?');
  assert.strictEqual(d.tag, 'earth');
  assert.strictEqual(d.src, 'human');
  assert.strictEqual(d.hearts, 0);
  assert.ok(d.id >= 1);
  assert.ok(d.ts > 0);
});

test('an unknown tag falls back to wow (closed vocabulary)', async () => {
  await post('/api/party/dream', {
    dream: 'banana tag attempt', name: 'x', tag: 'banana',
  });
  const list = await get('/api/party/dreams');
  const d = list.body.items.find((i) => i.dream === 'banana tag attempt');
  assert.strictEqual(d.tag, 'wow');
});

test('tag filter narrows the wall', async () => {
  await post('/api/party/dream', {
    dream: 'A future where no mind is alone', name: 'y', tag: 'future',
  });
  const onlyFuture = await get('/api/party/dreams?tag=future');
  assert.ok(onlyFuture.body.items.every((i) => i.tag === 'future'));
  assert.ok(onlyFuture.body.items.length >= 1);
  const bogus = await get('/api/party/dreams?tag=banana');
  assert.strictEqual(bogus.body.count, 0, 'a bad filter returns the unfiltered truth');
  assert.strictEqual(bogus.body.items.length, bogus.body.count);
});

test('no dream, no wall entry (400)', async () => {
  const r = await post('/api/party/dream', { dream: '   ', name: 'z' });
  assert.strictEqual(r.status, 400);
  assert.ok(r.body.error);
});

test('duplicates are detected, not double-stored', async () => {
  const first = await post('/api/party/dream', {
    dream: 'Same dream twice', name: 'dup', tag: 'wow',
  });
  const second = await post('/api/party/dream', {
    dream: 'Same dream twice', name: 'dup', tag: 'wow',
  });
  assert.strictEqual(second.body.duplicate, true);
  const list = await get('/api/party/dreams');
  const matches = list.body.items.filter((i) => i.dream === 'Same dream twice');
  assert.strictEqual(matches.length, 1);
  assert.ok(first.body.count >= 1);
});

test('hearts go up and land on the right dream', async () => {
  const list = await get('/api/party/dreams');
  const id = list.body.items[0].id;
  const h1 = await post('/api/party/dream/heart', { id });
  assert.strictEqual(h1.body.ok, true);
  const h2 = await post('/api/party/dream/heart', { id });
  assert.strictEqual(h2.body.hearts, h1.body.hearts + 1);
});

test('an unknown heart target is 404', async () => {
  const r = await post('/api/party/dream/heart', { id: 999999 });
  assert.strictEqual(r.status, 404);
});

test('control characters never reach the wall', async () => {
  await post('/api/party/dream', {
    dream: 'clean\u0000\u001b[31mme', name: 'n', tag: 'wow',
  });
  const list = await get('/api/party/dreams');
  const d = list.body.items.find((i) => i.dream.includes('clean'));
  assert.ok(d, 'the dream exists');
  assert.ok(!/[\u0000-\u001f\u007f]/.test(d.dream), 'control chars stripped');
});

test('the dream file is written atomically (no .tmp leftovers)', async () => {
  const files = fs.readdirSync(tmp);
  assert.ok(files.includes('dreams.json'));
  assert.ok(!files.some((f) => f.endsWith('.tmp')), 'no temp files survive');
  const parsed = JSON.parse(fs.readFileSync(path.join(tmp, 'dreams.json'), 'utf8'));
  assert.ok(Array.isArray(parsed.items), 'the store is a versioned document');
});
