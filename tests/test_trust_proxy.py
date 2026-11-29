#!/usr/bin/env python3
"""`trust proxy` must trust LOOPBACK ONLY — the admin bypass stays closed.

WHY THIS EXISTS
---------------------------------------------------------------------
api/server.js binds 0.0.0.0:3011. With the old `app.set('trust proxy', 1)`
Express treated the IMMEDIATE PEER as a proxy, so any request that bypassed
Caddy and hit :3011 directly could send

    X-Forwarded-For: 127.0.0.1

and become loopback in `req.ip` — passing every gate that starts with a
loopback test: /api/control/* writes, policy admin, provenance/telemetry/
guard operator views, MCP isAdmin, feedback moderation, party wish/grant.
Reproduced live from the LAN during the cross-user isolation audit
(operator ledger returned to an anonymous spoofed request; the same spoof
through https://hivv.org was correctly refused because Caddy appends the
real client IP).

The fix is one line (`'loopback'`), and a one-line security fix with no
test is a fix that a refactor silently removes. This file pins BOTH
halves of the behavior:

  1. the source still says 'loopback' (deploy gate runs pytest, not node)
  2. the Express behavior: a LOOPBACK peer's XFF is honored (Caddy's path
     keeps working — over-tightening here would break rate limiting and
     every admin-behind-Caddy flow) while a NON-LOOPBACK peer's XFF is
     ignored (the bypass stays closed)

Run:  python3 -m pytest tests/test_trust_proxy.py -q
"""

from __future__ import annotations

import json
import re
import subprocess
from pathlib import Path

import pytest

REPO = Path(__file__).resolve().parents[1]
SERVER = REPO / "api" / "server.js"

# The behavioral half, run under node (cwd=api so `require('express')`
# resolves the gateway's own dependency).
_NODE = r"""
const express = require('express');
const os = require('os');

function lanIPv4() {
  const out = [];
  for (const [name, addrs] of Object.entries(os.networkInterfaces())) {
    for (const a of addrs || []) {
      if (a.family === 'IPv4' && !a.internal) out.push(a.address);
    }
  }
  return out;
}

(async () => {
  const app = express();
  app.set('trust proxy', 'loopback');   // the production setting, verbatim
  app.get('/ip', (req, res) => res.json({ ip: req.ip }));
  const server = app.listen(0, '0.0.0.0');
  await new Promise((r) => server.once('listening', r));
  const port = server.address().port;

  const result = { skip: false };
  // (1) LOOPBACK peer + XFF => honored (the Caddy path must keep working)
  try {
    const r = await fetch('http://127.0.0.1:' + port + '/ip',
      { headers: { 'x-forwarded-for': '198.51.100.7' } });
    result.loopback_peer_ip = (await r.json()).ip;
  } catch (e) { result.error = String(e); }

  // (2) NON-LOOPBACK peer + XFF => ignored (the bypass must stay closed)
  const lan = lanIPv4()[0];
  if (!lan) {
    result.skip = true;   // no non-loopback address to test from
  } else {
    result.lan = lan;
    try {
      const r = await fetch('http://' + lan + ':' + port + '/ip',
        { headers: { 'x-forwarded-for': '127.0.0.1' } });
      result.lan_peer_ip = (await r.json()).ip;
    } catch (e) { result.lan_error = String(e); }
  }
  console.log(JSON.stringify(result));
  server.close();
  process.exit(0);
})();
"""


def _node_behavior() -> dict:
    try:
        proc = subprocess.run(
            ["node", "-e", _NODE], cwd=str(REPO / "api"),
            capture_output=True, text=True, timeout=60,
        )
    except (FileNotFoundError, subprocess.TimeoutExpired) as e:
        pytest.skip(f"node unavailable: {e}")
    if proc.returncode != 0:
        raise AssertionError(f"node failed: {proc.stderr[-2000:]}")
    return json.loads(proc.stdout.strip().splitlines()[-1])


def test_the_source_still_trusts_only_loopback():
    """The one line itself. pytest is the deploy gate — node never runs
    there — so without this the fix could be reverted by a merge and the
    deploy would stay green."""
    src = SERVER.read_text(encoding="utf-8")
    assert re.search(r"app\.set\(\s*'trust proxy'\s*,\s*'loopback'\s*\)", src), (
        "server.js must set trust proxy to 'loopback' — numeric `1` trusts "
        "the immediate peer and lets a direct :3011 request forge "
        "X-Forwarded-For: 127.0.0.1 into every req.ip-based admin gate")
    # the vulnerable setting must not come back anywhere in the file
    assert not re.search(r"app\.set\(\s*'trust proxy'\s*,\s*1\s*\)", src), (
        "trust proxy `1` is the admin bypass — do not restore it")


def test_loopback_peer_still_honors_xff_the_caddy_path():
    """Caddy connects from 127.0.0.1 and appends the real client IP.
    If loopback peers stopped being trusted, req.ip behind Caddy would
    become 127.0.0.1 for EVERY visitor — rate limiting and admin-behind-
    Caddy would both break. Over-tightening is a regression too."""
    res = _node_behavior()
    assert res.get("error") is None, res
    assert res.get("loopback_peer_ip") == "198.51.100.7", (
        "a loopback peer's X-Forwarded-For must still be honored — that "
        f"is Caddy's path (got {res.get('loopback_peer_ip')!r})")


def test_a_direct_lan_peer_cannot_become_loopback():
    """The actual bypass. A request that skips Caddy and hits :3011 from
    the LAN sends X-Forwarded-For: 127.0.0.1 — req.ip must stay the LAN
    address, or every loopback admin gate opens to the network."""
    res = _node_behavior()
    if res.get("skip"):
        pytest.skip("no non-loopback address on this host to test from")
    assert res.get("lan_error") is None, res
    assert res.get("lan_peer_ip") == res.get("lan"), (
        "a non-loopback peer must NOT be trusted as a proxy — its "
        f"X-Forwarded-For leaked into req.ip (got {res.get('lan_peer_ip')!r}, "
        f"peer was {res.get('lan')!r})")
    assert res.get("lan_peer_ip") != "127.0.0.1", (
        "the forged X-Forwarded-For: 127.0.0.1 became req.ip — the admin "
        "bypass is back")
