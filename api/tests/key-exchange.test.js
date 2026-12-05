// api/tests/key-exchange.test.js — C2's missing half: X25519.
//
// WHY: job-envelope.js SIGNs (Ed25519) — it proves who wrote a manifest.
// That is authentication, not confidentiality. Two peers who have proved who
// they are still had no shared secret, so every session key was handed over
// in the clear. X25519 fixes that: each side contributes half.
//
// The laws tested here are the ones that fail SILENTLY if you get them
// wrong — a session that encrypts to the wrong key looks exactly like a
// session that works, right up until the first message fails to decrypt.

const { test } = require('node:test');
const assert = require('node:assert/strict');

const kx = require('../lib/crypto/key-exchange');

const pair = () => kx.generateKeyPair();

test('X1: only 32-byte public halves exist on the wire', () => {
  const a = pair();
  assert.equal(a.publicKey.length, 32, 'public key is 32 raw bytes');
  assert.equal(a.privateKey.length, 32, 'private half is 32 bytes in memory');
  // The private half must never be what we hand over — the public half is
  // the ONLY thing establish() is given on the far side.
  assert.equal(kx.KEY_BYTES, 32);
});

test('X2: both sides derive the SAME secret, and it is never transmitted', () => {
  const a = pair(), b = pair();
  const s1 = kx.agree(a.privateKey, b.publicKey);
  const s2 = kx.agree(b.privateKey, a.publicKey);
  assert.equal(Buffer.compare(s1, s2), 0,
    'ECDH must be symmetric — otherwise the two sides cannot talk at all');
  assert.equal(s1.length, 32);
});

test('X3: direction keys line up ACROSS sides, and differ on one side', () => {
  const a = pair(), b = pair();
  // the initiator flips, the responder does not — that is the whole fix
  const sA = kx.establish(a.privateKey, b.publicKey, { sessionId: 's1', initiator: true });
  const sB = kx.establish(b.privateKey, a.publicKey, { sessionId: 's1', initiator: false });
  assert.equal(Buffer.compare(sA.send, sB.recv), 0,
    'A must encrypt with the key B decrypts with — a mismatch is invisible until traffic fails');
  assert.equal(Buffer.compare(sA.recv, sB.send), 0);
  assert.notEqual(Buffer.compare(sA.send, sA.recv), 0,
    'one direction must not reuse the other direction key');
});

test('X3: two sessions with the same peers get different keys', () => {
  const a = pair(), b = pair();
  const s1 = kx.establish(a.privateKey, b.publicKey, { sessionId: 'one', initiator: true });
  const s2 = kx.establish(a.privateKey, b.publicKey, { sessionId: 'two', initiator: true });
  assert.notEqual(Buffer.compare(s1.send, s2.send), 0,
    'a session id must separate keys, or one captured session opens another');
});

test('seal/open round-trips, and a wrong key is a refusal', () => {
  const a = pair(), b = pair();
  const sA = kx.establish(a.privateKey, b.publicKey, { sessionId: 's1', initiator: true });
  const sB = kx.establish(b.privateKey, a.publicKey, { sessionId: 's1', initiator: false });

  const box = kx.seal(sA.send, 'the acquisition plan', 's1');
  assert.equal(kx.open(sB.recv, box, 's1'), 'the acquisition plan');

  const c = pair();
  const sC = kx.establish(c.privateKey, b.publicKey, { sessionId: 's1', initiator: true });
  assert.throws(() => kx.open(sC.recv, box, 's1'),
    (e) => e.code === 'KEY_EXCHANGE_REFUSED',
    'a key from a different session must not decrypt this');
});

test('X4: tampering is a refusal, not garbage plaintext', () => {
  const a = pair(), b = pair();
  const sA = kx.establish(a.privateKey, b.publicKey, { sessionId: 's1', initiator: true });
  const sB = kx.establish(b.privateKey, a.publicKey, { sessionId: 's1', initiator: false });
  const box = kx.seal(sA.send, 'harmless', 's1');

  const raw = Buffer.from(box.ct, 'base64');
  raw[0] ^= 0xff;
  assert.throws(() => kx.open(sB.recv, { ...box, ct: raw.toString('base64') }, 's1'),
    (e) => e.code === 'KEY_EXCHANGE_REFUSED',
    'GCM must reject a modified body — returning plaintext would hide tampering');

  // AAD binds the ciphertext to its session: the same box under another
  // session id must not open.
  assert.throws(() => kx.open(sB.recv, box, 'other-session'),
    (e) => e.code === 'KEY_EXCHANGE_REFUSED',
    'the session id must be authenticated, not merely carried');
});

test('X4: an unusable peer key is refused, never accepted', () => {
  const a = pair();
  // The classic low-order point: an all-zero public key. OpenSSL refuses it;
  // we must surface that as a REFUSAL rather than letting it through.
  assert.throws(() => kx.agree(a.privateKey, Buffer.alloc(32)),
    (e) => e.code === 'KEY_EXCHANGE_REFUSED',
    'an all-zero peer key must never be accepted');
  // and a wrong length is refused before any crypto runs
  assert.throws(() => kx.agree(a.privateKey, Buffer.alloc(10)),
    (e) => e.code === 'KEY_EXCHANGE_REFUSED');
  assert.throws(() => kx.agree(a.privateKey, 'not-a-key'),
    (e) => e.code === 'KEY_EXCHANGE_REFUSED');
});

test('the DER wrapping round-trips the exact bytes (encoding, not crypto)', () => {
  const a = pair();
  const pub = kx.toPublic(a.publicKey);
  const priv = kx.toPrivate(a.privateKey);
  assert.equal(Buffer.compare(
    Buffer.from(pub.export({ format: 'jwk' }).x, 'base64url'), a.publicKey), 0,
    'the public half must survive the wire format unchanged');
  assert.equal(Buffer.compare(
    Buffer.from(priv.export({ format: 'jwk' }).d, 'base64url'), a.privateKey), 0,
    'the private half must survive the local format unchanged');
});

test('malformed input is a refusal, never a crash', () => {
  for (const bad of [null, undefined, {}, 'x', 42]) {
    assert.throws(() => kx.agree(bad, pair().publicKey),
      (e) => e.code === 'KEY_EXCHANGE_REFUSED');
    assert.throws(() => kx.seal(bad, 'x'), (e) => e.code === 'KEY_EXCHANGE_REFUSED');
  }
  assert.throws(() => kx.open(null, {}), (e) => e.code === 'KEY_EXCHANGE_REFUSED');
});
