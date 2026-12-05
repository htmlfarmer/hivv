// api/lib/crypto/key-exchange.js — X25519: the half C2 was missing.
//
// WHY A SEPARATE MODULE FROM THE ENVELOPE
// ───────────────────────────────────────
// job-envelope.js SIGNs things (Ed25519) — it proves WHO wrote a manifest.
// That is authentication, not confidentiality. Two peers that have proved
// who they are still have no shared secret to encrypt a channel with, so
// every session key had to be handed over in the clear or derived from
// something both sides already knew. X25519 fixes that: each side contributes
// half, and neither transmits its private half.
//
// THE ORDER MATTERS — this is an AUTHENTICATED exchange, not an anonymous one
// ────────────────────────────────────────────────────────────────────────
//   1. peer-authentication.js proves BOTH identities (mutual challenge/response)
//   2. only then do we exchange X25519 public keys, bound to those identities
//   3. only then is a shared secret derived
//
// Skipping step 1 gives a textbook MITM: an attacker simply sits in the
// middle, completes an exchange with each side, and holds both session keys.
// Ephemeral keys with no identity bound to them authenticate NOTHING — which
// is why Noise has a handshake pattern and not just a key agreement.
//
// THE LAWS
// ────────
//   X1  PRIVATE HALVES NEVER LEAVE. Only 32-byte public keys cross the wire.
//   X2  THE SHARED SECRET IS NEVER TRANSMITTED. Both sides compute it; it
//       exists only in memory, and only on the two machines that derived it.
//   X3  HKDF-SPREADS, DOES NOT REUSE. One ECDH result becomes distinct keys
//       per direction via HKDF-SHA-256 with different info labels, so a
//       compromised sender key cannot forge the other direction's traffic.
//   X4  FAIL CLOSED. A malformed key, a wrong length or an all-zero secret
//       is a REFUSAL — an all-zero shared secret means the peer sent garbage
//       (or a low-order point), and accepting it would encrypt to nothing.
//   X5  NO NEW DEPENDENCIES. Node's built-in crypto only: X25519, HKDF,
//       AES-256-GCM. No primitive is invented here — only DER/JWK wrapping,
//       which is encoding, not cryptography.

'use strict';

const crypto = require('crypto');

const KEY_BYTES = 32;
const IV_BYTES = 12;
const HKDF_SALT = Buffer.from('hivv-peer-session-v1', 'utf8');

class KeyExchangeError extends Error {
  constructor(message, detail) {
    super(message);
    this.name = 'KeyExchangeError';
    this.code = 'KEY_EXCHANGE_REFUSED';
    this.detail = detail || null;
  }
}

// ── raw ↔ KeyObject (encoding, not crypto — X5) ────────────────────────────
// Node wants a JWK or a DER wrapper; the wire carries the bare 32 bytes.
// base64url is what RFC 7518 specifies for OKP keys, so this is the standard
// representation, not a home-grown one.
function b64url(buf) {
  return Buffer.from(buf).toString('base64')
    .replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
}
function fromB64url(s) {
  const t = String(s).replace(/-/g, '+').replace(/_/g, '/');
  return Buffer.from(t + '='.repeat((4 - (t.length % 4)) % 4), 'base64');
}

// RFC 8410 DER prefixes for X25519 — pure ENCODING, not cryptography (X5).
// Node's createPrivateKey() rejects a bare {kty,crv,d} JWK on this runtime
// ("key.key must be ... Received undefined"), so the raw 32 bytes are wrapped
// in the standard SubjectPublicKeyInfo / PrivateKeyInfo envelope instead.
// Verified by round-trip: export(jwk).x/.d equals the bytes we wrapped.
const SPKI_PREFIX = Buffer.from('302a300506032b656e032100', 'hex');
const PKCS8_PREFIX = Buffer.from('302e020100300506032b656e04220420', 'hex');

function toPublic(raw) {
  const b = Buffer.isBuffer(raw) ? raw : fromB64url(raw);
  if (b.length !== KEY_BYTES) {
    throw new KeyExchangeError('X25519 public key must be 32 bytes', { got: b.length });
  }
  return crypto.createPublicKey({
    key: Buffer.concat([SPKI_PREFIX, b]), format: 'der', type: 'spki',
  });
}

function toPrivate(raw) {
  const b = Buffer.isBuffer(raw) ? raw : fromB64url(raw);
  if (b.length !== KEY_BYTES) {
    throw new KeyExchangeError('X25519 private key must be 32 bytes', { got: b.length });
  }
  return crypto.createPrivateKey({
    key: Buffer.concat([PKCS8_PREFIX, b]), format: 'der', type: 'pkcs8',
  });
}

/** Fresh keypair for ONE session. Callers discard both halves afterwards (X1). */
function generateKeyPair() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('x25519');
  return {
    publicKey: jwkX(publicKey),
    privateKey: jwkD(privateKey),
    publicKeyObject: publicKey,
    privateKeyObject: privateKey,
  };
}

function jwkX(keyObject) { return fromB64url(keyObject.export({ format: 'jwk' }).x); }
function jwkD(keyObject) { return fromB64url(keyObject.export({ format: 'jwk' }).d); }

/**
 * The agreement itself (X2): both sides compute the same secret from their
 * private half and the other's public half. Nothing is transmitted.
 *
 * @param {Buffer} myPrivateRaw   32 bytes, never leaves this process
 * @param {Buffer} theirPublicRaw 32 bytes, received from an ALREADY-AUTHENTICATED peer
 * @returns {Buffer} 32-byte shared secret
 */
function agree(myPrivateRaw, theirPublicRaw) {
  try {
    const shared = crypto.diffieHellman({
      privateKey: toPrivate(myPrivateRaw),
      publicKey: toPublic(theirPublicRaw),
    });
    const buf = Buffer.from(shared);
    if (buf.length !== KEY_BYTES) {
      throw new KeyExchangeError('shared secret is the wrong length', { got: buf.length });
    }
    // X4: an all-zero secret means the peer contributed nothing usable
    // (garbage key or a low-order point). Encrypting to it would be theatre.
    if (buf.every((b) => b === 0)) {
      throw new KeyExchangeError('shared secret is all zero — the peer key is unusable');
    }
    return buf;
  } catch (e) {
    if (e instanceof KeyExchangeError) throw e;
    throw new KeyExchangeError('key agreement failed: ' + e.message);
  }
}

/**
 * X3: spread one ECDH result into per-direction keys.
 * Different info labels ⇒ different keys, so a leaked sender key cannot
 * forge receiver-direction traffic (and vice versa).
 */
// X3, corrected: direction keys only line up if BOTH sides agree on which
// one is which. Absolute labels ("sender" / "receiver") made A.send and B.recv
// DIFFERENT keys — found by testing that A.send == B.recv, which failed. The
// fix is the standard role split: derive k1 and k2 from one secret, then let
// the INITIATOR use k1 outbound and k2 inbound, and the RESPONDER do the
// opposite. Same two keys, mirrored.
function deriveSessionKeys(sharedSecret, { sessionId = '', initiator = true } = {}) {
  if (!Buffer.isBuffer(sharedSecret) || sharedSecret.length !== KEY_BYTES) {
    throw new KeyExchangeError('shared secret must be 32 bytes');
  }
  const sid = Buffer.from(String(sessionId), 'utf8');
  const one = (info) => Buffer.from(
    crypto.hkdfSync('sha256', sharedSecret, HKDF_SALT, Buffer.concat([info, sid]), KEY_BYTES),
  );
  const k1 = one(Buffer.from('hivv-session-k1-v1', 'utf8'));
  const k2 = one(Buffer.from('hivv-session-k2-v1', 'utf8'));
  return initiator ? { send: k1, recv: k2 } : { send: k2, recv: k1 };
}

/**
 * Convenience: agree + derive, in the right order.
 * @param {object} opts { sessionId, initiator } — the RESPONDER must pass
 *   initiator:false or the two sides will not agree on direction.
 */
function establish(myPrivateRaw, theirPublicRaw, opts) {
  return deriveSessionKeys(agree(myPrivateRaw, theirPublicRaw), opts);
}

/**
 * Seal a message with a direction key. The tag makes tampering a REFUSAL
 * rather than silent corruption (the same property the job envelope relies on).
 */
function seal(key, plaintext, aad = null) {
  if (!Buffer.isBuffer(key) || key.length !== KEY_BYTES) {
    throw new KeyExchangeError('session key must be 32 bytes');
  }
  const iv = crypto.randomBytes(IV_BYTES);
  const c = crypto.createCipheriv('aes-256-gcm', key, iv);
  if (aad) c.setAAD(Buffer.from(String(aad), 'utf8'));
  const ct = Buffer.concat([c.update(Buffer.from(String(plaintext), 'utf8')), c.final()]);
  return {
    alg: 'aes-256-gcm',
    iv: iv.toString('base64'),
    tag: c.getAuthTag().toString('base64'),
    ct: ct.toString('base64'),
  };
}

function open(key, box, aad = null) {
  if (!box || box.alg !== 'aes-256-gcm') {
    throw new KeyExchangeError('unsupported algorithm');
  }
  if (!Buffer.isBuffer(key) || key.length !== KEY_BYTES) {
    throw new KeyExchangeError('session key must be 32 bytes');
  }
  try {
    const d = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(box.iv, 'base64'));
    if (aad) d.setAAD(Buffer.from(String(aad), 'utf8'));
    d.setAuthTag(Buffer.from(box.tag, 'base64'));
    const pt = Buffer.concat([d.update(Buffer.from(box.ct, 'base64')), d.final()]);
    return pt.toString('utf8');
  } catch (e) {
    throw new KeyExchangeError('decryption failed — wrong key or tampered payload', { cause: e.message });
  }
}

module.exports = {
  KEY_BYTES,
  KeyExchangeError,
  generateKeyPair,
  toPublic,
  toPrivate,
  agree,
  deriveSessionKeys,
  establish,
  seal,
  open,
};
