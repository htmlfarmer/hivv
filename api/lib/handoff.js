// api/lib/handoff.js — peer-handoff: the hub introduces, peers carry the payload.
//
// The middle path between DIRECT (caller dials the bee — streams, no hub) and
// HUB RELAY (payload rides hivv.org twice, store-and-forward): the hub plays
// matchmaker ONLY. It ranks roster-truth paths caller→peer→target, mints a
// short-lived ticket the PEER can verify with its own node secret, and hands
// the caller peer addresses. The payload then flows caller→peer→target P2P —
// streaming, no hub bytes — and every failure falls back to the hub relay.
//
// Why the ticket is signed with the PEER’s secret (same contract as repair
// plans, control-routes.js): the peer must trust nobody but the hub, and the
// caller must not be able to aim the peer at an arbitrary address — the
// signed target_addr:port IS the SSRF boundary (the peer dials only what the
// hub signed, never what a request asks for).
//
// The canonical string is newline-joined SCALARS (never JSON) so JS and
// Python cannot disagree about key order — the exact trap that broke every
// cli_update plan (masjid 2026-11-14). Cross-language vector pinned in
// api/tests/handoff.test.js + tests/test_handoff.py:
//   secret 'peer-secret-0123456789', fields beeA/beeB/192.168.1.50/8080/
//   'f'*64/1797300000/cafe1234 → d023e781886d55605aac4f7acb1fe5cd97f8c44f
//   f74d0738a838bfdaa1bffdcd

const crypto = require('crypto');

const TICKET_TTL_S = 60;       // caller must reach the peer within a minute
const MAX_CANDIDATES = 3;

// /24 heuristic: the roster carries no netmasks, and claiming two addrs are
// same-LAN when they might not be sends the caller down a dead dial. False
// negatives are safe — they fall back to the hub relay.
function sameSubnet(a, b) {
  if (!a || !b) return false;
  const pa = String(a).split('.'), pb = String(b).split('.');
  if (pa.length !== 4 || pb.length !== 4) return false;
  return pa[0] === pb[0] && pa[1] === pb[1] && pa[2] === pb[2];
}

// 2 = same LAN (fastest), 1 = shared tailscale, 0 = no known path.
function hopScore(fromLan, fromTs, toLan, toTs) {
  if (sameSubnet(fromLan, toLan)) return 2;
  if (fromTs && toTs) return 1;
  return 0;
}

// The target's model port: llama-preferred, mirroring the CLI's
// _node_llm_ports order — a llama.cpp that answers is what we want to dial.
function targetPort(target) {
  const ms = Array.isArray(target.local_models) ? target.local_models : [];
  for (const m of ms) if (String(m.provider || '').includes('llama') && m.port) return Number(m.port);
  for (const m of ms) if (m.port) return Number(m.port);
  return 0;
}

// Rank peers that can carry caller→target. `isLive` is the orchestrator’s
// heartbeat truth (a rehydrated roster must not offer a week-old bee).
// Returns [{peer_id, peer, t_addr, t_port, score}] best-first, ≤ MAX_CANDIDATES.
function pickCandidates(nodes, { targetId, callerLan = '', callerTs = '', isLive }) {
  const target = typeof nodes.get === 'function' ? nodes.get(targetId) : null;
  if (!target) return [];
  const tPort = targetPort(target);
  if (!tPort) return [];                       // nothing to dial on the target
  const out = [];
  for (const [id, peer] of nodes) {
    if (id === targetId || peer === target) continue;
    if (typeof isLive === 'function' ? !isLive(peer) : peer.status === 'offline') continue;
    if (!peer.handoff_port) continue;          // handoff off = no consent, skip
    const p2t = hopScore(peer.lan_ip, peer.tailscale_ip, target.lan_ip, target.tailscale_ip);
    if (!p2t) continue;                        // peer cannot reach the target
    const c2p = hopScore(callerLan, callerTs, peer.lan_ip, peer.tailscale_ip);
    if ((callerLan || callerTs) && !c2p) continue;  // caller cannot reach the peer
    // What the PEER should dial for the target: LAN wins over VPN.
    let tAddr;
    if (sameSubnet(peer.lan_ip, target.lan_ip)) tAddr = target.lan_ip;
    else if (peer.tailscale_ip && target.tailscale_ip) tAddr = target.tailscale_ip;
    else continue;                             // unreachable by both paths
    out.push({
      peer_id: id, peer,
      t_addr: String(tAddr), t_port: tPort,
      score: p2t + (callerLan || callerTs ? c2p : 0),
    });
  }
  out.sort((a, b) => b.score - a.score);
  return out.slice(0, MAX_CANDIDATES);
}

// The canonical string — SCALARS ONLY, newline-joined. Must match the Python
// peer byte-for-byte (tests/test_handoff.py pins the same vector).
function ticketCanonical(f) {
  return [f.peer, f.target, f.t_addr, f.t_port, f.req_hash, f.exp, f.nonce].join(String.fromCharCode(10));
}

// Mint a peer-verifiable ticket. peerSecret = node.secret (the same key the
// inbox guard uses — hub-known, peer-known, never exposed via /control/nodes).
function mintTicket(peerSecret, { peer, target, t_addr, t_port, req_hash }) {
  const f = {
    peer: String(peer), target: String(target),
    t_addr: String(t_addr), t_port: Number(t_port),
    req_hash: String(req_hash),
    exp: Math.floor(Date.now() / 1000) + TICKET_TTL_S,
    nonce: crypto.randomBytes(8).toString('hex'),
  };
  const sig = crypto.createHmac('sha256', String(peerSecret))
    .update(ticketCanonical(f), 'utf8').digest('hex');
  return { ticket: f, sig };
}

module.exports = { sameSubnet, hopScore, targetPort, pickCandidates, ticketCanonical, mintTicket, TICKET_TTL_S, MAX_CANDIDATES };
