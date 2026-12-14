// api/tests/handoff.test.js — the hub half of peer-handoff.
//
// The hub is the MATCHMAKER only: it ranks roster-truth paths
// caller→peer→target and mints a ticket the PEER can verify with its own
// node secret. The payload never touches hivv.org — that is the whole point,
// and these are the pieces that make it safe:
//
//   1. pickCandidates only offers LIVE peers that announced a handoff_port
//      (handoff off = no consent = never dialed), that can reach the target,
//      and — when the caller published addresses — that the caller can reach
//   2. the signed target addr is the SSRF boundary: LAN wins over tailscale,
//      and a peer that can reach the target by NEITHER path is not offered
//   3. ticketCanonical is newline-joined SCALARS — never JSON — so the JS
//      mint and the Python verify cannot disagree about key order (the
//      cli_update trap, masjid 2026-11-14). The vector below is pinned in
//      tests/test_handoff.py too: change one side and one suite goes red.
//
// Run with:  cd api && node --test tests/handoff.test.js

const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');

const h = require('../lib/handoff.js');

const VECTOR_SIG = 'd023e781886d55605aac4f7acb1fe5cd97f8c44ff74d0738a838bfdaa1bffdcd';

function node(over = {}) {
  return Object.assign({
    status: 'online', lan_ip: '', tailscale_ip: '', handoff_port: 0,
    local_models: [{ provider: 'llama.cpp', port: 8080 }],
  }, over);
}

function roster(entries) {
  return new Map(entries.map(([id, n]) => [id, n]));
}

const always = () => true;

test('the cross-language vector: canonical + HMAC match the Python peer', () => {
  const f = {
    peer: 'beeA', target: 'beeB', t_addr: '192.168.1.50', t_port: 8080,
    req_hash: 'f'.repeat(64), exp: 1797300000, nonce: 'cafe1234',
  };
  assert.equal(h.ticketCanonical(f),
    ['beeA', 'beeB', '192.168.1.50', '8080', 'f'.repeat(64), '1797300000', 'cafe1234'].join('\n'));
  const sig = crypto.createHmac('sha256', 'peer-secret-0123456789')
    .update(h.ticketCanonical(f), 'utf8').digest('hex');
  assert.equal(sig, VECTOR_SIG);
});

test('sameSubnet: /24 heuristic, refuses junk', () => {
  assert.ok(h.sameSubnet('192.168.1.50', '192.168.1.9'));
  assert.ok(!h.sameSubnet('192.168.1.50', '192.168.2.50'));
  assert.ok(!h.sameSubnet('', '192.168.1.50'));
  assert.ok(!h.sameSubnet('garbage', 'also garbage'));
});

test('hopScore: same LAN beats shared tailscale beats nothing', () => {
  assert.equal(h.hopScore('10.0.0.2', '', '10.0.0.9', ''), 2);
  assert.equal(h.hopScore('', '100.x', '', '100.y'), 1);
  assert.equal(h.hopScore('10.0.0.2', '', '10.1.0.2', ''), 0);
});

test('targetPort: llama preferred, any ported model next, 0 otherwise', () => {
  assert.equal(h.targetPort(node()), 8080);
  assert.equal(h.targetPort(node({ local_models: [{ provider: 'ollama', port: 11434 }] })), 11434);
  assert.equal(h.targetPort(node({ local_models: [] })), 0);
});

test('pickCandidates skips: the target itself, dead bees, handoff-off bees', () => {
  const nodes = roster([
    ['target', node({ lan_ip: '10.0.0.9' })],
    ['dead', node({ status: 'offline', handoff_port: 18790, lan_ip: '10.0.0.5' })],
    ['optout', node({ handoff_port: 0, lan_ip: '10.0.0.6' })],
    ['carrier', node({ handoff_port: 18790, lan_ip: '10.0.0.5' })],
  ]);
  const out = h.pickCandidates(nodes, {
    targetId: 'target', callerLan: '10.0.0.7', isLive: (n) => n.status === 'online',
  });
  assert.deepEqual(out.map((c) => c.peer_id), ['carrier']);
});

test('pickCandidates refuses a peer that cannot reach the target', () => {
  const nodes = roster([
    ['target', node({ lan_ip: '192.168.1.9', tailscale_ip: '100.64.0.9' })],
    // no LAN overlap with the target and no tailscale on its side
    ['stranger', node({ handoff_port: 18790, lan_ip: '172.16.0.5' })],
  ]);
  const out = h.pickCandidates(nodes, {
    targetId: 'target', callerLan: '192.168.1.7', isLive: always,
  });
  assert.equal(out.length, 0);
});

test('pickCandidates refuses when the CALLER cannot reach the peer', () => {
  const nodes = roster([
    ['target', node({ lan_ip: '10.0.0.9' })],
    ['carrier', node({ handoff_port: 18790, lan_ip: '172.16.0.5' })],
  ]);
  // caller published a LAN that shares with neither
  const out = h.pickCandidates(nodes, {
    targetId: 'target', callerLan: '192.168.7.7', isLive: always,
  });
  assert.equal(out.length, 0, 'an unreachable carrier must never be offered');
});

test('pickCandidates: LAN path preferred over tailscale, ranked best-first', () => {
  const nodes = roster([
    ['target', node({ lan_ip: '10.0.0.9', tailscale_ip: '100.64.0.9' })],
    ['vpn-only', node({ handoff_port: 18790, tailscale_ip: '100.64.0.5' })],
    ['lan-peer', node({ handoff_port: 18790, lan_ip: '10.0.0.5' })],
  ]);
  // the caller publishes BOTH addresses — otherwise the tailscale-only
  // carrier is (correctly) unreachable from it and gets refused
  const out = h.pickCandidates(nodes, {
    targetId: 'target', callerLan: '10.0.0.7', callerTs: '100.64.0.7', isLive: always,
  });
  assert.equal(out.length, 2);
  assert.equal(out[0].peer_id, 'lan-peer', 'same-LAN carrier ranks first');
  assert.equal(out[0].t_addr, '10.0.0.9', 'LAN addr dialed when reachable');
  assert.equal(out[1].t_addr, '100.64.0.9', 'tailscale fallback addr');
  assert.ok(out[0].score > out[1].score);
});

test('pickCandidates caps at MAX_CANDIDATES', () => {
  const entries = [['target', node({ lan_ip: '10.0.0.9' })]];
  for (let i = 0; i < 6; i++) {
    entries.push(['p' + i, node({ handoff_port: 18790, lan_ip: '10.0.0.' + (20 + i) })]);
  }
  const out = h.pickCandidates(roster(entries), {
    targetId: 'target', callerLan: '10.0.0.7', isLive: always,
  });
  assert.equal(out.length, h.MAX_CANDIDATES);
});

test('mintTicket: 60s TTL, 16-hex nonce, peer-verifiable signature', () => {
  const { ticket, sig } = h.mintTicket('peer-secret-0123456789', {
    peer: 'beeA', target: 'beeB', t_addr: '192.168.1.50', t_port: 8080,
    req_hash: 'f'.repeat(64),
  });
  const now = Math.floor(Date.now() / 1000);
  assert.ok(ticket.exp >= now + 55 && ticket.exp <= now + 65, 'TTL is 60s');
  assert.match(ticket.nonce, /^[0-9a-f]{16}$/);
  // the peer re-derives the same HMAC from the canonical it was handed
  const expect = crypto.createHmac('sha256', 'peer-secret-0123456789')
    .update(h.ticketCanonical(ticket), 'utf8').digest('hex');
  assert.equal(sig, expect);
  // and a DIFFERENT secret must not verify it
  assert.notEqual(sig, crypto.createHmac('sha256', 'wrong-secret')
    .update(h.ticketCanonical(ticket), 'utf8').digest('hex'));
});
