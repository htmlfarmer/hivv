// api/tests/peer-auth.test.js — C1, mutual auth between company machines.
//
// WHY: identity.js proves a bee to the HUB. A mesh has no hub in the room, so
// two peers must each prove possession of their own key — AND be on the
// allowlist. Authentication without policy is a door with a good lock and no
// address check.

const { test } = require('node:test');
const assert = require('node:assert/strict');

const pa = require('../lib/network/peer-authentication');
const privacyMode = require('../lib/privacy-mode');
const attest = require('../lib/attest');

// A private-mesh policy with exactly one allowed peer. Built fresh per test
// so one test's allowlist cannot leak into the next.
function withPeers(peers, fn) {
  const prev = { ...process.env };
  process.env.HIVV_EDITION = 'company';
  process.env.HIVV_PRIVACY_MODE = 'strict';
  process.env.HIVV_MESH_MODE = 'private-mesh';
  process.env.HIVV_ALLOWED_PEERS = peers.join(',');
  privacyMode.reset();
  pa._resetForTests();
  try { return fn(); } finally {
    for (const k of ['HIVV_EDITION', 'HIVV_PRIVACY_MODE', 'HIVV_MESH_MODE', 'HIVV_ALLOWED_PEERS']) delete process.env[k];
    Object.assign(process.env, prev);
    privacyMode.reset();
    pa._resetForTests();
  }
}

const A = attest.generateSigningKey();
const B = attest.generateSigningKey();

test('a complete handshake authenticates both sides', () => {
  withPeers([A.principalId], () => {
    const hello = pa.beginHello({ principal: A.principalId, publicKey: A.rawPublicKey });
    const acc = pa.acceptHello(hello, { principal: B.principalId, privateKey: B.privateKey });
    assert.equal(acc.ok, true, 'the allowlisted peer must be accepted: ' + acc.problems.join(', '));

    const proof = pa.prove(acc.challenge, { privateKey: A.privateKey });
    const v = pa.verifyPeer({ hello, challenge: acc.challenge, proof });
    assert.equal(v.ok, true, 'a correct proof must verify: ' + v.problems.join(', '));
    assert.equal(v.peer.principal, A.principalId, 'the peer must be who claimed');
  });
});

test('P2: a peer NOT on the allowlist is refused by policy', () => {
  withPeers([B.principalId], () => {
    // A is not listed — the refusal must name the reason, not fail on shape
    const hello = pa.beginHello({ principal: A.principalId, publicKey: A.rawPublicKey });
    const acc = pa.acceptHello(hello, { principal: B.principalId, privateKey: B.privateKey });
    assert.equal(acc.ok, false);
    assert.match(acc.problems.join(' '), /ALLOWED_PEERS/,
      'an unlisted peer must be refused for POLICY, with a reason an operator can act on');
  });
});

test('P1: not being a mesh at all means no peers at all', () => {
  const prev = { ...process.env };
  process.env.HIVV_EDITION = 'company';
  process.env.HIVV_PRIVACY_MODE = 'strict';
  delete process.env.HIVV_MESH_MODE;      // strict-local
  privacyMode.reset();
  try {
    assert.equal(pa.isAllowedPeer(A.principalId), false,
      'a single-box install must not admit peers');
  } finally {
    for (const k of ['HIVV_EDITION', 'HIVV_PRIVACY_MODE']) delete process.env[k];
    Object.assign(process.env, prev);
    privacyMode.reset();
  }
});

test('P3: a replayed nonce is refused', () => {
  withPeers([A.principalId], () => {
    const hello = pa.beginHello({ principal: A.principalId, publicKey: A.rawPublicKey });
    const acc = pa.acceptHello(hello, { principal: B.principalId, privateKey: B.privateKey });
    const proof = pa.prove(acc.challenge, { privateKey: A.privateKey });
    assert.equal(pa.verifyPeer({ hello, challenge: acc.challenge, proof }).ok, true);
    const again = pa.verifyPeer({ hello, challenge: acc.challenge, proof });
    assert.equal(again.ok, false, 'the same challenge must not authenticate twice');
    assert.match(again.problems.join(' '), /replay/);
  });
});

test('P1: a proof bound to a different challenge is refused', () => {
  withPeers([A.principalId], () => {
    const h1 = pa.beginHello({ principal: A.principalId, publicKey: A.rawPublicKey });
    const c1 = pa.acceptHello(h1, { principal: B.principalId, privateKey: B.privateKey });
    const p1 = pa.prove(c1.challenge, { privateKey: A.privateKey });

    const h2 = pa.beginHello({ principal: A.principalId, publicKey: A.rawPublicKey });
    const c2 = pa.acceptHello(h2, { principal: B.principalId, privateKey: B.privateKey });

    // splice: proof from session 1 against challenge from session 2
    const v = pa.verifyPeer({ hello: h2, challenge: c2.challenge, proof: p1 });
    assert.equal(v.ok, false,
      'a proof must answer THIS handshake — otherwise two honest sessions can be spliced');
  });
});

test('P1: a stale hello is refused', () => {
  withPeers([A.principalId], () => {
    const hello = pa.beginHello({ principal: A.principalId, publicKey: A.rawPublicKey, now: Date.now() - 600000 });
    const acc = pa.acceptHello(hello, { principal: B.principalId, privateKey: B.privateKey });
    assert.equal(acc.ok, false, 'a captured hello older than the window must not be replayable');
    assert.match(acc.problems.join(' '), /freshness/);
  });
});

test('P1: an incomplete handshake is a refusal, not a crash', () => {
  withPeers([A.principalId], () => {
    for (const bad of [null, {}, { hello: null }, { hello: {}, challenge: {}, proof: {} }]) {
      const r = pa.verifyPeer(bad);
      assert.equal(r.ok, false);
      assert.ok(r.problems.length > 0, 'every refusal must say why');
    }
  });
});

test('P4: the hello carries no private material', () => {
  withPeers([A.principalId], () => {
    const hello = pa.beginHello({ principal: A.principalId, publicKey: A.rawPublicKey });
    const dump = JSON.stringify(hello);
    assert.ok(!dump.includes('private'), 'a hello must never contain a private key');
    assert.deepEqual(Object.keys(hello).sort(),
      ['v', 'key_a', 'nonce_a', 'principal_a', 'ts'].sort(),
      'the wire shape is fixed — nothing extra may ride along');
  });
});
