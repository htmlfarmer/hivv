// api/tests/tailscale-transport.test.js — the hive must be able to SEE and
// CLEAR a bee's VPN address.
//
// WHY THIS EXISTS
// ---------------
// Tailscale used to be a FIREWALL RULE and nothing else: the mode opened
// 100.64.0.0/10 while no code path advertised or dialed a 100.x address, so
// an off-LAN bee still went via RELAY (tests/test_direct_messaging.py
// called it the KNOWN GAP and pinned it).
//
// The transport needs two halves, and the second one is the easy one to get
// wrong:
//
//   1. ADVERTISE — register + heartbeat carry `tailscale_ip`
//   2. CLEAR     — the heartbeat is the TRUTH, so a bee that logs out of
//      tailscale must clear its address. If it were register-only, a stale
//      100.x would sit in the roster forever and peers would dial a hole in
//      it. (lan_ip is heartbeat-truth now too — see lan-ip-refresh.test.js:
//      a DHCP move made it just as stale as a logged-out tunnel.)
//
// This file tests the hub half: store it, refresh it, clear it, project it
// to a peer. The CLI half (_dial_ip preferring the VPN only when both ends
// have one) lives in tests/test_direct_messaging.py.
//
// Run with:  cd api && node --test tests/tailscale-transport.test.js

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const REPO = path.resolve(__dirname, '..', '..');

// Hermetic BEFORE the first require: orchestrator binds NODES_FILE at module
process.env.HIVV_NODES_FILE = path.join(
  fs.mkdtempSync(path.join(os.tmpdir(), 'hivv-ts-nodes-')), 'nodes.json');

function freshOrchestrator() {
  // A clean instance per test — the constructor loads persisted nodes from
  // nodes.json, and a node left behind would poison the next test.
  const Orchestrator = require(path.join(REPO, 'api', 'lib', 'orchestrator.js'));
  return new Orchestrator();
}

test('register stores the advertised VPN address', () => {
  const orch = freshOrchestrator();
  const id = 'ts-reg-' + Date.now();
  const node = orch.registerNode({
    id, name: 'ts-probe', hw_id: 'HW-TS-1', tailscale_ip: '100.64.244.93',
  });
  assert.equal(node.tailscale_ip, '100.64.244.93',
    'registerNode must carry tailscale_ip — a bee that never re-heartbeats ' +
    'still has to be dialable');
  orch.nodes.delete(id);
});

test('register without a VPN reports an empty string, not undefined', () => {
  const orch = freshOrchestrator();
  const id = 'ts-novpn-' + Date.now();
  const node = orch.registerNode({ id, name: 'ts-probe', hw_id: 'HW-TS-2' });
  assert.equal(node.tailscale_ip, '',
    'no VPN must be an explicit empty string, so callers can test it');
  orch.nodes.delete(id);
});

test('the heartbeat REFRESHES the address', () => {
  const orch = freshOrchestrator();
  const id = 'ts-hb-' + Date.now();
  orch.registerNode({ id, name: 'ts-probe', hw_id: 'HW-TS-3', tailscale_ip: '100.64.244.93' });
  orch.updateHeartbeat(id, { metrics: { tailscale_ip: '100.99.145.121' } });
  assert.equal(orch.nodes.get(id).tailscale_ip, '100.99.145.121',
    'the bee moved networks — the heartbeat must refresh it');
  orch.nodes.delete(id);
});

test('a logout CLEARS the address instead of leaving it stale', () => {
  // THE ONE THAT MATTERS. A100.x goes stale the day the bee logs out of
  // tailscale — the address stops routing and every peer that trusts the
  // roster dials a hole. Heartbeat-truth means empty clears it.
  //
  // (A LAN address goes stale the same way, only slower: khoji's DHCP lease
  // moved 192.168.1.217 → .201 while it kept heartbeating, and the roster
  // advertised the dead one for days — lan_ip is heartbeat-truth now too,
  // see lan-ip-refresh.test.js. One difference: lan_ip is refreshed only
  // when the bee reports a NEW address, because an empty read there is a
  // failed DETECTION, not a move.)
  const orch = freshOrchestrator();
  const id = 'ts-logout-' + Date.now();
  orch.registerNode({ id, name: 'ts-probe', hw_id: 'HW-TS-4', tailscale_ip: '100.64.244.93' });
  orch.updateHeartbeat(id, { metrics: { tailscale_ip: '' } });
  assert.equal(orch.nodes.get(id).tailscale_ip, '',
    'a bee that logs out of tailscale must clear its address, not keep ' +
    'advertising one that no longer routes');
  orch.nodes.delete(id);
});

test('the peer projection carries the tunnel address', () => {
  const { projectForPeer } = require(path.join(REPO, 'api', 'lib', 'node-privacy.js'));
  const withVpn = projectForPeer({
    node_id: 'a', name: 'a', lan_ip: '192.168.1.3', tailscale_ip: '100.99.145.121',
  });
  assert.equal(withVpn.tailscale_ip, '100.99.145.121',
    'the peer-to-peer projection is exactly what a bee reads to dial us');

  const withoutVpn = projectForPeer({ node_id: 'b', name: 'b', lan_ip: '192.168.1.4' });
  assert.equal(withoutVpn.tailscale_ip, null,
    'a bee with no VPN reports null, so a caller can test it without');
});
