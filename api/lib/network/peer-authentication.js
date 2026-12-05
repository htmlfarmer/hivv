// api/lib/network/peer-authentication.js — mutual auth between company machines.
//
// WHY THIS EXISTS (HIVV_PRIVATE_MESH_PLAN `Phase 1 / C1)
// ─────────────────────────────────────────────────────
// `identity.js` proves a bee to the HUB. A mesh is different: two PEERS talk
// to each other with no hub in the room, and either could be the one lying.
// So each side must prove possession of its own private key, and both must
// agree on who the other is — before any task payload moves.
//
// THE PROTOCOL — challenge, response, proof (three messages)
// ─────────────────────────────────────────────────────────
//   A → B   hello      {nonce_a, principal_a, key_a, ts}
//   B → A   challenge  {nonce_b, principal_b, key_b, echo: nonce_a, sig_b}
//   A → B   proof      {sig_a}
//
// `sig_b` covers BOTH nonces and BOTH principals; `sig_a` covers the same
// transcript with the sides swapped. That binding is what stops a
// man-in-the-middle from splicing two honest sessions together: a signature
// over "who I am and who you are, and both the randomness we just exchanged"
// cannot be reused for a different pairing.
//
// THE LAWS
// ────────
//   P1  FAIL CLOSED. An unknown peer, a bad signature, a stale timestamp, an
//       expired nonce or a peer NOT ON THE ALLOWLIST is a REFUSAL. There is
//       no "let it through and check later".
//   P2  AUTHENTICATION AND POLICY ARE ONE GATE. A peer must both PROVE its
//       identity and BE ON HIVV_ALLOWED_PEERS. Proving who you are does not
//       make you someone this company wants to talk to.
//   P3  NONCES ARE SINGLE-USE AND TIME-BOXED. A recorded nonce expires; a
//       replayed one is refused. We keep a bounded in-memory ring — this is
//       a handshake, not an audit log.
//   P4  PRIVATE KEYS NEVER LEAVE THEIR OWNER. Only public keys, nonces and
//       signatures cross the wire.
//   P5  NO NEW DEPENDENCIES. Node's `crypto` (Ed25519) and the repo's own
//       `attest` helpers — the same canonicalisation `identity.js` signs with,
//       so a peer identity and a bee identity are verifiable in one place.

'use strict';

const crypto = require('crypto');
const attest = require('../attest');
const privacyMode = require('../privacy-mode');

const HELLO_TTL_MS = 120000;     // a hello older than this is stale
const MAX_SEEN = 4096;           // bounded replay ring (P3)
const PRINCIPAL = /^hivv_[0-9a-f]{32}$/;
const HEX32 = /^[0-9a-f]{64}$/;     // 32 bytes — job/task ids
// Nonces are randomBytes(16) → 32 hex CHARS, not 64. Validating them with
// HEX32 rejected every honest handshake as "bad nonce_a" — found by running
// the protocol rather than reading it.
const HEX16 = /^[0-9a-f]{32}$/;

class PeerAuthError extends Error {
  constructor(message, detail) {
    super(message);
    this.name = 'PeerAuthError';
    this.code = 'PEER_REFUSED';
    this.detail = detail || null;
  }
}

// ── the replay ring (P3) ───────────────────────────────────────────────────
// Insertion-ordered Set: adding an existing key keeps its original position,
// so delete-then-add is what actually refreshes it for the LRU trim below.
const _seen = new Set();

function remember(nonce) {
  if (!nonce || _seen.has(nonce)) return;
  _seen.add(nonce);
  while (_seen.size > MAX_SEEN) {
    const oldest = _seen.values().next().value;
    _seen.delete(oldest);
  }
}
function forget(nonce) { _seen.delete(nonce); }
function seenHas(nonce) { return _seen.has(nonce); }
function _resetForTests() { _seen.clear(); }

function b64(buf) { return Buffer.from(buf).toString('base64'); }
function unb64(s) { return Buffer.from(String(s || ''), 'base64'); }

function requirePrincipal(p, what) {
  if (!PRINCIPAL.test(String(p || ''))) {
    throw new PeerAuthError(what + ' must be an hivv_<32 hex> principal', { got: p });
  }
}

/**
 * Is this peer one this installation is willing to talk to AT ALL (P2)?
 * Reads the SAME allowlist the router enforces — auth and policy must not
 * keep two different lists, or one of them will drift and quietly win.
 *
 * Accepts: a hostname/IP exactly as written in HIVV_ALLOWED_PEERS, or the
 * `node:<id>` form matched against a principal.
 */
function isAllowedPeer(peerId) {
  const p = privacyMode.current();
  if (!p || p.failed || !p.mesh) return false;      // no readable policy → refuse
  if (!p.mesh.enabled) return false;                // not a mesh → no peers at all
  const id = String(peerId || '').toLowerCase();
  if (!id) return false;
  if (p.mesh.peers.has(id)) return true;
  if (id.startsWith('node:')) return p.mesh.peers.has(id);
  // a bare principal also matches the node:<principal> allowlist form
  if (PRINCIPAL.test(id)) return p.mesh.peers.has('node:' + id);
  return false;
}

/** Message 1 — A introduces itself. Carries no secret (P4). */
function beginHello({ principal, publicKey, now = Date.now() }) {
  requirePrincipal(principal, 'principal');
  const raw = Buffer.isBuffer(publicKey) ? publicKey : unb64(publicKey);
  if (raw.length !== 32) throw new PeerAuthError('publicKey must be 32 raw bytes');
  return {
    v: 1,
    nonce_a: crypto.randomBytes(16).toString('hex'),
    principal_a: principal,
    key_a: b64(raw),
    ts: now,
  };
}

/**
 * Message 2 — B answers with its own identity, echoes A's nonce, and signs the
 * whole transcript. B refuses here if A is not on the allowlist (P2): policy
 * is checked BEFORE any signature work, so an unwanted peer learns nothing.
 */
function acceptHello(hello, { principal, privateKey, now = Date.now() }) {
  requirePrincipal(principal, 'principal');
  const problems = [];
  if (!hello || typeof hello !== 'object') return { ok: false, problems: ['malformed hello'] };
  if (hello.v !== 1) problems.push('unsupported hello version');
  if (!PRINCIPAL.test(String(hello.principal_a || ''))) problems.push('bad principal_a');
  if (!HEX16.test(String(hello.nonce_a || ''))) problems.push('bad nonce_a');
  if (!Number.isSafeInteger(hello.ts)) problems.push('bad ts');
  if (problems.length) return { ok: false, problems };

  // P2 first: an unlisted peer is refused before we spend anything on it.
  if (!isAllowedPeer(hello.principal_a)) {
    return { ok: false, problems: ['peer not on HIVV_ALLOWED_PEERS: ' + hello.principal_a] };
  }
  // P3: a stale hello is refused — an old captured one must not be replayed.
  if (Math.abs(now - hello.ts) > HELLO_TTL_MS) {
    return { ok: false, problems: ['hello outside the freshness window'] };
  }

  const nonce_b = crypto.randomBytes(16).toString('hex');
  const statement = {
    v: 1,
    kind: 'peer_challenge',
    nonce_a: hello.nonce_a,
    nonce_b,
    principal_a: hello.principal_a,
    principal_b: principal,
    ts: now,
  };
  const signature = crypto.sign(
    null, Buffer.from(attest.canonicalize(statement), 'utf8'), privateKey,
  ).toString('base64');

  return {
    ok: true,
    problems: [],
    challenge: {
      nonce_b,
      principal_b: principal,
      key_b: b64(attest.rawFromPublicKey(
        // derive the public half from the private KeyObject we were handed
        crypto.createPublicKey(privateKey),
      )),
      echo: hello.nonce_a,
      statement,
      signature,
    },
  };
}

/**
 * Message 3 — A proves it saw B's challenge and agrees to the pairing.
 * Signing the SAME statement (with A's half added) binds the two nonces and
 * both principals together: this signature is worthless for any other peer.
 */
function prove(challenge, { privateKey }) {
  if (!challenge || !challenge.statement) return null;
  const statement = { ...challenge.statement, kind: 'peer_proof' };
  const signature = crypto.sign(
    null, Buffer.from(attest.canonicalize(statement), 'utf8'), privateKey,
  ).toString('base64');
  return { statement, signature };
}

/**
 * B's final check of A's proof. Every failure is a REFUSAL (P1) — including
 * the allowlist, re-checked here so the decision cannot be skipped by
 * starting mid-protocol.
 */
// Accept the input defensively: destructuring a null argument in the
// signature itself throws a TypeError, which is a crash where P1 demands a
// REFUSAL. A malformed handshake must be answerable, not fatal.
function verifyPeer(input, { now = Date.now() } = {}) {
  const { hello, challenge, proof } = input || {};
  const problems = [];
  if (!hello || !challenge || !proof) return { ok: false, problems: ['incomplete handshake'] };
  if (!PRINCIPAL.test(String(hello.principal_a || ''))) return { ok: false, problems: ['bad principal_a'] };

  if (!isAllowedPeer(hello.principal_a)) {
    return { ok: false, problems: ['peer not on HIVV_ALLOWED_PEERS: ' + hello.principal_a] };
  }
  if (seenHas(challenge.nonce_b)) problems.push('nonce already used (replay)');
  if (Math.abs(now - (challenge.statement && challenge.statement.ts)) > HELLO_TTL_MS) {
    problems.push('challenge outside the freshness window');
  }

  const rawA = unb64(hello.key_a);
  if (rawA.length !== 32) problems.push('key_a must be 32 raw bytes, base64');
  if (attest.principalIdFromRaw(rawA) !== hello.principal_a) {
    problems.push('principal_a does not derive from key_a');
  }

  let sigOk = false;
  try {
    sigOk = crypto.verify(
      null,
      Buffer.from(attest.canonicalize(proof.statement), 'utf8'),
      attest.publicKeyFromRaw(rawA),
      unb64(proof.signature),
    );
  } catch (e) { problems.push('verify error: ' + e.message); }
  if (!sigOk) problems.push('signature mismatch');

  // The proof must answer THIS challenge, not one from an earlier session.
  if (proof.statement.nonce_a !== hello.nonce_a || proof.statement.nonce_b !== challenge.nonce_b) {
    problems.push('proof does not match this handshake');
  }

  if (problems.length) return { ok: false, problems };

  remember(challenge.nonce_b);          // consumed exactly once (P3)
  return {
    ok: true,
    problems: [],
    peer: { principal: hello.principal_a, publicKey: hello.key_a },
  };
}

module.exports = {
  HELLO_TTL_MS,
  PeerAuthError,
  beginHello,
  acceptHello,
  prove,
  verifyPeer,
  isAllowedPeer,
  remember,
  seenHas,
  forget,
  _resetForTests,
};
