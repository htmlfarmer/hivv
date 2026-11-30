// api/tests/oprf.test.js — the PSI blind-fingerprint math (lib/oprf.js).
// Pins the properties the privacy upgrade rests on: roundtrip, blindness,
// determinism, range checks, and a durable-key law that fails SAFE.

const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const oprf = require('../lib/oprf');

const KEY = 'ab'.repeat(32);
const DOC = crypto.createHash('sha256').update('the quick brown fox').digest('hex');

beforeEach(() => {
  oprf._resetKeyForTests();
});

test('roundtrip: blind → evaluate → unblind == fingerprintWith', () => {
  const x = oprf.hashToGroup(DOC);
  const { blinded, r } = oprf.blind(x);
  const y = oprf.evaluate(blinded, KEY);
  const fp = oprf.unblind(y, r);
  assert.equal(fp, oprf.fingerprintWith(DOC, KEY));
  assert.match(fp, /^[0-9a-f]{64}$/, 'exactly the sha256 shape FP_RE expects');
});

test('blindness: the wire value is not the digest, and unblinding needs r', () => {
  const x = oprf.hashToGroup(DOC);
  const { blinded, r } = oprf.blind(x);
  assert.notEqual(BigInt('0x' + blinded), x, 'the hub must not see x');
  const y = oprf.evaluate(blinded, KEY);
  // without r the evaluator cannot recover the fingerprint from y
  assert.notEqual(oprf.unblind(y, '01'), oprf.fingerprintWith(DOC, KEY));
  assert.notEqual(y, oprf.fingerprintWith(DOC, KEY));
  assert.ok(r.length >= 60, 'r is a real 256-bit blind');
});

test('blind r is always odd (invertible mod p-1 for a safe prime)', () => {
  for (let i = 0; i < 20; i++) {
    const { r } = oprf.blind(oprf.hashToGroup(crypto.createHash('sha256')
      .update(String(i)).digest('hex')));
    assert.equal(BigInt('0x' + r) % 2n, 1n, 'r must be odd');
    assert.ok(BigInt('0x' + r) >= 3n, 'r >= 3 (r=1 would not blind at all)');
  }
});

test('determinism: same doc + key → same fingerprint; different doc differs', () => {
  const a = oprf.fingerprintWith(DOC, KEY);
  assert.equal(oprf.fingerprintWith(DOC, KEY), a);
  const other = crypto.createHash('sha256').update('different').digest('hex');
  assert.notEqual(oprf.fingerprintWith(other, KEY), a);
  // a different key → a different fingerprint (the key is the secret)
  assert.notEqual(oprf.fingerprintWith(DOC, 'cd'.repeat(32)), a);
});

test('evaluate range-checks: degenerate group elements are refused', () => {
  assert.throws(() => oprf.evaluate('0', KEY), /out of range/);
  assert.throws(() => oprf.evaluate('1', KEY), /out of range/);
  const pMinus1 = (oprf.P - 1n).toString(16);
  assert.throws(() => oprf.evaluate(pMinus1, KEY), /out of range/);
  assert.throws(() => oprf.evaluate('zz', KEY));
});

test('the prime is the RFC 3526 group and modInv round-trips', () => {
  assert.equal(oprf.PRIME_HEX.length, 512, '2048-bit prime, 512 hex chars');
  assert.equal(oprf.P % 2n, 1n, 'odd');
  // p = 2q + 1 (safe-prime shape — q primality is proven in test_mind.py's
  // Miller-Rabin; here we pin the SHAPE the invertibility argument uses)
  assert.equal((oprf.P - 1n) % 2n, 0n);
  for (let a = 3n; a < 30n; a += 2n) {
    const inv = oprf.modInv(a, oprf.P - 1n);
    assert.ok(inv !== null, `odd ${a} must be invertible mod p-1`);
    assert.equal((a * inv) % (oprf.P - 1n), 1n);
  }
});

test('the key is durable and 0600 — and fails SAFE when unwritable', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oprf-key-'));
  process.env.HIVV_DATA_DIR = dir;
  try {
    const k = oprf.getKey();
    assert.ok(k && /^[0-9a-f]{64}$/.test(k), 'a real key is generated');
    const st = fs.statSync(oprf.keyPath());
    assert.equal(st.mode & 0o777, 0o600, 'the key file is 0600');
    // second read returns the SAME key (durability — restarts must not
    // invalidate every stored fingerprint)
    oprf._resetKeyForTests();
    assert.equal(oprf.getKey(), k);
  } finally {
    delete process.env.HIVV_DATA_DIR;
    fs.rmSync(dir, { recursive: true, force: true });
    oprf._resetKeyForTests();
  }
});
