// api/tests/secret-store.test.js — C2 secure secret storage.
//
// WHY: keys were a raw 0600 file with no way to say where they ACTUALLY
// live. The danger isn't the file (0600 is a fine floor) — it's a status
// that CLAIMS a keyring while the bytes sit in a file. S1 pins that lie
// out of existence. The runner seam means these tests exercise the real
// detection/fallback code with a fake CLI — no keyring in CI (same shape
// as system-metrics getGpu seam).

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const store = require('../lib/crypto/secret-store');

function tmpFile() {
  return path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'hivv-ss-')), 'secrets.json');
}

// A fake keyring CLI world. The mode decides what the fake secret-tool does:
//   ok      — store/lookup/clear succeed (state kept in a Map)
//   refuse  — store exits 1 (keyring full / locked policy)
//   crash   — the call throws (CLI missing mid-run, DBus down)
//   absent  — command -v fails (no keyring installed at all)
function fakeRunner(mode, state = new Map()) {
  return (cmd, args, stdin) => {
    const joined = args.join(' ');
    if (joined.includes('command -v')) {
      return mode === 'absent'
        ? { code: 1, stdout: '', stderr: '' }
        : { code: 0, stdout: '/usr/bin/' + cmd, stderr: '' };
    }
    if (mode === 'crash') throw new Error('DBus down');
    if (args[0] === 'store') {
      if (mode === 'refuse') return { code: 1, stdout: '', stderr: 'cannot lock' };
      state.set(args[args.indexOf('name') + 1], stdin);
      return { code: 0, stdout: '', stderr: '' };
    }
    if (args[0] === 'lookup') {
      const k = args[args.indexOf('name') + 1];
      return state.has(k)
        ? { code: 0, stdout: state.get(k), stderr: '' }
        : { code: 1, stdout: '', stderr: '' };
    }
    if (args[0] === 'clear') {
      state.delete(args[args.indexOf('name') + 1]);
      return { code: 0, stdout: '', stderr: '' };
    }
    return { code: 0, stdout: '', stderr: '' };
  };
}
test('S1: which() reports the file floor and says WHY (no keyring on PATH)', () => {
  const w = store.which({ runner: fakeRunner('absent') });
  assert.equal(w.backend, 'file');
  assert.equal(w.cli, null);
  assert.match(w.reason, /no keyring CLI on PATH/);
  assert.ok(w.file.endsWith('secrets.json'), 'the report names the file location');
});

test('S1: a healthy keyring is detected and named', () => {
  const w = store.which({ runner: fakeRunner('ok') });
  assert.equal(w.backend, 'keyring');
  assert.equal(w.cli, 'secret-tool');
  assert.match(w.reason, /detected/);
});

test('S1: HIVV_SECRET_STORE=keyring with NO CLI refuses to pretend', () => {
  const prev = process.env.HIVV_SECRET_STORE;
  process.env.HIVV_SECRET_STORE = 'keyring';
  try {
    const w = store.which({ runner: fakeRunner('absent') });
    assert.equal(w.backend, 'file', 'cannot be keyring without a keyring');
    assert.match(w.reason, /no keyring CLI found/,
      'the reason must name the missing CLI: ' + w.reason);
  } finally {
    if (prev === undefined) delete process.env.HIVV_SECRET_STORE;
    else process.env.HIVV_SECRET_STORE = prev;
  }
});

test('S1: HIVV_SECRET_STORE=file is the operator floor, honoured over detection', () => {
  const prev = process.env.HIVV_SECRET_STORE;
  process.env.HIVV_SECRET_STORE = 'file';
  try {
    const w = store.which({ runner: fakeRunner('ok') });
    assert.equal(w.backend, 'file', 'operator chose the floor even though a keyring exists');
    assert.match(w.reason, /operator chose/);
  } finally {
    if (prev === undefined) delete process.env.HIVV_SECRET_STORE;
    else process.env.HIVV_SECRET_STORE = prev;
  }
});

test('round trip through a HEALTHY keyring — value never lands in the file', async () => {
  const file = tmpFile();
  const runner = fakeRunner('ok');
  const r = await store.put('identity-seed', 's3cret-value', { runner, file });
  assert.equal(r.backend, 'keyring');
  assert.equal(r.fallback, undefined, 'no fallback happened, none reported');
  assert.equal(await store.get('identity-seed', { runner, file }), 's3cret-value');
  const raw = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
  assert.ok(!raw.includes('s3cret-value'),
    'the value must not be in the file when the keyring took it');
  const m = store.meta({ file });
  assert.equal(m['identity-seed'].backend, 'keyring');
});

test('S1: a REFUSED keyring write falls back to the file AND RECORDS the reason', async () => {
  const file = tmpFile();
  const runner = fakeRunner('refuse');
  const r = await store.put('identity-seed', 's3cret-value', { runner, file });
  assert.equal(r.backend, 'file', 'floor took it');
  assert.match(r.fallback, /keyring write refused .* fell back to file floor/);
  assert.equal(await store.get('identity-seed', { runner, file }), 's3cret-value',
    'the fallback is usable — the secret is not lost');
  const m = store.meta({ file });
  assert.equal(m['identity-seed'].backend, 'file');
  assert.match(m['identity-seed'].fallback, /refused/,
    'the PER-KEY record carries the fallback reason');
});

test('S1: a CRASHING keyring (DBus down) falls back the same way — never throws', async () => {
  const file = tmpFile();
  const runner = fakeRunner('crash');
  const r = await store.put('k', 'v', { runner, file });
  assert.equal(r.backend, 'file');
  assert.match(r.fallback, /keyring error: DBus down/);
  assert.equal(await store.get('k', { runner, file }), 'v');
});
test('S4: no secret ever appears in which(), meta(), or an error message', async () => {
  const file = tmpFile();
  const VALUE = 'hunter2-HUNTER2-unique-42';
  await store.put('leaky', VALUE, { runner: fakeRunner('refuse'), file });
  const report = JSON.stringify(store.which({ runner: fakeRunner('absent') }))
    + JSON.stringify(store.meta({ file }));
  assert.ok(!report.includes(VALUE), 'reports carry backends and reasons, never values');
  await assert.rejects(
    store.put('', VALUE, { file }),
    (e) => { assert.ok(!e.message.includes(VALUE)); return true; },
    'even an error about bad input must not echo the secret');
  await assert.rejects(
    store.put('x', '', { file }),
    (e) => { assert.ok(!e.message.includes(VALUE)); return true; });
});

test('S3: the file floor is 0600 and ATOMIC (temp + rename)', async () => {
  const file = tmpFile();
  await store.put('floor-key', 'v', { runner: fakeRunner('absent'), file });
  const st = fs.statSync(file);
  assert.equal(st.mode & 0o777, 0o600, 'file floor must be 0600');
  const leftovers = fs.readdirSync(path.dirname(file)).filter((f) => f.includes('.tmp-'));
  assert.deepEqual(leftovers, [], 'atomic write leaves no temp files behind');
});

test('del() clears BOTH stores — a half-deleted secret is not deleted', async () => {
  const file = tmpFile();
  const state = new Map();
  const runner = fakeRunner('ok', state);
  await store.put('both', 'v', { runner, file });
  assert.equal(state.has('both'), true, 'keyring half holds it');
  const r = await store.del('both', { runner, file });
  assert.equal(r.ok, true);
  assert.equal(state.has('both'), false, 'keyring half cleared');
  assert.equal(await store.get('both', { runner, file }), null, 'file half cleared too');
  assert.equal(store.meta({ file })['both'], undefined, 'provenance cleared with it');
});

test('get() on an absent name returns null — never a fake empty string', async () => {
  const file = tmpFile();
  assert.equal(await store.get('never-stored', { runner: fakeRunner('absent'), file }), null);
});

test('fallback value stays findable: keyring-miss falls through to the file', async () => {
  const file = tmpFile();
  // Write while keyring refuses (lands in file), then READ with a healthy
  // keyring that has never seen the key — the floor must still answer.
  await store.put('survivor', 'v1', { runner: fakeRunner('refuse'), file });
  const v = await store.get('survivor', { runner: fakeRunner('ok'), file });
  assert.equal(v, 'v1', 'a keyring miss must fall through to the floor, not return null');
});

test('S5: without any runner (real world), the box degrades to the file floor', async () => {
  // This box has no secret-tool — detection must say so rather than hang.
  const w = store.which();
  assert.ok(['file', 'keyring'].includes(w.backend));
  if (w.backend === 'file') assert.match(w.reason, /no keyring CLI|operator/);
  const file = tmpFile();
  const r = await store.put('real-world', 'v', { file });
  assert.equal(r.ok, true);
  assert.equal(await store.get('real-world', { file }), 'v');
  fs.rmSync(path.dirname(file), { recursive: true, force: true });
});
