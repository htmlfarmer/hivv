// api/tests/trust-list.test.js — C6: the operator's own trust list.
//
// THE LAW being pinned (T1): this file decides WHERE work goes, never
// WHAT may happen. An allowlisted peer is still subject to policy.gate
// exactly as before the file existed — reputation is never security
// authorization, and the way that stays true is that policy.js never
// requires this module. That last claim is a SOURCE PIN: it is the one
// thing a unit test of this file cannot prove by itself.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const tl = require('../lib/trust-list');

function withTrustFile(contents, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hivv-trust-'));
  const prev = process.env.HIVV_DATA_DIR;
  process.env.HIVV_DATA_DIR = dir;
  if (contents !== null) fs.writeFileSync(path.join(dir, 'trust.json'), contents);
  try { return fn(dir); } finally {
    if (prev === undefined) delete process.env.HIVV_DATA_DIR;
    else process.env.HIVV_DATA_DIR = prev;
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// --- T2: fail-open, with a reason ----------------------------------------

test('T2: no file at all is an empty list, not an error', () => {
  withTrustFile(null, () => {
    const l = tl.load();
    assert.deepEqual(l.allow, []);
    assert.deepEqual(l.deny, []);
    assert.equal(l.reason, null, 'absent is not a fault');
  });
});

test('T2: malformed JSON is an EMPTY list with the reason, never a crash', () => {
  withTrustFile('{ not json', (dir) => {
    const l = tl.load();
    assert.deepEqual(l.allow, [], 'a typo must not deny/allow anything');
    assert.deepEqual(l.deny, []);
    assert.match(l.reason, /unreadable/, 'but it must SAY why');
    assert.equal(tl.isDenied('anyone'), false, 'fail-open, not deny-all');
  });
});

test('T2: wrong SHAPE is refused as a list, not silently emptied', () => {
  withTrustFile(JSON.stringify({ allow: 'node:x', deny: [] }), () => {
    const l = tl.load();
    assert.deepEqual(l.deny, []);
    assert.match(l.reason, /arrays/, 'a string where a list belongs must be named');
  });
});

// --- normalisation --------------------------------------------------------

test('ids are trimmed and lower-cased on both sides', () => {
  withTrustFile(JSON.stringify({ allow: ['  Node:Alpha  '], deny: ['NODE:BAD'] }), () => {
    assert.equal(tl.isAllowed('node:alpha'), true);
    assert.equal(tl.isAllowed('NODE:ALPHA'), true, 'comparison is case-insensitive');
    assert.equal(tl.isDenied('node:bad'), true);
    assert.equal(tl.isDenied('  node:bad '), true);
    assert.equal(tl.isAllowed('node:other'), false);
  });
});

// --- T5: a filter that would empty the list does not apply ---------------

test('T5: deny filters candidates, and never to zero', () => {
  const rows = [{ node_id: 'a' }, { node_id: 'b' }, { node_id: 'c' }];
  withTrustFile(JSON.stringify({ allow: [], deny: ['b'] }), () => {
    const out = tl.filterCandidates(rows);
    assert.deepEqual(out.map((r) => r.node_id), ['a', 'c'], 'the denied peer is out');
  });
  // deny EVERYTHING: routing to the worst bee beats routing to nobody
  withTrustFile(JSON.stringify({ allow: [], deny: ['a', 'b', 'c'] }), () => {
    const out = tl.filterCandidates(rows);
    assert.equal(out.length, 3, 'T5: a filter that would empty must not apply');
  });
  // no list: unchanged
  withTrustFile(null, () => {
    assert.equal(tl.filterCandidates(rows).length, 3);
  });
});

// --- T1: trust only, never authorization ---------------------------------

test('T1: policy.js never reads this module', () => {
  // The claim a unit test here cannot prove by itself: the door that
  // DECIDES what may happen must not consult the file that only ranks
  // where work goes. If this ever changes, reputation has become
  // authorization and every trust law in the repo is void.
  const src = fs.readFileSync(path.join(__dirname, '..', 'lib', 'policy.js'), 'utf8');
  assert.ok(!src.includes('trust-list'),
    'policy.js must never require trust-list — trust is not authorization');
  assert.ok(!src.includes('trust.json'),
    'policy.js must never read trust.json');
});

test('T1: the router wiring filters but never gates', () => {
  // Source pin, honestly labelled: this proves the deny filter is PLACED
  // in the routing path beside quarantine, and that it is a filter (it
  // reassigns targets) — not that a specific request was routed. The
  // behavioural claim needs a live router, which no unit here has.
  const src = fs.readFileSync(path.join(__dirname, '..', 'lib', 'router.js'), 'utf8');
  assert.ok(src.includes("require('./trust-list').filterCandidates"),
    'the deny list must be wired into the routing candidate filter');
  const i = src.indexOf('filterCandidates');
  const window = src.slice(Math.max(0, i - 600), i + 600);
  assert.ok(window.includes('fail-open'),
    'the wiring must keep the fail-open law next to it');
  assert.ok(window.includes('policy gate'),
    'the wiring must state that policy is untouched');
});

test('T1: an allowlisted peer still has no authority — guard only', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'lib', 'trust.js'), 'utf8');
  const i = src.indexOf('isAllowed');
  assert.ok(i > 0, 'trust.js must consult the allow list');
  const window = src.slice(Math.max(0, i - 400), i + 400);
  assert.ok(window.includes('never authorization') || window.includes('not authorization'),
    'the allow override must say what it does NOT grant');
  // and the override returns BASE (no demotion), not a boosted score
  assert.ok(/if \(require\('\.\/trust-list'\)\.isAllowed\(nodeId\)\) return base/.test(src),
    'the allow list may only cancel a demotion — it must return base, never a bonus');
});
