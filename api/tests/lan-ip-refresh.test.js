// api/tests/lan-ip-refresh.test.js — the LAN address is the HEARTBEAT'S TRUTH.
//
// WHY THIS EXISTS (khoji, 2026-12-09 — "why does hivv nodes always show
// khoji down? I'm on it right now.")
// --------------------------------
// `lan_ip` was written ONLY by registerNode, and a bee never re-registers
// again: the CLI resumes from state and heartbeats forever after. So the
// address in the roster was a SNAPSHOT OF THE DAY THE BEE JOINED. khoji's
// DHCP lease moved 192.168.1.217 → 192.168.1.201 while it heartbeated every
// minute, and every reader that trusted the roster dialled .217:
//
//   * `hivv nodes` with the hub unreachable re-derives status by probing the
//     roster — .217 answers nothing, so the box RUNNING the command painted
//     itself offline while its own agent heartbeated 20s earlier;
//   * `hivv balance` counted the busiest bee on the hive unreachable;
//   * peers fell back to RELAY for a bee whose tunnel answered in 5ms.
//
// The heartbeat already carried the truth — `metrics.lan_ip`, from the CLI's
// `_collect_metrics()`, on every single beat. Nothing read it. Now it is the
// same law as tailscale_ip, name and share_card: THE HEARTBEAT IS THE TRUTH.
//
// One deliberate difference from tailscale_ip: an EMPTY read does not clear
// the address. `_local_ip()` can fail transiently (no route at that instant)
// and wiping a working address for one beat would un-advertise a healthy bee
// — a failed DETECTION is not a MOVE. A bee that really does report a NEW
// address always lands it.
//
// Run with:  cd api && node --test tests/lan-ip-refresh.test.js

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const REPO = path.resolve(__dirname, '..', '..');

// Hermetic BEFORE the first require: orchestrator binds NODES_FILE at module
process.env.HIVV_NODES_FILE = path.join(
  fs.mkdtempSync(path.join(os.tmpdir(), 'hivv-lan-nodes-')), 'nodes.json');

function freshOrchestrator() {
  // A clean instance per test — the constructor loads persisted nodes from
  // nodes.json, and a node left behind would poison the next test.
  const Orchestrator = require(path.join(REPO, 'api', 'lib', 'orchestrator.js'));
  return new Orchestrator();
}

const JOINED = '192.168.1.217';   // the address khoji registered with
const MOVED = '192.168.1.201';    // …and the one its lease moved to

function joinWith(orch, suffix) {
  const id = 'lan-' + suffix + '-' + Date.now();
  orch.registerNode({
    id, name: 'lan-probe', hw_id: 'HW-LAN-' + suffix, lan_ip: JOINED,
  });
  return id;
}

test('register stores the advertised LAN address', () => {
  const orch = freshOrchestrator();
  const id = joinWith(orch, 'reg');
  const node = orch.nodes.get(id);
  assert.equal(node.lan_ip, JOINED);
  assert.equal(node.ip, JOINED, '`ip` is register-time copy of lan_ip');
  orch.nodes.delete(id);
});

test('the heartbeat REFRESHES the address (the khoji move)', () => {
  const orch = freshOrchestrator();
  const id = joinWith(orch, 'move');
  orch.updateHeartbeat(id, { metrics: { lan_ip: MOVED } });
  assert.equal(orch.nodes.get(id).lan_ip, MOVED,
    'a bee whose DHCP lease moved must not keep advertising the dead ' +
    'address — the heartbeat carries the truth every 60s');
  orch.nodes.delete(id);
});

test('the register-time `ip` copy moves WITH it', () => {
  // Every projection that reads n.ip (the control roster, the tool host
  // list) would otherwise keep dialling the address we just replaced.
  const orch = freshOrchestrator();
  const id = joinWith(orch, 'ipcopy');
  orch.updateHeartbeat(id, { metrics: { lan_ip: MOVED } });
  assert.equal(orch.nodes.get(id).ip, MOVED);
  orch.nodes.delete(id);
});

test('an explicit body-level lan_ip still lands', () => {
  // The CLI sends BOTH the top-level field and metrics.lan_ip; an agent
  // that only sends the body field must work exactly as before.
  const orch = freshOrchestrator();
  const id = joinWith(orch, 'body');
  orch.updateHeartbeat(id, { lan_ip: MOVED });
  assert.equal(orch.nodes.get(id).lan_ip, MOVED);
  orch.nodes.delete(id);
});

test('an EMPTY read never wipes a working address', () => {
  // `_local_ip()` failing for one beat is a failed DETECTION, not a move:
  // clearing here would un-advertise a healthy bee for a whole heartbeat.
  const orch = freshOrchestrator();
  const id = joinWith(orch, 'empty');
  orch.updateHeartbeat(id, { metrics: { lan_ip: '' } });
  assert.equal(orch.nodes.get(id).lan_ip, JOINED,
    'an empty metrics.lan_ip must leave the roster alone');
  orch.nodes.delete(id);
});

test('a heartbeat with no address at all (old agent) changes nothing', () => {
  const orch = freshOrchestrator();
  const id = joinWith(orch, 'old');
  orch.updateHeartbeat(id, { metrics: { cpu_percent: 3 }, version: '0.2.0' });
  assert.equal(orch.nodes.get(id).lan_ip, JOINED);
  orch.nodes.delete(id);
});

test('the source pins BOTH halves of the law', () => {
  // A future edit that drops the read (or the send) must go red here rather
  // than silently re-stranding every already-registered bee.
  const cli = fs.readFileSync(path.join(REPO, 'public_html', 'hivv-cli.py'), 'utf8');
  const hb = cli.split('hb_body = {"hostname"')[1].split('code, payload')[0];
  assert.match(hb, /"lan_ip": _hb_metrics\.get\("lan_ip"\) or ""/,
    'the heartbeat must carry the LAN address');

  const orch = fs.readFileSync(path.join(REPO, 'api', 'lib', 'orchestrator.js'), 'utf8');
  assert.match(orch, /typeof m\.lan_ip === 'string'/,
    'the hub must read the LAN address off the heartbeat');
  assert.match(orch, /node\.ip = _hb_lan/,
    'the register-time `ip` copy must move with lan_ip');
});
