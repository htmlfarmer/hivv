#!/usr/bin/env python3
"""Regression tests: what transport does `hivv ask <bee>` actually use?

THE QUESTION THIS ANSWERS (asked 2026-11-22)
──────────────────────────────────────────────
"Does DIRECT messaging work outside a local home network? Is it tested and
proven?"

THE ANSWER (this file said a flat NO on 2026-11-22 — that was true then,
and it is why the RELAY fallbacks below exist)
──────────────────────────────────────────────────────────────────────────
DIRECT now crosses networks — but ONLY over tailscale, only when both ends
advertise an address, and only when THIS box has a tunnel up. Everything
else falls back to RELAY exactly as it did before. How that is wired:

  1. A bee advertises its LAN address AND, when it has one, its Tailscale
     IPv4 — both in the heartbeat (`m["lan_ip"]`, `m["tailscale_ip"]`) and
     at register. The VPN address is heartbeat-TRUTH: it is always sent,
     empty string included, so a bee that logs out of tailscale clears it
     instead of leaving peers dialing a dead 100.x forever.
         public_html/hivv-cli.py → _tailscale_ip()  (cached 5 min,
         failures cached too — a box with no tailscale pays nothing)
     The `public_ip` field used to be the HUB'S Cloudflare edge IP
     (fixed 2026-12-09 — it is now the bee's own address, captured from
     CF-Connecting-IP; see tests/test_public_ip.py).

  2. The direct path dials through `_dial_ip(node)` — VPN first, then
     LAN, then the registered ip:
         cmd_node_chat → ip = _dial_ip(match)
     The VPN wins ONLY when both ends have one: a peer's 100.x is
     unroutable if our own tailscale is down, so preferring it
     unconditionally would break every direct path on a box that never
     installed it. When ours IS up, tailscale picks the best path itself
     (over the LAN when that is faster), so preferring it never costs a
     same-subnet bee its directness.

  3. Tailscale IS a transport now (it used to be only a firewall rule —
     `hivv firewall --apply --mode tailscale` opens 100.64.0.0/10, and
     until 2026-11-28 nothing advertised or dialed a 100.x address, so an
     off-LAN bee still went via RELAY). Tests below pin both halves: the
     advertisement and the preference.

  4. What DOES work across networks is the RELAY: the hub pushes an
     `inference_job` into the bee's long-poll inbox, the bee runs it
     locally, and POSTs the result back. Verified live:
         relay to masjid → ok in 21.5s
         relay to yalla   → ok in 46.6s
     This works behind NAT because the BEE dials OUT to the hub.

So the contract is:
  * same LAN            → DIRECT (fast, no hub in the path)
  * both on tailscale   → DIRECT over 100.x, even across networks
  * different LAN, no VPN → RELAY through the hub (works behind NAT)
  * localhost-bound     → RELAY (direct can NEVER work — the model refuses LAN)
  * volunteer OFF       → relay is REFUSED (403) — the bee is firewalled off

The VPN row is preferred only when BOTH ends advertise an address AND this
box has a tunnel up — see `_dial_ip`. Otherwise it degrades to exactly the
behaviour above, so a hive with no VPN behaves as it always did.

These tests pin that behavior so a future change cannot quietly turn
"direct" into a lie (the old `/api/chat {provider: name}` bug answered
from a DIFFERENT bee and printed it as the named one).

Run:
    python3 -m pytest tests/test_direct_messaging.py -q
"""

from __future__ import annotations

import ast
import importlib.util
import re
import sys
from pathlib import Path

REPO = Path(__file__).resolve().parents[1]
CLI = REPO / "public_html" / "hivv-cli.py"


def _load_cli():
    spec = importlib.util.spec_from_file_location("hivv_cli_transport", CLI)
    mod = importlib.util.module_from_spec(spec)
    sys.argv = ["hivv"]
    try:
        spec.loader.exec_module(mod)
    except SystemExit:
        pass
    return mod


class TestDirectDialsOneChosenAddress:
    """The direct path dials ONE address, chosen by `_dial_ip` — and says so.

    It used to be LAN-only by construction (`match.get("lan_ip")`); now the
    choice is VPN-first-when-both-ends-have-one, falling back to LAN. What
    must NOT change is that there is exactly one address variable, that it is
    chosen (not guessed per-call-site), and that `_local_ip` itself still
    discovers only the LAN address."""

    def test_local_ip_discovers_only_the_lan_address(self):
        """`_local_ip` must stay LAN-only — it is the fallback, and a wrong
        answer here makes `ask` hang on an unroutable address.

        The VPN address is a SEPARATE, explicit discovery (`_tailscale_ip`),
        never folded into this one: mixing them would mean a box without
        tailscale silently inherits whatever its `ip route` claims."""
        src = CLI.read_text(encoding="utf-8", errors="replace")
        body = src.split("def _local_ip(", 1)[1].split("\ndef ", 1)[0]
        assert "lan_ip" in src
        # _local_ip must not try to discover a tailscale/public address
        for bad in ("tailscale ip", "api.ipify", "ifconfig.me"):
            assert bad not in body, (
                f"_local_ip must stay LAN-only (found {bad!r})")

    def test_direct_path_dials_one_chosen_address(self):
        """Exactly one address variable, chosen by `_dial_ip` — not a raw
        per-call-site lookup (which is how the VPN path stayed unreachable
        for so long: nine call sites each reading lan_ip or ip)."""
        src = CLI.read_text(encoding="utf-8", errors="replace")
        body = src.split("def cmd_node_chat(", 1)[1].split("\ndef ", 1)[0]
        assert "_dial_ip(" in body, (
            "the direct path must choose its address through _dial_ip")
        # and without a local tunnel it must still resolve to the LAN address
        cli = _load_cli()
        cli._tailscale_ip = lambda: ""
        assert cli._dial_ip({"lan_ip": "192.168.1.209"}) == "192.168.1.209", (
            "no VPN -> the LAN address, exactly as before")

    def test_direct_path_preflights_tcp_before_claiming_success(self):
        """Never print 'chatting with X' for a port that refuses."""
        src = CLI.read_text(encoding="utf-8", errors="replace")
        body = src.split("def cmd_node_chat(", 1)[1].split("\ndef ", 1)[0]
        assert "_tcp_ok(" in body, (
            "the direct path must TCP-preflight before dialling")

    def test_self_is_swapped_to_loopback(self):
        """Asking your OWN bee must use 127.0.0.1 — a model bound to
        localhost refuses its own LAN IP (the yalla/ashy bug)."""
        src = CLI.read_text(encoding="utf-8", errors="replace")
        body = src.split("def cmd_node_chat(", 1)[1].split("\ndef ", 1)[0]
        assert 'ip = "127.0.0.1"' in body, (
            "asking your own bee must swap to loopback")
        # ...and it must compare against BOTH of our addresses. `ip` is now
        # chosen by _dial_ip and can be our 100.x, which never equals
        # _local_ip() — checking only the LAN address silently drops this
        # fallback on a tunnelled box, which is exactly the case it exists
        # for (a localhost-bound model refusing a non-loopback address).
        assert "_tailscale_ip()" in body, (
            "the self-swap must consider the VPN address too, or a self-ask"
            " on a tunnelled box dials 100.x instead of 127.0.0.1")


class TestRelayIsTheOffLanPath:
    """The relay is what makes off-LAN work — pin that it exists."""

    def test_relay_helper_exists_and_pins_a_node_id(self):
        mod = _load_cli()
        assert hasattr(mod, "_relay_chat_to_bee")
        src = CLI.read_text(encoding="utf-8", errors="replace")
        body = src.split("def _relay_chat_to_bee(", 1)[1].split("\ndef ", 1)[0]
        assert '"node_id": node_id' in body, (
            "the relay MUST pin a node_id — an unpinned relay answers from "
            "whichever bee is free and lies about who answered")

    def test_relay_reports_failure_instead_of_silence(self):
        mod = _load_cli()
        src = CLI.read_text(encoding="utf-8", errors="replace")
        body = src.split("def _relay_chat_to_bee(", 1)[1].split("\ndef ", 1)[0]
        assert "failed" in body and "refused" in body, (
            "the relay must distinguish 'refused' from 'failed'")

    def test_relay_never_spoofs_the_provider_field(self):
        """THE OLD LIE: `/api/chat {provider: <bee-name>}` never matched a
        provider (providers are endpoint names like 'ashy:8090'), so the
        router answered from a DIFFERENT bee and printed it as the named
        one. The relay path must not reintroduce that.

        We inspect the CODE (the AST), not the text — the docstring
        deliberately MENTIONS the old bug, and prose is not behaviour.
        """
        mod = _load_cli()
        tree = ast.parse(CLI.read_text(encoding="utf-8", errors="replace"))
        fn = None
        for node in ast.walk(tree):
            if isinstance(node, ast.FunctionDef) and node.name == "_relay_chat_to_bee":
                fn = node
                break
        assert fn is not None, "_relay_chat_to_bee not found"

        # Any dict KEY named "provider" in the relay body would be the bug.
        provider_keys = []
        for node in ast.walk(fn):
            if isinstance(node, ast.Dict):
                for k in node.keys:
                    if isinstance(k, ast.Constant) and k.value == "provider":
                        provider_keys.append(node.lineno)
        assert not provider_keys, (
            f"the relay must NOT send a 'provider' field (lines {provider_keys}) "
            "— it silently answers from the wrong bee")

    def test_relay_fallback_exists_in_the_ask_command(self):
        src = CLI.read_text(encoding="utf-8", errors="replace")
        body = src.split("def cmd_node_chat(", 1)[1].split("\ndef ", 1)[0]
        assert "_relay_chat_to_bee(" in body, (
            "`hivv ask` must fall back to the relay when direct fails")


class TestTransportIsReportedHonestly:
    """The transport must be visible — a user must never be misled about
    which path carried their message."""

    def test_the_transaction_reports_the_transport(self):
        src = CLI.read_text(encoding="utf-8", errors="replace")
        body = src.split("def cmd_node_chat(", 1)[1].split("\ndef ", 1)[0]
        assert '"transport"' in body, (
            "the transaction must report the transport used")

    def test_relay_transport_is_labelled(self):
        src = CLI.read_text(encoding="utf-8", errors="replace")
        body = src.split("def cmd_node_chat(", 1)[1].split("\ndef ", 1)[0]
        assert "relay" in body, (
            "the relay path must be labelled as relay in the output")


class TestTailscaleIsATransport:
    """Tailscale is a TRANSPORT, not just a firewall rule (2026-11-28).

    Before: the firewall opened 100.64.0.0/10 and nothing advertised or
    dialed a 100.x address, so an off-LAN bee still went via RELAY.

    THE LESSON FROM THE OLD TEST IN THIS SLOT: it was written to FAIL once
    someone wired the transport up — and it PASSED anyway after the
    implementation, because it matched a LITERAL (`match.get("tailscale_ip")`)
    while the real code routes through `_dial_ip()`. A helper indirection
    made a designed-to-fail test blind. These assert the BEHAVIOUR instead,
    by calling the real function with the tunnel forced up and forced down.
    """

    def test_tailscale_firewall_mode_exists(self):
        src = CLI.read_text(encoding="utf-8", errors="replace")
        assert "100.64.0.0/10" in src, (
            "the tailscale firewall mode must keep allowing the VPN range")

    def test_cmd_node_chat_chooses_its_address_through_the_helper(self):
        """The pinned site: hivv ask <bee> must not dial a raw lan_ip."""
        src = CLI.read_text(encoding="utf-8", errors="replace")
        body = src.split("def cmd_node_chat(", 1)[1].split("\ndef ", 1)[0]
        assert '"http://{ip}:{port}/v1/chat/completions"' in body, (
            "the direct path must still dial one ip variable")
        assert "_dial_ip(" in body, (
            "cmd_node_chat must pick its address through _dial_ip — a raw "
            "lan_ip lookup means an off-LAN bee still goes via RELAY")

    def test_prefers_the_vpn_when_both_ends_have_one(self):
        cli = _load_cli()
        cli._tailscale_ip = lambda: "100.99.145.121"   # our tunnel is up
        got = cli._dial_ip({"tailscale_ip": "100.64.244.93",
                            "lan_ip": "192.168.1.209"})
        assert got == "100.64.244.93", (
            f"both ends have a VPN address, so the tunnel must win, got {got}")

    def test_falls_back_to_lan_when_we_have_no_tunnel(self):
        """THE SAFETY PROPERTY.

        A peer 100.x is UNROUTABLE if our own tailscale is down — preferring
        it unconditionally would break every direct path on a box that never
        installed tailscale. So the preference is conditional on OUR tunnel,
        and without it the behaviour is exactly what it was before.
        """
        cli = _load_cli()
        cli._tailscale_ip = lambda: ""          # no tunnel on this box
        got = cli._dial_ip({"tailscale_ip": "100.64.244.93",
                            "lan_ip": "192.168.1.209"})
        assert got == "192.168.1.209", (
            f"with no local tunnel a VPN address must NOT be dialed, got {got}")

    def test_ignores_a_peer_with_no_vpn(self):
        cli = _load_cli()
        cli._tailscale_ip = lambda: "100.99.145.121"
        assert cli._dial_ip({"lan_ip": "192.168.1.33"}) == "192.168.1.33"

    def test_still_falls_back_when_nobody_has_anything(self):
        cli = _load_cli()
        cli._tailscale_ip = lambda: ""
        assert cli._dial_ip({"ip": "10.0.0.7"}) == "10.0.0.7"

    def test_the_heartbeat_advertises_it_and_can_clear_it(self):
        """The roster can only carry what the bee sends.

        ALWAYS sent, empty string included: the heartbeat is the truth, so a
        bee that logs out of tailscale clears its address instead of leaving
        peers dialing a dead 100.x forever. (lan_ip is register-only, which
        is exactly the staleness this avoids.)
        """
        src = CLI.read_text(encoding="utf-8", errors="replace")
        assert 'm["tailscale_ip"] = _tailscale_ip()' in src, (
            "the heartbeat must advertise tailscale_ip (empty when absent)")
        assert '"tailscale_ip": metrics.get("tailscale_ip")' in src, (
            "register must carry it too — a bee that never re-heartbeats "
            "still needs to be dialable")

    def test_the_roster_publishes_it(self):
        routes = (REPO / "api" / "routes" / "control-routes.js").read_text(
            encoding="utf-8")
        assert "tailscale_ip: n.tailscale_ip" in routes, (
            "/api/control/nodes must publish tailscale_ip or no peer can "
            "discover the address to dial")


if __name__ == "__main__":
    import pytest

    sys.exit(pytest.main([__file__, "-v"]))
