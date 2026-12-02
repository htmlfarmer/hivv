"""hivv stats <window> — the time windows, and where the numbers come from.

The command answers two different questions depending on whether you name a
window, and getting that boundary wrong is how a stats command starts lying:

  * NO window  -> the gateway's in-memory lifetime counters
                  (routed_requests / routed_tokens, reset on restart)
  * A window   -> the DURABLE request ledger, sliced by time, which is the
                  only source that can be asked about a period that has
                  ALREADY ENDED. "stats today" at 23:59 and at 00:01 must
                  not return the same numbers.

Three things are pinned here:

  1. the window resolver is a pure function (no gateway, no network), so
     every name, every error and the half-open boundary are testable;
  2. the CLI asks ONE door — /api/control/stats — and never the
     operator-gated /api/provenance/stats, because the CLI reaches the hub
     over the PUBLIC domain where the hub's localhost bypass does not apply
     and that door answers 403 without HIVV_CONTROL_TOKEN;
  3. a window that cannot be read degrades to LIFETIME counters, loudly —
     never to a table full of zeros, which would read as "measured zero"
     when the truth is "no data".
"""
import importlib.util
import sys
from datetime import datetime, timezone
from pathlib import Path

import pytest

REPO = Path(__file__).resolve().parents[1]
CLI_PATH = REPO / "public_html" / "hivv-cli.py"

spec = importlib.util.spec_from_file_location("hivv_cli_stats_windows", CLI_PATH)
hivv = importlib.util.module_from_spec(spec)
sys.modules["hivv_cli_stats_windows"] = hivv
spec.loader.exec_module(hivv)


NOW = datetime(2026, 12, 2, 15, 30, 0, tzinfo=timezone.utc)


def _dt(iso):
    """'...Z' -> aware datetime (UTC), for comparing against NOW."""
    return datetime.fromisoformat(str(iso).replace("Z", "+00:00"))


# ── 1. every named window resolves, half-open, with a readable label ────────

@pytest.mark.parametrize("name,seconds,label_part", [
    ("min", 60, "minute"),
    ("hour", 3600, "hour"),
    ("week", 7 * 86400, "7 days"),
    ("month", 30 * 86400, "30 days"),
    ("year", 365 * 86400, "365 days"),
])
def test_relative_windows_are_exactly_that_long(name, seconds, label_part):
    since, until, label = hivv._stats_window(name, now=NOW)
    assert (NOW - _dt(since)).total_seconds() == seconds, name
    assert until is None, "until=None means 'up to now' — an open end"
    assert label_part in label


def test_all_time_reaches_the_epoch():
    since, until, label = hivv._stats_window("all", now=NOW)
    # isoformat() omits microseconds when they are zero — both spellings are
    # valid ISO-8601 and both parse on the server side.
    assert since == "1970-01-01T00:00:00Z"
    assert until is None
    assert "all" in label


def test_today_is_LOCAL_midnight_not_utc_midnight():
    since, _, label = hivv._stats_window("today", now=NOW)
    local = _dt(since).astimezone()
    # The whole point: a reader in Moscow, Idaho and one in Karachi must each
    # get THEIR midnight, or "today" silently means something else per tz.
    assert (local.hour, local.minute, local.second) == (0, 0, 0)
    assert local.date() == NOW.astimezone().date()
    assert "today" in label


@pytest.mark.parametrize("spec", ["7", "days:7", "7d"])
def test_day_counts_all_mean_the_same_week(spec):
    since, _, _ = hivv._stats_window(spec, now=NOW)
    assert (NOW - _dt(since)).total_seconds() == 7 * 86400, spec


def test_day_counts_are_bounded():
    with pytest.raises(ValueError, match="between 1 and 3650"):
        hivv._stats_window("0", now=NOW)
    with pytest.raises(ValueError, match="between 1 and 3650"):
        hivv._stats_window("99999", now=NOW)


def test_an_unknown_window_says_what_the_valid_ones_are():
    with pytest.raises(ValueError) as e:
        hivv._stats_window("fortnight", now=NOW)
    msg = str(e.value)
    for name in hivv.STATS_WINDOWS:
        assert name in msg, "the error must list " + name


# ── 2. custom ranges ────────────────────────────────────────────────────────

def test_custom_range_parses_z_and_naive_as_utc():
    since, until, label = hivv._stats_window(
        None, since="2026-12-01T00:00:00Z", until="2026-12-02T00:00:00Z", now=NOW)
    assert since == "2026-12-01T00:00:00Z"
    assert until == "2026-12-02T00:00:00Z"
    assert "since" in label and "until" in label
    # naive input must not silently become local time
    s2, _, _ = hivv._stats_window(None, since="2026-12-01T00:00:00", now=NOW)
    assert s2 == "2026-12-01T00:00:00Z"


def test_a_reversed_or_malformed_range_is_refused():
    with pytest.raises(ValueError, match="before"):
        hivv._stats_window(None, since="2026-12-02T00:00:00Z",
                           until="2026-12-01T00:00:00Z", now=NOW)
    with pytest.raises(ValueError, match="ISO-8601"):
        hivv._stats_window(None, since="yesterday", now=NOW)
    with pytest.raises(ValueError, match="ISO-8601"):
        hivv._stats_window(None, until="soon", now=NOW)


def test_an_open_ended_range_still_has_a_since():
    since, until, label = hivv._stats_window(None, since="2026-12-01T00:00:00Z", now=NOW)
    assert since.endswith("Z")
    assert until is None
    assert label.startswith("since ")


# ── 3. the CLI asks ONE door, and never the gated one ───────────────────────

def test_stats_sends_the_window_to_control_stats():
    src = CLI_PATH.read_text(encoding="utf-8")
    assert 'url = "/api/control/stats"' in src
    assert 'url += "?" + "&".join(q)' in src
    # The provenance door is operator-gated; the CLI talks to the hub over
    # the public domain, where localhost does not apply and it gets a 403.
    body = src[src.index("def cmd_stats"):src.index("def cmd_incidents")]
    assert "/api/provenance/stats" not in body, (
        "cmd_stats must not call the operator-gated provenance door")


def test_stats_degrades_to_lifetime_not_to_zeros():
    """A window the server could not read must not render as a measured 0."""
    src = CLI_PATH.read_text(encoding="utf-8")
    body = src[src.index("def cmd_stats"):src.index("def cmd_incidents")]
    assert "window unavailable - showing lifetime counters instead" in body
    # and the numbers come from the server's own fields — no client-side
    # re-merging that could disagree with what the server decided.
    assert "by_node.get(str(n.get" not in body


def test_the_stats_parser_exposes_the_windows():
    src = CLI_PATH.read_text(encoding="utf-8")
    assert 'sp_s.add_argument("stats_window", nargs="?"' in src
    assert 'sp_s.add_argument("--from", dest="since"' in src
    assert 'sp_s.add_argument("--to", dest="until"' in src
    assert 'sp_s.add_argument("--detail"' in src


# ── 4. the server side ──────────────────────────────────────────────────────

def test_control_stats_reads_the_ledger_and_serves_it():
    src = (REPO / "api" / "routes" / "control-routes.js").read_text(encoding="utf-8")
    handler = src[src.index("router.get('/stats'"):src.index("// Force offline node")]
    assert "req.query.since" in handler and "req.query.until" in handler
    assert "require('../lib/request-provenance')" in handler
    assert "window_detail" in handler
    # A failure must fall through to the lifetime counters, not to 0/0.
    assert "window unavailable" in handler


def test_the_window_is_half_open_so_adjacent_windows_tile():
    """[since, until) — an event on the boundary belongs to exactly one side."""
    src = (REPO / "api" / "lib" / "request-provenance.js").read_text(encoding="utf-8")
    body = src[src.index("function _timeFilter"):src.index("async function stats")]
    assert "created_at >= $" in body, "the start is inclusive"
    assert "created_at <  $" in body, "the end is EXCLUSIVE — that is the tiling law"
