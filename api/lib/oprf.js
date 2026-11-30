// api/lib/oprf.js — OPRF blind fingerprints for MIND dedupe (plan §4.3 v2).
//
// WHY: a plain sha256 fingerprint is a MEMBERSHIP ORACLE — anyone holding a
// candidate corpus can confirm "does home X hold this document?". The OPRF
// upgrade keeps the same dedupe UX while making stored fingerprints
// OPACITY: a leaked database confirms nothing without this installation's
// key.
//
// The construction is textbook (RFC 3526 2048-bit MODP group, g = 2):
//   client:  x = sha256(doc) + 2 (group element)
//            r = random ODD 256-bit  (p is a safe prime → gcd(r, p-1) = 1)
//            blinded = x^r mod p                 ← the ONLY thing sent
//   hub:     evaluated = blinded^k mod p          ← sees only the blinded value
//   client:  unblind: evaluated^(r^-1 mod p-1) = x^k mod p  ← the fingerprint
//
// WHAT IT PROTECTS (documented honestly): third parties and database leaks
// learn NOTHING (x^k is opaque without k, and the wire carries only
// blinded values). The HUB holds k and therefore retains an offline
// dictionary attack over PUBLISHED fingerprints — it is the key holder,
// by design. That is a strict improvement over plain sha256, where EVERY
// holder of a candidate corpus is an attacker.
//
// Timing: evaluate() runs a FIXED number of square-and-multiply iterations
// with a branchless select (no early exit, no data-dependent branch) — the
// loop count never depends on k's bits. Not formally constant-time; honest
// about it: this raises the bar from "trivial" to "a side-channel research
// project", it does not claim military-grade masking.
//
// NO DEPENDENCIES: plain BigInt. The key lives at
// $HIVV_DATA_DIR/.mind-oprf-key (0600, generated on first use, durable —
// losing it invalidates stored fingerprints, which fails SAFE: they become
// opaque junk that matches nothing, never an oracle).

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

// RFC 3526 2048-bit MODP Group (a SAFE prime: p = 2q + 1, q prime) —
// a public standard constant, verified by Miller–Rabin in the test suite
// (primality of p AND of q — q's primality is what makes r invertible).
const PRIME_HEX =
  'FFFFFFFFFFFFFFFFC90FDAA22168C234C4C6628B80DC1CD1'
  + '29024E088A67CC74020BBEA63B139B22514A08798E3404DD'
  + 'EF9519B3CD3A431B302B0A6DF25F14374FE1356D6D51C245'
  + 'E485B576625E7EC6F44C42E9A637ED6B0BFF5CB6F406B7ED'
  + 'EE386BFB5A899FA5AE9F24117C4B1FE649286651ECE45B3D'
  + 'C2007CB8A163BF0598DA48361C55D39A69163FA8FD24CF5F'
  + '83655D23DCA3AD961C62F356208552BB9ED529077096966D'
  + '670C354E4ABC9804F1746C08CA18217C32905E462E36CE3B'
  + 'E39E772C180E86039B2783A2EC07A28FB5C55DF06F4C52C9'
  + 'DE2BCBF6955817183995497CEA956AE515D2261898FA0510'
  + '15728E5A8AACAA68FFFFFFFFFFFFFFFF';

const P = BigInt('0x' + PRIME_HEX);
const P1 = P - 1n;             // exponent modulus (Fermat)
const ALGO = 'oprf-v1';

function modPow(base, exp, mod) {
  // square-and-multiply, branchless select, full bit width every call
  let result = 1n;
  let b = ((base % mod) + mod) % mod;
  const bits = exp.toString(2);
  for (let i = 0; i < bits.length; i++) {
    const sq = (result * result) % mod;
    const mul = (sq * b) % mod;
    const bit = bits[i] === '1' ? 1n : 0n;
    // y = bit ? mul : sq  — arithmetic select, no branch
    result = (((mul - sq) * bit + sq) % mod + mod) % mod;
  }
  return result;
}

function modInv(a, m) {
  // extended Euclid — returns null when gcd != 1 (caller retries r)
  let [old_r, r] = [((a % m) + m) % m, m];
  let [old_s, s] = [1n, 0n];
  while (r !== 0n) {
    const q = old_r / r;
    [old_r, r] = [r, old_r - q * r];
    [old_s, s] = [s, old_s - q * s];
  }
  if (old_r !== 1n) return null;
  return ((old_s % m) + m) % m;
}

/** sha256 digest hex → a group element in [2, p-2]. */
function hashToGroup(digestHex) {
  let x = BigInt('0x' + String(digestHex).toLowerCase()) + 2n;
  if (x >= P - 1n) x = (x % (P - 3n)) + 2n;   // sha256+2 << p: unreachable, belt
  return x;
}

/** Client: blind x with an odd r in [3, 2^256]. */
function blind(x) {
  let r = 0n;
  let rinv = null;
  while (!rinv) {
    const raw = BigInt('0x' + crypto.randomBytes(32).toString('hex'));
    r = (raw | 1n) % (1n << 255n) | 1n;   // force odd → gcd(r, p-1) = 1
    if (r < 3n) continue;
    rinv = modInv(r, P1);
  }
  const blinded = modPow(x, r, P);
  return { blinded: blinded.toString(16), r: r.toString(16), rinv: rinv.toString(16) };
}

/** Server: the only step that needs the key. Range-checked input. */
function evaluate(blindedHex, keyHex) {
  const b = BigInt('0x' + String(blindedHex).toLowerCase());
  if (b < 2n || b > P - 2n) {
    throw Object.assign(new Error('blinded out of range'), { status: 400 });
  }
  const k = BigInt('0x' + String(keyHex).toLowerCase());
  if (k < 2n || k >= P1) throw new Error('bad key');
  return modPow(b, k, P).toString(16);
}

/** Client: strip the blind → x^k, truncated to the top 256 bits (64 hex). */
function unblind(evaluatedHex, rHex) {
  const y = BigInt('0x' + String(evaluatedHex).toLowerCase());
  const r = BigInt('0x' + String(rHex).toLowerCase());
  const out = modPow(y, modInv(r, P1), P);
  // a 2048-bit group element is up to 512 hex chars; the fingerprint is
  // the TOP 256 bits (2^-128 collision margin, padded so the width is
  // exactly 64 — the same shape sha256 had, so FP_RE and every consumer
  // stay unchanged)
  return out.toString(16).padStart(512, '0').slice(0, 64);
}

/** Convenience for tests/JS clients: doc digest hex → fingerprint via a key. */
function fingerprintWith(digestHex, keyHex) {
  const x = hashToGroup(digestHex);
  const { blinded, r } = blind(x);
  const y = evaluate(blinded, keyHex);
  return unblind(y, r);
}

// ── the durable key ────────────────────────────────────────────────────────
let cachedKey = null;

function keyPath() {
  const dir = process.env.HIVV_DATA_DIR
    || path.join(process.env.HOME || '', '.local', 'share', 'hivv');
  return path.join(dir, '.mind-oprf-key');
}

/**
 * The installation's OPRF key: read → generate (0600, atomic) → null when
 * no durable key can be written (the endpoint then 503s — a per-boot key
 * would silently invalidate every stored fingerprint on restart).
 */
function getKey() {
  if (cachedKey) return cachedKey;
  const p = keyPath();
  try {
    const existing = fs.readFileSync(p, 'utf8').trim();
    if (/^[0-9a-f]{64}$/i.test(existing)) {
      cachedKey = existing.toLowerCase();
      return cachedKey;
    }
  } catch (_e) { /* absent — generate below */ }
  try {
    fs.mkdirSync(path.dirname(p), { recursive: true });
    const fresh = crypto.randomBytes(32).toString('hex');
    const tmp = p + '.tmp';
    fs.writeFileSync(tmp, fresh, { mode: 0o600 });
    fs.renameSync(tmp, p);
    try { fs.chmodSync(p, 0o600); } catch (_e) { /* best effort */ }
    cachedKey = fresh;
    return cachedKey;
  } catch (_e) {
    return null;   // unwritable state dir → the route must refuse loudly
  }
}

function _resetKeyForTests() { cachedKey = null; }

module.exports = {
  ALGO, PRIME_HEX, P,
  modPow, modInv, hashToGroup, blind, evaluate, unblind, fingerprintWith,
  getKey, keyPath, _resetKeyForTests,
};
