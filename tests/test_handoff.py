#!/usr/bin/env python3
"""Peer-handoff: the ticket contract and the wiring that carries an ask P2P.

WHAT THIS SHIPS
───────────────
"hivv ask" has two paths today: DIRECT (streams, needs a routable address)
and HUB RELAY (works for anyone, but the payload rides hivv.org twice and
lands store-and-forward). The handoff is the middle path: the hub only
INTRODUCES — it ranks roster-truth caller→peer→target paths and signs a
60s ticket with the PEER's node secret — then the caller dials the peer
directly and streams. The payload never touches hivv.org. Every failure
falls through to the hub relay, so this layer can only ever ADD a path.

THE SECURITY MODEL (all pinned below)
─────────────────────────────────────
* only the hub can mint a ticket (it knows every node's secret)
* only the named peer can verify it (the peer field is inside the signed
  canonical — a ticket minted for another bee fails the signature check)
* the signed t_addr/t_port is the SSRF boundary: the peer dials ONLY what
  the hub signed, never an address from the request body
* one request per ticket (req_hash) · 60s expiry · single-use nonce
* the canonical is newline-joined SCALARS, never JSON — the key-order trap
  that broke every cli_update plan (masjid 2026-11-14). Both languages pin
  the SAME vector: this file and api/tests/handoff.test.js.

Run:
    python3 -m pytest tests/test_handoff.py -q
"""

from __future__ import annotations

import hashlib
import hmac
import importlib.util
import sys
from pathlib import Path

import pytest

REPO = Path(__file__).resolve().parents[1]
CLI = REPO / "public_html" / "hivv-cli.py"

# The cross-language vector — api/lib/handoff.js repeats it in its header and
# api/tests/handoff.test.js asserts the JS half. Change it on one side only
# and one of the two suites goes red: that is the point.
VECTOR_SECRET = "peer-secret-0123456789"
VECTOR_TICKET = {
    "peer": "beeA", "target": "beeB", "t_addr": "192.168.1.50",
    "t_port": 8080, "req_hash": "f" * 64, "exp": 1797300000,
    "nonce": "cafe1234",
}
VECTOR_SIG = "d023e781886d55605aac4f7acb1fe5cd97f8c44ff74d0738a838bfdaa1bffdcd"


def _load_cli():
    spec = importlib.util.spec_from_file_location("hivv_cli_handoff", CLI)
    mod = importlib.util.module_from_spec(spec)
    sys.modules["hivv_cli_handoff"] = mod
    sys.argv = ["hivv"]
    try:
        spec.loader.exec_module(mod)
    except SystemExit:
        pass
    return mod


@pytest.fixture(scope="module")
def cli():
    return _load_cli()


def _src() -> str:
    return CLI.read_text(encoding="utf-8", errors="replace")


def _sign(mod, ticket, secret=VECTOR_SECRET) -> str:
    return hmac.new(secret.encode(), mod._handoff_canonical(ticket).encode("utf-8"),
                    hashlib.sha256).hexdigest()


class TestTicketContract:
    def test_cross_language_vector(self, cli):
        """THE pin: Python must produce the byte-identical HMAC the JS hub
        mints. Newline-joined scalars, no JSON, no key-order ambiguity."""
        assert _sign(cli, VECTOR_TICKET) == VECTOR_SIG

    def test_canonical_is_newline_joined_scalars_not_json(self, cli):
        canon = cli._handoff_canonical(VECTOR_TICKET)
        assert "\n" in canon and "{" not in canon, "the canonical must never be JSON"
        assert canon.split("\n") == [
            "beeA", "beeB", "192.168.1.50", "8080", "f" * 64,
            "1797300000", "cafe1234",
        ]

    def test_int_fields_are_stringified_not_float(self, cli):
        """8080 must sign as '8080', never '8080.0' — a float in the canonical
        is exactly how two languages stop agreeing."""
        assert "8080" in cli._handoff_canonical(VECTOR_TICKET)
        assert "8080.0" not in cli._handoff_canonical(VECTOR_TICKET)

    def test_verify_accepts_a_fresh_ticket(self, cli):
        req = {"messages": [{"role": "user", "content": "hi"}],
               "max_tokens": 500, "stream": True}
        t = dict(VECTOR_TICKET, req_hash=cli._handoff_req_hash(req), exp=10**10)
        assert cli._handoff_verify(VECTOR_SECRET, t, _sign(cli, t), req) is None

    def test_verify_rejects_the_wrong_secret(self, cli):
        req = {"messages": [{"role": "user", "content": "hi"}]}
        t = dict(VECTOR_TICKET, req_hash=cli._handoff_req_hash(req), exp=10**10)
        assert cli._handoff_verify("not-the-peer", t, _sign(cli, t), req) == "bad signature"

    def test_verify_rejects_a_tampered_request(self, cli):
        """req_hash binds the ticket to ONE request — a captured ticket must
        not carry a different prompt."""
        req = {"messages": [{"role": "user", "content": "hi"}]}
        t = dict(VECTOR_TICKET, req_hash=cli._handoff_req_hash(req), exp=10**10)
        sig = _sign(cli, t)
        other = {"messages": [{"role": "user", "content": "different"}]}
        assert cli._handoff_verify(VECTOR_SECRET, t, sig, other) == "request mismatch"

    def test_verify_rejects_an_expired_ticket(self, cli):
        req = {"messages": [{"role": "user", "content": "hi"}]}
        t = dict(VECTOR_TICKET, req_hash=cli._handoff_req_hash(req), exp=5)
        # signed correctly — expiry alone must be what refuses it
        assert cli._handoff_verify(VECTOR_SECRET, t, _sign(cli, t), req) == "expired"

    def test_verify_rejects_a_non_dict_ticket(self, cli):
        assert cli._handoff_verify(VECTOR_SECRET, "not a dict", "sig", {}) == "bad ticket"
        assert cli._handoff_verify(VECTOR_SECRET, VECTOR_TICKET, None, {}) == "bad ticket"

    def test_nonce_is_single_use(self, cli):
        assert cli._handoff_burn("nonce-a", 10**10) is True
        assert cli._handoff_burn("nonce-a", 10**10) is False, "a replayed ticket must be refused"

    def test_req_hash_is_order_independent(self, cli):
        """sort_keys means the same request hashes the same however the dict
        was built — the caller and the peer construct it separately."""
        a = {"messages": [{"role": "user", "content": "x"}], "stream": True, "max_tokens": 500}
        b = {"max_tokens": 500, "stream": True, "messages": [{"role": "user", "content": "x"}]}
        assert cli._handoff_req_hash(a) == cli._handoff_req_hash(b)


class TestSourceWiring:
    """The integration points, pinned by shape (the repo's pattern): a future
    refactor that drops one of them goes red here, not in production."""

    def test_handoff_is_tried_before_the_hub_relay(self):
        """Order is the feature: handoff streams and never touches hivv.org,
        so it must come BEFORE the relay fallback, not after."""
        src = _src()
        handoff = src.find("_handoff_chat_to_bee(match, msg")
        relay = src.find("# Fallback: the HUB RELAY")
        assert handoff != -1, "cmd must call the handoff before the relay"
        assert relay != -1, "the relay fallback marker moved"
        assert handoff < relay, "handoff must be attempted BEFORE the hub relay"

    def test_handoff_failure_falls_through_to_relay(self):
        """The handoff can only ADD a path: the call sits in an if-block that
        returns on success, so False falls out to the relay below."""
        src = _src()
        # the CALL site (the definition contains no "if"), inside cmd
        i = src.find("if _handoff_chat_to_bee(match, msg")
        assert i != -1, "the call must sit in an if-guarded block"
        window = src[i:i + 500]
        assert "return" in window, "a successful handoff must return"

    def test_handoff_failures_land_in_the_tx_error_list(self):
        """--json must show the whole chain: reasons go to sink=tx["errors"]."""
        assert 'sink=tx["errors"]' in _src()

    def test_register_announces_the_handoff_port(self):
        src = _src()
        reg = src[src.find('body = {"id": stable_id'):src.find('code, payload = http("POST", "/api/nodes/register"')]
        assert '"handoff_port"' in reg, "register must announce the carrier port"
        assert "HANDOFF_PORT if _handoff_active() else 0" in reg, (
            "0 when not listening — the hub must never offer a dead carrier")

    def test_heartbeat_reannounces_the_handoff_port(self):
        """Same law as tools_port: the heartbeat is the truth, so a stopped
        listener clears the announcement instead of leaving a stale port."""
        src = _src()
        hb = src[src.find('"tools": _tools_hb'):src.find('"tools": _tools_hb') + 700]
        assert '"handoff_port"' in hb, "heartbeat must re-announce the carrier port"

    def test_listener_follows_the_state_flag_every_cycle(self):
        """Enabling handoff must take effect within one heartbeat — the sync
        runs in the loop, not just at startup."""
        src = _src()
        loop_start = src.find("while not stop_event.is_set():")
        loop = src[loop_start:loop_start + 4000]
        assert "_handoff_sync(st)" in loop, "the agent loop must sync the listener each cycle"

    def test_listener_starts_before_register(self):
        """The FIRST register already carries the port when handoff is on."""
        src = _src()
        sync = src.find("_handoff_sync(read_state() or {})")
        reg = src.find('body = {"id": stable_id')
        assert sync != -1 and sync < reg, "sync must run before the register body is built"

    def test_the_command_is_registered_everywhere(self):
        src = _src()
        assert 'sub.add_parser("handoff"' in src, "the parser entry"
        assert '"handoff":         "cmd_handoff"' in src, "the COMMANDS dispatch"
        assert "def cmd_handoff(args)" in src, "the handler"

    def test_the_listener_refuses_without_a_node_secret(self):
        """A box that never enrolled must not carry traffic for strangers."""
        src = _src()
        fwd = src[src.find("def _handoff_start"):src.find("def _handoff_sync")]
        assert "not enrolled (no node_secret)" in fwd

    def test_the_peer_dials_only_the_signed_target(self):
        """THE SSRF law: the dial URL is built from ticket t_addr/t_port,
        never from anything in the request body."""
        src = _src()
        fwd = src[src.find("def _handoff_start"):src.find("def _handoff_sync")]
        assert 'url = f"http://{t_addr}:{t_port}/v1/chat/completions"' in fwd
        assert "never an address from the body" in fwd
