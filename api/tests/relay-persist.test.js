// api/tests/relay-persist.test.js — B5/D6: in-flight relay jobs survive a
// gateway restart.
//
// The gap the backlog named: relay jobs lived in a Map, so a restart
// mid-job silently dropped work — indistinguishable from the bee ignoring
// it. The law now: QUEUED and RUNNING jobs are written to a JSON file
// (debounced, 0600) and restored at module init; finished jobs leave the
// file (history nobody can act on — and a completed test run must never
// seed the next boot with stale capacity).
//
// HIVV_RELAY_FILE points the store at a temp file BEFORE the module loads
// (it reads env at require), so this test never touches api/data/ — and a
// "restart" is a fresh require of the same module over the same file.
//
// Run with:  cd api && node --test tests/relay-persist.test.js

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'hivv-relay-persist-'));
const RELAY_FILE = path.join(TMP, 'relay.json');
process.env.HIVV_RELAY_FILE = RELAY_FILE;

const relay = require('../lib/relay');

const ORCH = {
  nodes: new Map([['bee1', { node_id: 'bee1', status: 'online' }]]),
  enqueueInbox() { /* accepted */ },
};

function restart() {
  delete require.cache[require.resolve('../lib/relay')];
  return require('../lib/relay');
}

test('an in-flight job is written to disk and comes back after a restart', async () => {
  relay.setOrchestrator(ORCH);
  const created = relay.createJob({
    nodeId: 'bee1',
    request: { messages: [{ role: 'user', content: 'hi' }] },
  });
  assert.ok(created.job, 'create failed: ' + (created.error || ''));

  await new Promise((r) => setTimeout(r, 400));      // 250ms debounce + margin
  const onDisk = JSON.parse(fs.readFileSync(RELAY_FILE, 'utf8'));
  assert.equal(onDisk.jobs.length, 1, 'the in-flight job must be on disk');
  assert.equal(onDisk.jobs[0].id, created.job.id);
  assert.equal(fs.statSync(RELAY_FILE).mode & 0o777, 0o600,
    'the file carries the per-job secret — owner-only');

  // ── the restart ──
  const relay2 = restart();
  const back = relay2.getJob(created.job.id);
  assert.ok(back, 'the job must be findable after a restart');
  assert.ok(['queued', 'running'].includes(back.status),
    'still in-flight, got ' + back.status);

  // finish it in the "new process" — the file must drain to empty
  const done = relay2.completeJob(created.job.id, {
    secret: created.job.secret, result: { content: 'pong' },
  });
  assert.ok(!done.error, 'complete after restart failed: ' + (done.error || ''));
  await new Promise((r) => setTimeout(r, 400));
  const drained = JSON.parse(fs.readFileSync(RELAY_FILE, 'utf8'));
  assert.equal(drained.jobs.length, 0,
    'finished jobs leave the file — only in-flight work is persisted');
});

test('an expired job is not resurrected; a fresh one is', () => {
  fs.writeFileSync(RELAY_FILE, JSON.stringify({ jobs: [
    { id: 'stale', status: 'queued', node_id: 'bee1', created_at: 1,
      expires_at: Date.now() - 1000,
      request: { messages: [{ role: 'user', content: 'old' }] } },
    { id: 'fresh', status: 'running', node_id: 'bee1', created_at: Date.now(),
      expires_at: Date.now() + 60000,
      request: { messages: [{ role: 'user', content: 'new' }] } },
  ] }));
  const r = restart();
  assert.equal(r.getJob('stale'), null, 'TTL ran while we were down');
  const fresh = r.getJob('fresh');
  assert.ok(fresh, 'an in-flight job inside its TTL must restore');
  assert.equal(fresh.status, 'running');
  // leave the file empty for any later run
  fs.writeFileSync(RELAY_FILE, JSON.stringify({ jobs: [] }));
});
