#!/usr/bin/env node
// api/tests/code-store.test.js — the shared-memory door (CODEMEM Stage 1).
//
// WHY THIS EXISTS
// ---------------
// `hivv learn` / `hivv event` have always POSTed to /api/code/{memory,events}
// and the hub answered 404, so "shared" memory was a single-machine file.
// These tests pin the contract the CLI already speaks (201 on store, closed
// vocabularies, 500-char insight, ranked token-overlap recall) plus the one
// law a naive implementation gets wrong: principal attribution is COMPUTED
// from the request, never believed from the body.
//
// Hermetic: HIVV_CODE_STORE_DIR points at a temp dir BEFORE the first
// require — same law as HIVV_DREAMS_FILE. No database, no network.
//
// Run with:  cd api && node --test tests/code-store.test.js

const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const express = require('express');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hivv-code-store-'));
process.env.HIVV_CODE_STORE_DIR = tmp;

const router = require('../routes/code-routes.js');
const store = require('../lib/code-store.js');

const ESC = String.fromCharCode(27);   // terminal escape, never a raw byte

let server, base;

test.before(async () => {
  const app = express();
  app.use(express.json());
  app.use('/api/code', router);
  await new Promise((resolve) => {
    server = app.listen(0, '127.0.0.1', resolve);
  });
  base = 'http://127.0.0.1:' + server.address().port;
});

test.after(() => { if (server) server.close(); });

async function post(p, body, headers = {}) {
  const r = await fetch(base + p, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
  return { status: r.status, body: await r.json() };
}

async function get(p, headers = {}) {
  const r = await fetch(base + p, { headers });
  return { status: r.status, body: await r.json() };
}

// -- memory -----------------------------------------------------------------

test('a learn is stored and recallable (the 404 is gone)', async () => {
  const r = await post('/api/code/memory', {
    insight: 'TESTMAP is generated — never hand-merge it',
    tag: 'gotcha',
    about: ['tests/TESTMAP.json'],
    node: 'bee-a',
  });
  assert.equal(r.status, 201, 'the CLI treats <400 as sent; 201 is honest');
  assert.equal(r.body.ok, true);
  assert.ok(r.body.memory.id >= 1);

  const q = await get('/api/code/memory?q=testmap+generated');
  assert.equal(q.status, 200);
  assert.equal(q.body.hub, 'code-memory-v0');
  assert.ok(q.body.count >= 1);
  assert.equal(q.body.memories[0].insight,
    'TESTMAP is generated — never hand-merge it');
  assert.ok(q.body.memories[0].score > 0, 'ranked by token overlap');
});

test('ranked recall: better overlap prints first', async () => {
  await post('/api/code/memory', {
    insight: 'production tree blocks every deploy when dirty', tag: 'gotcha',
  });
  await post('/api/code/memory', {
    insight: 'unrelated thought about tea', tag: 'discovery',
  });
  const q = await get('/api/code/memory?q=production+tree+deploy');
  const insights = q.body.memories.map((m) => m.insight);
  assert.ok(insights[0].includes('production tree blocks'),
    `expected the strong match first, got: ${insights[0]}`);
  assert.ok(!insights.some((i) => i.includes('tea')),
    'a zero-overlap record must not be returned for a query');
});

test('an empty query returns the most recent memories', async () => {
  const q = await get('/api/code/memory?limit=3');
  assert.equal(q.status, 200);
  assert.equal(q.body.memories.length, 3);
  assert.equal(q.body.memories[0].score, 0);
  // newest first
  const ids = q.body.memories.map((m) => m.id);
  assert.deepEqual(ids, [...ids].sort((a, b) => b - a));
});

test('validation refuses what the CLI itself refuses', async () => {
  const tooLong = await post('/api/code/memory', {
    insight: 'x'.repeat(501), tag: 'gotcha',
  });
  assert.equal(tooLong.status, 400);
  assert.match(tooLong.body.error, /500/);

  const badTag = await post('/api/code/memory', {
    insight: 'a thing', tag: 'prophecy',
  });
  assert.equal(badTag.status, 400);
  assert.match(badTag.body.error, /gotcha/, 'the refusal names the tags');

  const noInsight = await post('/api/code/memory', { tag: 'gotcha' });
  assert.equal(noInsight.status, 400);

  const badAbout = await post('/api/code/memory', {
    insight: 'a thing', about: 'not-an-array',
  });
  assert.equal(badAbout.status, 400);
});

test('principal is COMPUTED — a body cannot forge attribution (law 1)',
  async () => {
    const r = await post('/api/code/memory', {
      insight: 'attribution attempt',
      principal: 'alice-visitor-id',
    }, { 'x-visitor-id': 'signed-visitor-bob' });
    assert.equal(r.status, 201);
    const stored = r.body.memory;
    assert.notEqual(stored.principal, 'alice-visitor-id',
      'a client-claimed principal must never be stored verbatim');
    // bob's digest: sha256("signed-visitor-bob")[:16]
    const expect = crypto.createHash('sha256')
      .update('signed-visitor-bob').digest('hex').slice(0, 16);
    assert.equal(stored.principal, expect,
      'the recorded principal must come from the request identity');
  });

test('control characters are stripped from stored text', async () => {
  const r = await post('/api/code/memory', {
    insight: 'smuggle' + ESC + '[31mred' + ESC + '[0m text here',
    tag: 'gotcha',
  });
  assert.equal(r.status, 201);
  assert.ok(!r.body.memory.insight.includes(ESC),
    'no terminal escapes may survive into a record that prints in a shell');
});

test('the store is a file on disk (restart survival, local-first)', async () => {
  const p = path.join(tmp, 'code-memory-hub.jsonl');
  assert.ok(fs.existsSync(p), 'the memory must persist without a database');
  const lines = fs.readFileSync(p, 'utf8').trim().split('\n');
  const last = JSON.parse(lines[lines.length - 1]);
  assert.ok(last.insight && last.id, 'every line is a parsed record');

  // A fresh instance (a gateway restart) reads the same records back.
  const fresh = new store.CodeMemory(p);
  assert.ok(fresh.stats().total >= lines.length - 1);
  const hit = fresh.search('attribution attempt');
  assert.equal(hit.length, 1, 'the restarted hub still knows');
});

// -- events -----------------------------------------------------------------

test('an event is stored and listable (the second 404 is gone)', async () => {
  const r = await post('/api/code/events', {
    kind: 'pushed', branch: 'ai/code-store', task: 'the memory lands',
    files: ['api/lib/code-store.js'], node: 'bee-a',
  });
  assert.equal(r.status, 201);
  assert.equal(r.body.ok, true);
  assert.equal(r.body.event.kind, 'pushed');

  const q = await get('/api/code/events?kind=pushed');
  assert.equal(q.status, 200);
  assert.equal(q.body.hub, 'code-events-v0');
  assert.ok(q.body.events.some((e) => e.task === 'the memory lands'));
});

test('event kinds are a closed vocabulary', async () => {
  const r = await post('/api/code/events', { kind: 'vibed' });
  assert.equal(r.status, 400);
  assert.match(r.body.error, /task_started/, 'the refusal names the kinds');
});

test('event search scores task/note/files like the CLI does', async () => {
  await post('/api/code/events', {
    kind: 'discovered', task: 'migration 042 collided with another session',
    note: 'renumber before landing',
  });
  const q = await get('/api/code/events?q=migration+renumber');
  assert.ok(q.body.count >= 1);
  assert.ok(q.body.events[0].score > 0);
});

test('event filters: kind, node, branch', async () => {
  await post('/api/code/events', {
    kind: 'tests_run', task: 'gate green', node: 'bee-b', branch: 'feat/x',
  });
  const byNode = await get('/api/code/events?node=bee-b');
  assert.ok(byNode.body.events.every((e) => e.node === 'bee-b'));
  const byBranch = await get('/api/code/events?branch=feat%2Fx');
  assert.ok(byBranch.body.events.every((e) => e.branch === 'feat/x'));
});

test('event validation: files caps and type checks', async () => {
  const badFiles = await post('/api/code/events', {
    kind: 'pushed', files: 'api/server.js',
  });
  assert.equal(badFiles.status, 400);

  const tooMany = await post('/api/code/events', {
    kind: 'pushed', files: Array.from({ length: 51 }, (_, i) => `f${i}.js`),
  });
  assert.equal(tooMany.status, 400);
  assert.match(tooMany.body.error, /50/);
});

// -- stats ------------------------------------------------------------------

test('stats report both stores honestly', async () => {
  const m = await get('/api/code/memory/stats');
  assert.equal(m.status, 200);
  assert.ok(m.body.total > 0);
  assert.ok(m.body.by_tag.gotcha >= 1);

  const e = await get('/api/code/events/stats');
  assert.equal(e.status, 200);
  assert.ok(e.body.total > 0);
  assert.ok(e.body.by_kind.pushed >= 1);
});
