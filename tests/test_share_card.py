#!/usr/bin/env python3
"""C5 — share-card consent: the bee gets to say no to a rendered card.

Three legs, each pinned at the layer that could break it:

1. BEHAVIOURAL (CLI): `hivv share --card-off` / `--card-on` write the flag
   into state — the path that feeds register + every heartbeat. No node_id
   needed: consent must be saveable before the bee ever registers.
2. SOURCE (hub): the flag's journey — register default (absent = allowed =
   today's links keep working), heartbeat override, BOTH card routes
   checking consent, the PNG door's sharp fallback with its honest 415.
3. The law: an opted-out bee 404s on svg AND png (the refusal is about
   being rendered, not about which bytes come back).

Run: python3 -m pytest tests/test_share_card.py -q
"""

from __future__ import annotations

import importlib.util
import sys
from pathlib import Path

import pytest

REPO = Path(__file__).resolve().parents[1]
CLI = REPO / "public_html" / "hivv-cli.py"


@pytest.fixture()
def cli(tmp_path, monkeypatch):
    """The CLI module on an isolated state dir and a DEAD hub (no network)."""
    monkeypatch.setenv("HIVV_STATE_DIR", str(tmp_path / "state"))
    monkeypatch.setenv("HIVV_HUB", "http://127.0.0.1:1")
    spec = importlib.util.spec_from_file_location("hivv_cli_share_card", CLI)
    mod = importlib.util.module_from_spec(spec)
    sys.argv = ["hivv"]
    try:
        spec.loader.exec_module(mod)
    except SystemExit:
        pass
    return mod


# ── 1. the flag round-trips through state ───────────────────────────────────

def test_card_off_and_on_roundtrip(cli, capsys):
    cli.main(["share", "--card-off"])
    assert cli.read_state().get("share_card") is False
    out = capsys.readouterr().out
    assert "share cards OFF" in out, out
    # the confirmation names the door that starts refusing
    assert "share-card" in out, out

    cli.main(["share", "--card-on"])
    assert cli.read_state().get("share_card") is True
    assert "share cards ON" in capsys.readouterr().out


def test_default_is_allowed_when_never_touched(cli):
    # No flag written = the key is absent = the hub's "absent → true".
    # Today's card links must survive this feature shipping.
    assert "share_card" not in cli.read_state()


def test_consent_parses_as_its_own_flags(cli):
    a = cli.build_parser().parse_args(["share", "--card-off"])
    assert a.card_off is True and a.card_on is False and a.card is False
    b = cli.build_parser().parse_args(["share", "--card-on"])
    assert b.card_on is True and b.card_off is False
    c = cli.build_parser().parse_args(["share", "--card"])
    assert c.card is True and c.card_off is False


# ── 2. the flag's journey, pinned in source ────────────────────────────────

def test_cli_announces_the_flag_on_register_and_heartbeat():
    src = CLI.read_text(encoding="utf-8", errors="replace")
    # both bodies carry it — a bee that never re-registers still lands it
    assert src.count('"share_card": st.get("share_card", True)') == 2, (
        "register AND heartbeat must both announce the consent flag"
    )


def test_hub_default_is_allowed_and_heartbeat_overrides():
    orch = (REPO / "api" / "lib" / "orchestrator.js").read_text(encoding="utf-8")
    # register: absent (old agents) → true → today's behaviour
    assert "share_card: nodeData.share_card ?? existing?.share_card ?? true" in orch
    # heartbeat: defined → applied; absent → left alone
    assert "node.share_card = data.share_card !== false" in orch


def test_both_card_routes_check_consent_before_rendering():
    routes = (REPO / "api" / "routes" / "honey-routes.js").read_text(encoding="utf-8")
    assert routes.count("this bee opted out of share cards") == 2, (
        "svg AND png must both refuse an opted-out bee"
    )
    # consent precedes the profile fetch in both handlers (a refusal must
    # not depend on stats existing)
    svg_i = routes.index("router.get('/share-card/:node_id.svg'")
    png_i = routes.index("router.get('/share-card/:node_id.png'")
    for start in (svg_i, png_i):
        chunk = routes[start:start + 700]
        assert chunk.index("shareCardAllowed") < chunk.index("honey.profile"), (
            "consent must be checked BEFORE the stats fetch"
        )


def test_png_door_is_honest_about_the_missing_dependency():
    routes = (REPO / "api" / "routes" / "honey-routes.js").read_text(encoding="utf-8")
    # lazy require (a local-first clone with no npm install must still boot)
    assert "try { sharp = require('sharp'); } catch" in routes
    # and it says what to do instead of stack-tracing
    assert "415" in routes and "npm install sharp" in routes
    # the SVG is named as the no-dependency path
    assert "the SVG card needs nothing" in routes


def test_sharp_is_declared_but_optional_at_runtime():
    pkg = (REPO / "api" / "package.json").read_text(encoding="utf-8")
    assert '"sharp":' in pkg, "sharp should be declared so deploy installs it"
