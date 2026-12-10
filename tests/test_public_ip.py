#!/usr/bin/env python3
"""The bee's OWN public address, and its city + state + country.

THE BUG (found 2026-12-09, "maria shows her local ip from that OTHER network")
------------------------------------------------------------------------
The heartbeat stored req.ip as the node's public_ip. hivv.org sits
behind Cloudflare, so with trust proxy = 'loopback' Express resolves
req.ip to the CF EDGE box - maria's "public ip" was 172.71.150.76,
Cloudflare's address, not hers. Every roster surface was showing the hub's
own proxy as the bee's public address. Meanwhile her REAL global address was
right there in the CF-Connecting-IP header, which Cloudflare sets (and
overwrites client-supplied copies of) on every proxied request.

Three more faults travelled with it:

  1. registerNode REBUILDS the node object on every register and never
     carried public_ip over - a re-register blanked it until the next
     heartbeat.
  2. The 'hivv node' card read n.get('public_ip', '?') - the key EXISTS
     with a JSON null for a bee that has never beaten, so the default never
     applied and the card printed "None (public)".
  3. Website + CLI showed only city, country - "Moscow, United States"
     reads like Russia; the REGION (Idaho) is what disambiguates the town.

THE LAW pinned here:
  * CF-Connecting-IP wins when present; req.ip is the fallback for a
    direct/LAN call; loopback is NEVER a public address ("" never
    127.0.0.1); junk that is not address-shaped is refused - this value
    is rendered into pages, so a forged header must not survive capture.
  * register AND heartbeat both capture it; register carries it ACROSS a
    re-register.
  * The CLI card leads with the global address and can never print
    "None (public)".
  * Surfaces that claim to show an address or a place show the GLOBAL ip
    and city + region + country.

Run:
    python3 -m pytest tests/test_public_ip.py -q
"""

from __future__ import annotations

import json
import os
import sys
from pathlib import Path

import pytest

REPO = Path(__file__).resolve().parents[1]
API = REPO / "api"
CLI = REPO / "public_html" / "hivv-cli.py"


def _node(script: str, timeout=60):
    """Run a node script (cwd=api) and return its parsed JSON output."""
    env = dict(os.environ)
    # a fresh worktree has no node_modules - borrow the gateway's
    gw_nm = "/var/www/vhosts/hivv.org/api/node_modules"
    if not (API / "node_modules").exists() and os.path.isdir(gw_nm):
        env["NODE_PATH"] = gw_nm
    import subprocess
    proc = subprocess.run(
        ["node", "-e", script],
        cwd=str(API), capture_output=True, text=True,
        timeout=timeout, env=env,
    )
    if proc.returncode != 0:
        raise AssertionError(f"node failed ({proc.returncode}): {proc.stderr[-2000:]}")
    # libs under test log to stdout ([ORCH] New node online: ...) — the
    # JSON payload is the LAST line, always.
    lines = [l for l in proc.stdout.strip().splitlines() if l.strip()]
    if not lines:
        raise AssertionError("node produced no output")
    return json.loads(lines[-1])


def _load_cli():
    import importlib.util
    spec = importlib.util.spec_from_file_location("hivv_cli_publicip", CLI)
    mod = importlib.util.module_from_spec(spec)
    sys.argv = ["hivv"]
    try:
        spec.loader.exec_module(mod)
    except SystemExit:
        pass
    return mod


# 1. publicIpOf: the one address chooser ------------------------------------

class TestPublicIpOf:
    def test_cf_connecting_ip_wins_over_req_ip(self):
        got = _node("""
          const { publicIpOf } = require('./lib/request-ip');
          console.log(JSON.stringify(publicIpOf({
            headers: { 'cf-connecting-ip': '203.0.113.7' },
            ip: '172.71.150.76',
          })));
        """)
        assert got == "203.0.113.7", (
            "CF-Connecting-IP is the real client behind Cloudflare - req.ip "
            "there is the CF EDGE box (the maria bug)")

    def test_falls_back_to_req_ip_without_cf(self):
        got = _node("""
          const { publicIpOf } = require('./lib/request-ip');
          console.log(JSON.stringify(publicIpOf({
            headers: {}, ip: '198.51.100.23',
          })));
        """)
        assert got == "198.51.100.23", "a direct/LAN call has no CF header"

    def test_loopback_is_never_a_public_address(self):
        got = _node("""
          const { publicIpOf } = require('./lib/request-ip');
          const f = publicIpOf;
          console.log(JSON.stringify([
            f({ headers: {}, ip: '127.0.0.1' }),
            f({ headers: {}, ip: '::1' }),
            f({ headers: {}, ip: '127.0.0.1', connection: { remoteAddress: '127.0.0.1' } }),
            f({ headers: { 'cf-connecting-ip': '127.0.0.1' }, ip: '10.0.0.5' }),
          ]));
        """)
        # loopback is SKIPPED in the chain, never returned: a loopback
        # candidate falls through to the next one, and an all-loopback
        # request has no public address at all ("" — which the hub reads
        # as "no observation, keep the previous value").
        assert got[:3] == ["", "", ""], (
            "loopback means 'no public address observed' - never 127.0.0.1")
        # a bogus loopback CF header must not hide the honest peer address
        assert got[3] == "10.0.0.5", (
            "a loopback CF header is skipped, not fatal - req.ip survives")

    def test_junk_headers_are_refused(self):
        """This value is rendered into pages - not address-shaped, not kept."""
        got = _node("""
          const { publicIpOf } = require('./lib/request-ip');
          const f = publicIpOf;
          console.log(JSON.stringify([
            f({ headers: { 'cf-connecting-ip': '<script>alert(1)</script>' }, ip: '10.0.0.5' }),
            f({ headers: { 'cf-connecting-ip': '999.1.1.1' }, ip: '10.0.0.5' }),
            f({ headers: { 'cf-connecting-ip': '' }, ip: '10.0.0.5' }),
          ]));
        """)
        # junk CF header -> refuse it; the honest req.ip fallback survives
        # only when IT is address-shaped
        assert got[0] == "10.0.0.5", "markup in a header must never survive"
        assert got[1] == "10.0.0.5", "999.1.1.1 is not an IPv4 octet range"
        assert got[2] == "10.0.0.5", "empty header falls through to req.ip"

    def test_comma_list_takes_the_first_entry(self):
        got = _node("""
          const { publicIpOf } = require('./lib/request-ip');
          console.log(JSON.stringify(publicIpOf({
            headers: { 'cf-connecting-ip': '203.0.113.9, 172.71.1.1' },
            ip: '172.71.1.1',
          })));
        """)
        assert got == "203.0.113.9"


# 2. the hub captures it on BOTH doors, and register carries it over --------

class TestHubCapture:
    def test_heartbeat_captures_through_publicIpOf(self):
        src = (API / "server.js").read_text(encoding="utf-8", errors="replace")
        body = src.split("app.post('/api/nodes/:id/heartbeat'", 1)[1]
        body = body[: body.find("\napp.")]
        assert "publicIpOf(req)" in body, (
            "the heartbeat must capture the bee's real address via publicIpOf "
            "- a raw req.ip behind Cloudflare is the CF edge box")

    def test_register_captures_through_publicIpOf(self):
        src = (API / "server.js").read_text(encoding="utf-8", errors="replace")
        body = src.split("app.post('/api/nodes/register'", 1)[1]
        body = body[: body.find("\napp.")]
        assert "publicIpOf(req)" in body, (
            "register must capture too - a fresh bee shows its address "
            "before the first heartbeat lands")

    def test_no_raw_req_ip_public_capture_remains(self):
        """The old line, gone: const public_ip = (req.ip || ...)"""
        src = (API / "server.js").read_text(encoding="utf-8", errors="replace")
        assert "const public_ip = (req.ip" not in src, (
            "the CF-edge capture must not survive anywhere")

    def test_register_carries_public_ip_across_reregister(self):
        got = _node("""
          const fs = require('fs'), os = require('os'), path = require('path');
          process.env.HIVV_NODES_FILE = path.join(
            fs.mkdtempSync(path.join(os.tmpdir(), 'hivv-pip-')), 'nodes.json');
          const Orchestrator = require('./lib/orchestrator.js');
          const orch = new Orchestrator();
          const id = 'pip-' + Date.now();
          orch.registerNode({ id, name: 'pip', hw_id: 'HW-PIP',
                              public_ip: '203.0.113.44' });
          const first = orch.nodes.get(id).public_ip;
          // a re-register that OBSERVES nothing must not blank it
          orch.registerNode({ id, name: 'pip', hw_id: 'HW-PIP' });
          const second = orch.nodes.get(id).public_ip;
          // a re-register that observes a NEW address must update it
          orch.registerNode({ id, name: 'pip', hw_id: 'HW-PIP',
                              public_ip: '203.0.113.99' });
          const third = orch.nodes.get(id).public_ip;
          orch.nodes.delete(id);
          console.log(JSON.stringify([first, second, third]));
        """)
        assert got == ["203.0.113.44", "203.0.113.44", "203.0.113.99"], (
            "registerNode REBUILDS the object - without the existing? "
            "fallback a re-register blanked public_ip until the next beat")

    def test_heartbeat_empty_observation_keeps_the_previous_address(self):
        got = _node("""
          const fs = require('fs'), os = require('os'), path = require('path');
          process.env.HIVV_NODES_FILE = path.join(
            fs.mkdtempSync(path.join(os.tmpdir(), 'hivv-pip2-')), 'nodes.json');
          const Orchestrator = require('./lib/orchestrator.js');
          const orch = new Orchestrator();
          const id = 'pip2-' + Date.now();
          orch.registerNode({ id, name: 'pip2', hw_id: 'HW-PIP2',
                              public_ip: '203.0.113.44' });
          orch.updateHeartbeat(id, {}, { public_ip: '' });
          const after = orch.nodes.get(id).public_ip;
          orch.nodes.delete(id);
          console.log(JSON.stringify(after));
        """)
        assert got == "203.0.113.44", (
            'empty string means "no observation" (local/LAN beat) - keep '
            "the last real address, never blank it")


# 3. the CLI card leads with the global address -----------------------------

class TestNodeCardAddress:
    def _card(self, monkeypatch, capsys, tmp_path, *, public_ip, lan_ip):
        cli = _load_cli()
        monkeypatch.setattr(cli, "NODES_CACHE", tmp_path / "nodes-cache.json")
        bee = {
            "id": "maria", "name": "maria", "status": "online",
            "lan_ip": lan_ip, "ip": lan_ip, "public_ip": public_ip,
            "version": "0.2.abc12345",
            "last_heartbeat": 1790000000000,
            "local_models": [],
            "location": {"city": "Moscow", "region": "Idaho",
                         "country": "United States"},
        }
        payload = {"nodes": [bee], "total": 1, "online": 1}
        monkeypatch.setattr(
            cli, "_fetch_nodes", lambda: (200, payload, "hub"))
        monkeypatch.setattr(cli, "http", lambda *a, **k: (404, {}))
        cli.cmd_node(cli.build_parser().parse_args(["node", "maria"]))
        return capsys.readouterr().out

    def test_global_address_leads(self, monkeypatch, capsys, tmp_path):
        out = self._card(monkeypatch, capsys, tmp_path,
                         public_ip="172.71.9.9", lan_ip="192.168.1.109")
        ip_line = next(l for l in out.splitlines() if "ip:" in l)
        assert ip_line.index("172.71.9.9") < ip_line.index("192.168.1.109"), (
            f"the GLOBAL address must lead - it is the one that works from "
            f"another network: {ip_line!r}")
        assert "(public)" in ip_line and "(lan)" in ip_line

    def test_null_public_ip_never_prints_None(self, monkeypatch, capsys,
                                              tmp_path):
        """/api/control/nodes sends public_ip: null for a bee that has never
        beaten - the key EXISTS, so get('public_ip', '?') returned None."""
        out = self._card(monkeypatch, capsys, tmp_path,
                         public_ip=None, lan_ip="192.168.1.109")
        assert "None (public)" not in out, out
        assert "None" not in out, f"a null address must render as absent: {out}"
        ip_line = next(l for l in out.splitlines() if "ip:" in l)
        assert "192.168.1.109" in ip_line

    def test_card_shows_city_region_country(self, monkeypatch, capsys,
                                            tmp_path):
        out = self._card(monkeypatch, capsys, tmp_path,
                         public_ip="172.71.9.9", lan_ip="192.168.1.109")
        loc_block = out.split("location", 1)[-1]
        for part in ("Moscow", "Idaho", "United States"):
            assert part in loc_block, f"location must carry {part}: {loc_block}"


# 4. the website shows the global address and the full place ----------------

class TestWebsiteDisplays:
    def test_nodes_page_leads_with_public_ip(self):
        src = (REPO / "public_html" / "nodes.html").read_text(
            encoding="utf-8", errors="replace")
        assert "node.public_ip || node.lan_ip" in src, (
            "the roster card must lead with the GLOBAL address")
        assert "escapeHtml(node.public_ip" in src

    def test_nodes_page_location_carries_the_region(self):
        src = (REPO / "public_html" / "nodes.html").read_text(
            encoding="utf-8", errors="replace")
        assert "node.location.region" in src, (
            "city, country alone is ambiguous - Moscow is in Idaho AND "
            "Russia; the region disambiguates the town")

    def test_command_center_shows_public_ip(self):
        src = (REPO / "public_html" / "command-center.html").read_text(
            encoding="utf-8", errors="replace")
        assert "n.public_ip || n.ip" in src, (
            "the operator's IP column must lead with the real address")

    def test_control_page_shows_public_ip(self):
        src = (REPO / "public_html" / "control.html").read_text(
            encoding="utf-8", errors="replace")
        assert "nd.public_ip || nd.ip" in src

    def test_track_address_row_carries_public_ip(self):
        src = (REPO / "public_html" / "js" / "track.js").read_text(
            encoding="utf-8", errors="replace")
        assert "node.public_ip" in src, (
            "the per-bee address row must include the global address")

    def test_track_roster_location_carries_the_region(self):
        src = (REPO / "public_html" / "js" / "track.js").read_text(
            encoding="utf-8", errors="replace")
        assert "n.location.region" in src

    def test_bee_page_location_carries_the_country(self):
        src = (REPO / "public_html" / "bee.html").read_text(
            encoding="utf-8", errors="replace")
        assert "data.country_name || data.country" in src, (
            "the visitor's location line had city+region+postal but no "
            "country")


# 5. the docstring that used to pin the bug as fact -------------------------

class TestStaleClaimsGone:
    def test_direct_messaging_docstring_no_longer_pins_the_cf_edge(self):
        src = (REPO / "tests" / "test_direct_messaging.py").read_text(
            encoding="utf-8", errors="replace")
        assert "is still the HUB'S Cloudflare edge IP" not in src, (
            "public_ip is now the bee's own address - the docstring must "
            "not describe the fixed bug as current behaviour")


if __name__ == "__main__":
    sys.exit(pytest.main([__file__, "-q"]))
