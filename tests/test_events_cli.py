"""tests/test_events_cli.py — hivv events: the C2 leftover, finally built.

The API (GET /api/hive/events: 5 seeded events, today_multiplier,
today_label) shipped 2026-09-28; the backlog's C2 note says the CLI command
was "nice-to-have, not yet built". These tests pin the door itself:
print path, JSON passthrough, graceful death on a bad hub, and — through a
DEAD hub subprocess — that parser + dispatch actually route "events"
(an unregistered name would be argparse's "invalid choice", and a crash
would be a Traceback: neither may appear).
"""

from __future__ import annotations

import argparse
import importlib.util
import json
import os
import subprocess
import sys
import tempfile
from pathlib import Path

import pytest

REPO = Path(__file__).resolve().parents[1]
CLI = REPO / "public_html" / "hivv-cli.py"

# Isolate state + point at a DEAD hub BEFORE the module computes its paths
# (the env-leaker law — the same dance test_submission.py does).
_PRE_STATE = os.environ.get("HIVV_STATE_DIR")
_PRE_HUB = os.environ.get("HIVV_HUB")
_SUB_STATE = tempfile.mkdtemp(prefix="hivv-events-test-")
_SUB_HUB = "http://127.0.0.1:1"          # dead port: fast-fail, offline
os.environ["HIVV_STATE_DIR"] = _SUB_STATE
os.environ["HIVV_HUB"] = _SUB_HUB


@pytest.fixture(scope="module", autouse=True)
def _restore_env_after_this_module():
    os.environ["HIVV_STATE_DIR"] = _SUB_STATE
    os.environ["HIVV_HUB"] = _SUB_HUB
    yield
    if _PRE_STATE is None:
        os.environ.pop("HIVV_STATE_DIR", None)
    else:
        os.environ["HIVV_STATE_DIR"] = _PRE_STATE
    if _PRE_HUB is None:
        os.environ.pop("HIVV_HUB", None)
    else:
        os.environ["HIVV_HUB"] = _PRE_HUB


def _load_cli():
    spec = importlib.util.spec_from_file_location("hivv_cli_eventstest", CLI)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


cli = _load_cli()

FIXTURE = {
    "active_events": [{
        "slug": "golden-weekend", "name": "golden weekend",
        "description": "1.5x all weekend long", "badge": "🎉",
        "start_date": "2026-11-28", "end_date": "2026-11-30",
        "multiplier": 1.5, "active": True,
    }],
    "upcoming_events": [{
        "slug": "full-moon", "name": "full moon", "description": "",
        "badge": "🌕", "start_date": "2026-12-04",
        "end_date": "2026-12-05", "multiplier": 1.5,
    }],
    "today_multiplier": 1.5,
    "today_label": "1.5× honey today!",
}


def _ns(json_output: bool = False) -> argparse.Namespace:
    return argparse.Namespace(json_output=json_output)


class TestEventsCommand:
    def test_prints_today_label_active_and_upcoming(self, monkeypatch, capsys):
        monkeypatch.setattr(cli, "http", lambda *a, **k: (200, FIXTURE))
        cli.cmd_events(_ns())
        out = capsys.readouterr().out
        assert "1.5× honey today!" in out
        assert "golden weekend" in out and "×1.5" in out
        assert "2026-11-28" in out
        assert "up next" in out and "full moon" in out

    def test_json_passthrough_is_the_raw_body(self, monkeypatch, capsys):
        monkeypatch.setattr(cli, "http", lambda *a, **k: (200, FIXTURE))
        cli.cmd_events(_ns(json_output=True))
        data = json.loads(capsys.readouterr().out)
        assert data["today_multiplier"] == 1.5
        assert data["active_events"][0]["slug"] == "golden-weekend"

    def test_no_active_events_says_so_honestly(self, monkeypatch, capsys):
        body = dict(FIXTURE, active_events=[], today_multiplier=1.0,
                    today_label="no active multiplier")
        monkeypatch.setattr(cli, "http", lambda *a, **k: (200, body))
        cli.cmd_events(_ns())
        out = capsys.readouterr().out
        assert "no active events right now" in out

    def test_bad_hub_dies_gracefully(self, monkeypatch):
        monkeypatch.setattr(cli, "http", lambda *a, **k: (503, {"error": "not ready"}))
        with pytest.raises(SystemExit):
            cli.cmd_events(_ns())


def test_parser_and_dispatch_route_the_name_without_a_crash():
    """Subprocess against the DEAD hub: an unregistered command would show
    argparse's 'invalid choice'; a registered one fails at the CONNECTION —
    gracefully, with no Traceback. Zero network (dead port fast-fails)."""
    env = dict(os.environ)
    p = subprocess.run([sys.executable, str(CLI), "events", "--json"],
                       capture_output=True, text=True, timeout=60, env=env)
    out = ((p.stdout or "") + (p.stderr or "")).lower()
    assert "invalid choice" not in out, "events is not registered in the parser"
    assert p.returncode != 0, "dead hub must not read as success"
    assert "traceback" not in out, "command must die gracefully, never crash"
