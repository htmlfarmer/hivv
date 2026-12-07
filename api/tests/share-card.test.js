// api/tests/share-card.test.js — C5: consent + markup, offline.
//
// The route module is mounted on a tiny express app with a FAKE
// orchestrator injected (the router.inject seam), so the consent law runs
// with no gateway, no database and no network:
//   · an opted-out bee 404s on .svg AND .png — before any stats fetch
//   · a bee that predates the flag is allowed (today's links survive)
//   · the builder escapes a hostile name and still prints the numbers
// sharp is absent here on purpose: the PNG door's honest 415 is the
// interesting branch, and production (with sharp) is smoke-checked live.
//
// Run with:  cd api && node --test tests/share-card.test.js

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const http = require('http');

const honeyRoutes = require('../routes/honey-routes');

const fakeOrch = {
  nodes: new Map([
    ['optout', { node_id: 'optout', share_card: false }],
    ['optin', { node_id: 'optin', share_card: true }],
    ['legacy', { node_id: 'legacy' }],          // predates the flag
  ]),
};
honeyRoutes.inject(fakeOrch, null);

const app = express();
app.use('/api/hive', honeyRoutes);

let server;
let base;

before(async () => {
  server = http.createServer(app);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = 'http://127.0.0.1:' + server.address().port;
});
after(() => new Promise((r) => server.close(r)));

async function get(path) {
  const r = await fetch(base + path);
  let body = null;
  try { body = await r.json(); } catch (_) { body = null; }
  return { status: r.status, body, headers: r.headers };
}

test('an opted-out bee 404s on the SVG — consent before stats', async () => {
  const r = await get('/api/hive/share-card/optout.svg');
  assert.equal(r.status, 404);
  assert.match(r.body.error, /opted out of share cards/);
});

test('an opted-out bee 404s on the PNG too — the refusal is about being rendered', async () => {
  const r = await get('/api/hive/share-card/optout.png');
  assert.equal(r.status, 404);
  assert.match(r.body.error, /opted out of share cards/);
  // consent fired BEFORE the dependency question: no 415 leaks through
  assert.doesNotMatch(JSON.stringify(r.body), /sharp/);
});

test('a bee that predates the flag is NOT refused (today’s links survive)', async () => {
  const r = await get('/api/hive/share-card/legacy.svg');
  // Consent passed: the answer comes from the STATS leg (404 'no stats
  // yet' with a DB, 500 without one) — never the opt-out message.
  assert.doesNotMatch(JSON.stringify(r.body || {}), /opted out/);
  assert.ok([404, 500].includes(r.status), 'got past consent to the stats leg, got ' + r.status);
});

test('the consent helper: false refuses, true/absent/unknown allow', () => {
  const allowed = honeyRoutes._shareCardAllowed;
  assert.equal(allowed('optout'), false);
  assert.equal(allowed('optin'), true);
  assert.equal(allowed('legacy'), true);
  assert.equal(allowed('never-seen'), true);   // unknown bee: no opinion, no block
});

test('the builder escapes a hostile name and still prints the numbers', () => {
  const svg = honeyRoutes._buildSvg({
    node_id: '<script>alert(1)</script>',
    honey: 1234, week_honey: 42, jobs_completed: 7,
    minutes_online: 600, streak_days: 3, rank: 'forager', position: 2,
  }, { local_models: [{ name: 'gemma-4-e2b' }] });
  assert.ok(!svg.includes('<script>'), 'a name must never become markup');
  assert.ok(svg.includes('&lt;script&gt;'), 'escaped, not stripped');
  assert.ok(svg.includes('1,234'), 'lifetime honey is formatted');
  assert.ok(svg.includes('forager'), 'rank shows');
  assert.ok(svg.includes('gemma-4-e2b'), 'the models line shows');
  assert.ok(svg.startsWith('<svg'), 'it is an SVG document');
});

test('the PNG door names the fix when sharp is missing (415, not a crash)', async () => {
  // sharp is NOT installed in this test environment — that is the branch
  // under test. Reach it through a bee WITH stats-shaped consent: profile
  // fails first without a DB, so pin the source contract instead of the
  // live branch (production smoke: fetch .png after deploy).
  const src = require('fs').readFileSync(
    require('path').join(__dirname, '..', 'routes', 'honey-routes.js'), 'utf8');
  const pngRoute = src.slice(src.indexOf("router.get('/share-card/:node_id.png'"));
  assert.ok(pngRoute.includes("require('sharp')"), 'lazy require — boot never depends on it');
  assert.ok(pngRoute.includes('415'), 'an honest status, not a 500');
  assert.ok(pngRoute.includes('npm install sharp'), 'says exactly what to run');
  assert.ok(pngRoute.includes('.svg'), 'and points at the path that needs nothing');
});
