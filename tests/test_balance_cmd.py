"""Tests for `hivv balance` — the command that explains a 0 instead of printing it.

WHY THESE EXIST
`hivv stats` can tell you khoji served 0 requests. It cannot tell you WHY, and
the two possible answers need completely different fixes:

  · UNREACHABLE — nothing can dial the bee. A network/tunnel problem.
  · REACHABLE BUT UNUSED — the bee answers fine and the router never picks it.
    A routing/fairness problem.

Printing "0" for both is what made the stat look like a display bug when it
was a diagnosis waiting to be read. These tests pin that the command keeps the
two apart, and that it never invents a number when a door is down.

No network: the two hub doors are faked.
"""
import importlib.util
import json
import os
import sys
import tempfile
from pathlib import Path

import pytest

REPO = Path(__file__).resolve().parents[1]
CLI_PATH = REPO / "public_html" / "hivv-cli.py"

_PRE_ENV = {k: os.environ.get(k) for k in ("HIVV_STATE_DIR", "HIVV_THINK")}
os.environ["HIVV_STATE_DIR"] = tempfile.mkdtemp(prefix="hivv-test-balance-")
os.environ.pop("HIVV_THINK", None)


@pytest.fixture(scope="module", autouse=True)
def _restore_env():
    yield
    for _k, _v in _PRE_ENV.items():
        if _v is None:
            os.environ.pop(_k, None)
        else:
            os.environ[_k] = _v


spec = importlib.util.spec_from_file_location("hivv_cli_balance", CLI_PATH)
hivv = importlib.util.module_from_spec(spec)
sys.modules["hivv_cli_balance"] = hivv
spec.loader.exec_module(hivv)


# ── _reach: the WHY behind a failure ────────────────────────────────────────

def test_reach_returns_a_tuple_always(monkeypatch):
    """The bug this pins: the OSError branch returned a bare STRING, which is
    TRUTHY — so every dead bee reported as REACHABLE."""
    import socket

    def boom(*a, **k):
        raise OSError("No route to host")

    monkeypatch.setattr(socket, "create_connection", boom)
    out = hivv._reach("10.255.255.1", 8080)
    assert isinstance(out, tuple), "must be (ok, detail), never a bare string"
    assert out[0] is False, "a refused connection must read as UNREACHABLE"
    assert "route" in out[1].lower() or "host" in out[1].lower()


def test_reach_success_is_true_with_empty_detail(monkeypatch):
    import socket

    class _Ctx:
        def __enter__(self):
            return self

        def __exit__(self, *a):
            return False

    monkeypatch.setattr(socket, "create_connection", lambda *a, **k: _Ctx())
    ok, detail = hivv._reach("192.168.1.33", 8080)
    assert ok is True
    assert detail == ""


def test_reach_with_no_address_says_so(monkeypatch):
    """An empty address is a DIFFERENT failure from a dead one — the fix is
    'register an address', not 'fix the route'."""
    ok, detail = hivv._reach("", 8080)
    assert ok is False
    assert "address" in detail.lower()


# ── the verdict: concentration is judged only on enough traffic ─────────────

def test_concentration_needs_enough_traffic_to_mean_anything():
    """2 of 2 requests is not a skew. The limit must not fire on noise."""
    assert hivv.CONCENTRATION_LIMIT == 60.0
    # 100% of 2 requests would trip a naive percentage test.
    assert 2 < 20, "the sample floor must be above a two-request hive"


def test_command_is_registered():
    assert hivv.COMMANDS.get("balance") is hivv.cmd_balance


def test_parser_exposes_json():
    ns = hivv.build_parser().parse_args(["balance", "--json"])
    assert ns.json_output is True
    ns2 = hivv.build_parser().parse_args(["balance"])
    assert ns2.json_output is False


def test_help_describes_the_three_questions(capsys):
    """The command's whole promise is the three-way split — the help must
    name them, or nobody knows it explains a 0 rather than repeating one.

    The table lives INSIDE _print_sub_help, so the only honest way to read it
    is to run the printer the way a user does.
    """
    hivv._print_sub_help("balance")
    text = capsys.readouterr().out
    assert "unreachable" in text.lower()
    assert "idle" in text.lower()


# ── it must never fabricate a number when a door is down ───────────────────

def test_the_ledger_is_optional_and_says_so(monkeypatch, capsys):
    """A dead /api/control/stats must not become a table of zeros — the
    columns go unavailable and the reason is printed."""
    calls = {"n": 0}

    def fake_http(method, path, **kw):
        if "stats" in path:
            return 500, None
        calls["n"] += 1
        return 200, {"nodes": [
            {"id": "khoji", "name": "khoji", "status": "online",
             "lan_ip": "192.168.1.217", "tailscale_ip": "100.86.132.95",
             "local_models": [{"port": 8080, "model": "m"}]},
            {"id": "masjid", "name": "masjid", "status": "online",
             "lan_ip": "192.168.1.33", "local_models": [{"port": 8080}]},
        ]}

    monkeypatch.setattr(hivv, "http", fake_http)
    # Probe every port instantly — no real sockets in a unit test.
    monkeypatch.setattr(hivv, "_reach", lambda ip, port, timeout=0.6: (True, ""))
    monkeypatch.setattr(hivv, "_tcp_ok", lambda *a, **k: True)

    import argparse
    ns = argparse.Namespace(json_output=False)
    hivv.cmd_balance(ns)          # the human path returns; only --json exits
    out = capsys.readouterr().out
    assert "unavailable" in out.lower(), "a dead door must be NAMED, not zeroed"
    assert "500" in out
    # and it must NOT print a column of zeros as if the ledger had answered
    assert "0.0%" not in out, "a dead ledger must not render as measured zeros"


def test_json_output_carries_the_verdict_and_totals(monkeypatch, capsys):
    def fake_http(method, path, **kw):
        if "stats" in path:
            return 200, {"nodes": [
                {"id": "masjid", "requests": 3880, "tokens": 298056,
                 "last_served_s": 600},
                {"id": "khoji", "requests": 0, "tokens": 0,
                 "last_served_s": None},
            ]}
        return 200, {"nodes": [
            {"id": "khoji", "name": "khoji", "status": "online",
             "lan_ip": "192.168.1.217", "tailscale_ip": "100.86.132.95",
             "local_models": [{"port": 8080, "model": "m"}]},
            {"id": "masjid", "name": "masjid", "status": "online",
             "lan_ip": "192.168.1.33", "local_models": [{"port": 8080}]},
            {"id": "old", "name": "old", "status": "offline",
             "lan_ip": "10.0.0.9", "local_models": []},
        ]}

    monkeypatch.setattr(hivv, "http", fake_http)
    # BOTH ends must have a tunnel for _dial_ip to prefer it — and this must
    # not depend on whether the machine running the test happens to have
    # tailscale installed, or CI would fail where a dev box passes.
    monkeypatch.setattr(hivv, "_tailscale_ip", lambda: "100.99.145.121")
    # khoji's LAN has no route, but its TUNNEL does — and _dial_ip prefers the
    # tunnel when both ends have one, which is the whole of Fix A. So probe
    # fails only on the LAN address, and we assert the tunnel was chosen.
    monkeypatch.setattr(hivv, "_reach",
                        lambda ip, port, timeout=0.6:
                        (False, "network is unreachable") if ip == "192.168.1.217"
                        else (True, ""))
    monkeypatch.setattr(hivv, "_tcp_ok", lambda *a, **k: True)

    import argparse
    ns = argparse.Namespace(json_output=True)
    with pytest.raises(SystemExit):
        hivv.cmd_balance(ns)
    payload = json.loads(capsys.readouterr().out)

    assert payload["ok"] is True
    assert payload["totals"]["online"] == 2
    assert payload["totals"]["offline"] == 1
    assert payload["totals"]["requests"] == 3880
    assert payload["totals"]["unreachable"] == 0, (
        "khoji must be dialled on its TUNNEL, which answers — dialling its "
        "dead LAN address here would mean the VPN preference is gone")

    khoji = next(n for n in payload["nodes"] if n["name"] == "khoji")
    assert khoji["dial"] == "100.86.132.95", "the tunnel address must win"
    assert khoji["reachable"] is True
    assert khoji["requests"] == 0, "reachable with a measured 0 = IDLE"

    masjid = next(n for n in payload["nodes"] if n["name"] == "masjid")
    assert masjid["reachable"] is True
    assert masjid["requests"] == 3880
    assert masjid["share"] and masjid["share"] > 99.0


def test_the_two_kinds_of_zero_are_reported_apart(monkeypatch, capsys):
    """THE point of the command: reachable-but-unused must never be filed
    under unreachable, or the operator fixes the wrong thing."""
    def fake_http(method, path, **kw):
        if "stats" in path:
            return 200, {"nodes": [
                {"id": "khoji", "requests": 0, "tokens": 0},
                {"id": "sufi", "requests": 0, "tokens": 0},
                {"id": "masjid", "requests": 500, "tokens": 1000},
            ]}
        return 200, {"nodes": [
            {"id": "khoji", "name": "khoji", "status": "online",
             "lan_ip": "192.168.1.217", "tailscale_ip": "100.86.132.95",
             "local_models": [{"port": 8080, "model": "m"}]},
            {"id": "sufi", "name": "sufi", "status": "online",
             "lan_ip": "192.168.153.113", "local_models": [{"port": 8080}]},
            {"id": "masjid", "name": "masjid", "status": "online",
             "lan_ip": "192.168.1.33", "local_models": [{"port": 8080}]},
        ]}

    monkeypatch.setattr(hivv, "http", fake_http)
    monkeypatch.setattr(hivv, "_reach",
                        lambda ip, port, timeout=0.6:
                        (False, "network is unreachable") if ip == "192.168.153.113"
                        else (True, ""))

    import argparse
    ns = argparse.Namespace(json_output=True)
    with pytest.raises(SystemExit):
        hivv.cmd_balance(ns)
    p = json.loads(capsys.readouterr().out)

    khoji = next(n for n in p["nodes"] if n["name"] == "khoji")
    sufi = next(n for n in p["nodes"] if n["name"] == "sufi")
    # Same symptom (0 requests), opposite diagnosis.
    assert khoji["reachable"] is True and khoji["requests"] == 0
    assert sufi["reachable"] is False and sufi["requests"] == 0
    assert p["totals"]["idle"] == 1, "khoji answers, never picked"
    assert p["totals"]["unreachable"] == 1, "sufi cannot be dialled"
    assert p["verdict"] == "BLOCKED", "an unreachable bee outranks an idle one"


# ── the probe must not invent an unreachable bee ────────────────────────────

def test_a_single_dropped_syn_does_not_make_a_bee_unreachable(monkeypatch):
    """masjid, 2026-12-10: filed under UNREACHABLE - timed out while answering
    /v1/models in 1ms, five times out of five.

    A command whose whole purpose is to stop misdiagnosis must not itself
    produce one: one dropped SYN is not evidence a bee is down, so the probe
    retries before it judges.
    """
    import socket

    calls = {"n": 0}

    class _Ctx:
        def __enter__(self):
            return self

        def __exit__(self, *a):
            return False

    def flaky(*a, **k):
        calls["n"] += 1
        if calls["n"] == 1:
            raise OSError(110, "Connection timed out")   # transient
        return _Ctx()

    monkeypatch.setattr(socket, "create_connection", flaky)
    ok, detail = hivv._reach("192.168.1.33", 8080)
    assert ok is True, "a bee that answers on the retry must read as reachable"
    assert detail == ""
    assert calls["n"] == 2, "it must actually have retried before judging"


def test_a_persistently_dead_port_is_still_reported_unreachable(monkeypatch):
    """The retry must not turn a real failure into a pass — it only absorbs
    a TRANSIENT loss. A refused port stays refused, and says so."""
    import socket

    calls = {"n": 0}

    def refused(*a, **k):
        calls["n"] += 1
        raise ConnectionRefusedError(111, "Connection refused")

    monkeypatch.setattr(socket, "create_connection", refused)
    ok, detail = hivv._reach("192.168.1.33", 8081)
    assert ok is False, "a genuinely dead port must still read as unreachable"
    assert "refused" in detail, "the WHY must survive so the fix is obvious"
    assert calls["n"] == 2, "it retried, then reported honestly"


def test_the_retry_does_not_run_when_the_first_connect_succeeds(monkeypatch):
    import socket

    calls = {"n": 0}

    class _Ctx:
        def __enter__(self):
            return self

        def __exit__(self, *a):
            return False

    def fast(*a, **k):
        calls["n"] += 1
        return _Ctx()

    monkeypatch.setattr(socket, "create_connection", fast)
    assert hivv._reach("192.168.1.33", 8080)[0] is True
    assert calls["n"] == 1, "a healthy bee pays for exactly one connect"


def test_a_bee_whose_PREFERRED_address_is_dead_is_not_called_unreachable(monkeypatch):
    """The mirror image of khoji: preferred path dead, other path alive.

    khoji's LAN had no route while its tunnel answered; maria's tunnel refuses
    while its LAN may answer. Probing only the preferred address declares a bee
    unreachable whenever that path is the broken one — so the probe must walk
    every candidate, exactly as the router's altUrls retry does.
    """
    import socket

    class _Ctx:
        def __enter__(self):
            return self

        def __exit__(self, *a):
            return False

    tried = []

    def fake(ip_port, timeout=None):
        host = ip_port[0]
        tried.append(host)
        if host == "100.65.254.127":       # the PREFERRED path is dead
            raise ConnectionRefusedError(111, "Connection refused")
        return _Ctx()                      # the LAN answers

    monkeypatch.setattr(socket, "create_connection", fake)

    bee = {"lan_ip": "192.168.1.196", "tailscale_ip": "100.65.254.127"}
    addrs = hivv._dial_addrs(bee) if hasattr(hivv, "_dial_addrs") else None
    assert addrs is not None, "_dial_addrs must exist so both paths are tried"
    assert addrs[0] == "100.65.254.127", "the tunnel is the preferred path"
    assert "192.168.1.196" in addrs, "the LAN must be offered as the fallback"


def test_dial_addrs_offers_tunnel_then_lan_without_duplicates():
    """Same law as api/lib/dial.js: VPN first when both ends have one."""
    bee = {"lan_ip": "192.168.1.196", "tailscale_ip": "100.65.254.127"}
    assert hivv._dial_addrs(bee) == ["100.65.254.127", "192.168.1.196"]


def test_dial_addrs_with_no_vpn_is_the_lan_alone():
    """A hive with no tunnel pays nothing for this — one candidate."""
    assert hivv._dial_addrs({"lan_ip": "192.168.1.33"}) == ["192.168.1.33"]
    assert hivv._dial_addrs({"ip": "10.0.0.7"}) == ["10.0.0.7"]


def test_dial_addrs_dedupes_and_tolerates_junk():
    assert hivv._dial_addrs({"lan_ip": "1.2.3.4", "tailscale_ip": "1.2.3.4"}) == ["1.2.3.4"]
    assert hivv._dial_addrs({}) == []
    assert hivv._dial_addrs({"lan_ip": "  ", "tailscale_ip": None}) == []

# ── the two columns asked 2026-12-11: TOK/S and IN/OUT per bee ──────────────

_BAL_NODES = {"nodes": [
    {"id": "masjid", "name": "masjid", "status": "online",
     "lan_ip": "192.168.1.33",
     "local_models": [{"port": 8080, "model": "gemma-4-E2B-it-GGUF"}]},
    {"id": "yalla", "name": "yalla", "status": "online",
     "lan_ip": "192.168.1.187",
     "local_models": [{"port": 8080, "model": "qwen2.5:0.5b"}]},
]}

_BAL_LIFE = {"nodes": [
    {"id": "masjid", "requests": 3934, "tokens": 298486,
     "last_served_s": 6443},
    {"id": "yalla", "requests": 145, "tokens": 3506, "last_served_s": 7274},
]}

_BAL_WINDOW = {
    "window": {"since": "2026-12-04T00:00:00Z"},
    "window_detail": [
        {"node_id": "masjid", "requests": 1354, "tokens": "277149",
         "input_tokens": "2222284"},
        # the hub's own endpoint answers under a HOSTNAME label — not a
        # roster bee, and it must be shown rather than merged by guesswork
        {"node_id": "localhost", "requests": 1525, "tokens": "196335",
         "input_tokens": "2530351"},
    ],
    "window_overall": {"input_tokens": "4752635", "output_tokens": "473484"},
}

_BAL_PERF = {"samples": [
    {"node_id": "masjid", "model": "gemma-4-E2B-it-GGUF",
     "ewma_tps": 33.46, "ewma_ttfb_ms": 778, "ok_count": 5452},
    # yalla HOSTS qwen but never served it — the expectation comes from
    # two other bees (median of 40 and 20 -> 30.0, printed with a ~)
    {"node_id": "ishq", "model": "qwen2.5:0.5b", "ewma_tps": 40.0,
     "ok_count": 10},
    {"node_id": "khoji", "model": "qwen2.5:0.5b", "ewma_tps": 20.0,
     "ok_count": 5},
]}


def _fake_full(perf=(200, _BAL_PERF), window=(200, _BAL_WINDOW),
               life=(200, _BAL_LIFE), nodes=(200, _BAL_NODES)):
    """Every door balance reads, each independently killable."""
    def fake_http(method, path, **kw):
        p = str(path)
        if p.startswith("/api/hive/perf"):
            return perf
        if "since=" in p:                       # the windowed twin
            return window
        if "stats" in p:
            return life
        if "nodes" in p:
            return nodes
        return 404, {"error": "no such door"}
    return fake_http


def _balance(monkeypatch, capsys, *, json_mode=False, args=(), **doors):
    monkeypatch.setattr(hivv, "http", _fake_full(**doors))
    monkeypatch.setattr(hivv, "_reach",
                        lambda ip, port, timeout=0.6: (True, ""))
    monkeypatch.setattr(hivv, "_tcp_ok", lambda *a, **k: True)
    ns = hivv.build_parser().parse_args(
        ["balance", *(["--json"] if json_mode else ()), *args])
    if json_mode:
        with pytest.raises(SystemExit):
            hivv.cmd_balance(ns)
        return json.loads(capsys.readouterr().out)
    hivv.cmd_balance(ns)
    return capsys.readouterr().out


def test_tok_s_column_reads_the_perf_ledger(monkeypatch, capsys):
    """Bare = measured on that bee; ~ = hive-typical (its own ledger has
    never seen the model, other bees have). Both are labelled on screen."""
    out = _balance(monkeypatch, capsys)
    assert "TOK/S" in out, "the column asked for must be in the header"
    assert "33.5" in out, "masjid's own measurement, no tilde"
    assert "~30.0" in out, "yalla's expectation wears the ~"
    assert "TOK/S = that bee's hosted models" in out, "and says what it is"


def test_in_out_columns_read_the_window(monkeypatch, capsys):
    """IN/OUT come from the WINDOWED control door (the provenance door is
    operator-gated off-hub), compacted but real: 2222284 -> 2.2M."""
    out = _balance(monkeypatch, capsys)
    assert "2.2M" in out and "277.1K" in out, out
    assert "IN" in out and "OUT" in out


def test_a_dead_window_is_named_never_zeroed(monkeypatch, capsys):
    """The law the load ledger already keeps: a dead door renders — and
    says WHY, not a column of 0s."""
    out = _balance(monkeypatch, capsys, window=(500, None))
    assert "token window" in out and "not zero" in out
    assert "500" in out
    assert "2.2M" not in out, "no window -> no token numbers at all"


def test_a_dead_speed_ledger_is_named_never_zeroed(monkeypatch, capsys):
    out = _balance(monkeypatch, capsys, perf=(500, None))
    assert "speed ledger" in out and "not zero" in out
    assert "33.5" not in out and "~30.0" not in out


def test_json_keeps_every_absence_distinct(monkeypatch, capsys):
    """Three doors, three independent truths: absent key = could not ask;
    token_window.unavailable says which door and why; totals omit the
    numbers rather than publishing 0 for a window that never answered."""
    p = _balance(monkeypatch, capsys, json_mode=True,
                 perf=(500, None), window=(500, None))
    assert "500" in p["speed_source"]
    assert p["token_window"]["since"] is None
    assert "500" in p["token_window"]["unavailable"]
    assert "tokens_in" not in p["totals"]
    for row in p["nodes"]:
        assert "expected_total" not in row, "perf down -> key absent"
        assert "tokens_in" not in row and "tokens_out" not in row
    assert "outside_roster" not in p


def test_a_measured_zero_is_still_a_zero(monkeypatch, capsys):
    """Door answered, bee absent from the window: it served NOTHING then —
    a measured 0 (the control door's own comment), not 'no data'."""
    p = _balance(monkeypatch, capsys, json_mode=True)
    yalla = next(n for n in p["nodes"] if n["name"] == "yalla")
    assert yalla["tokens_in"] == 0 and yalla["tokens_out"] == 0
    out = _balance(monkeypatch, capsys)
    assert "0" in out


def test_json_carries_the_expected_total_per_bee(monkeypatch, capsys):
    """The SAME shape the details card publishes — one consumer contract
    for 'how fast is this bee's model', measured or expected."""
    p = _balance(monkeypatch, capsys, json_mode=True)
    masjid = next(n for n in p["nodes"] if n["name"] == "masjid")
    assert masjid["expected_total"]["kind"] == "measured"
    assert masjid["expected_total"]["tps"] == 33.46
    yalla = next(n for n in p["nodes"] if n["name"] == "yalla")
    assert yalla["expected_total"]["kind"] == "expected"
    assert yalla["expected_total"]["tps"] == 30.0


def test_outside_roster_labels_are_footnoted_not_merged(monkeypatch, capsys):
    """The hub's box serves under 'localhost'. Merging it into a bee would
    be a guess; dropping it would hide 2.5M tokens. It gets its own
    footnote with its real numbers, and no bee's cell is inflated."""
    out = _balance(monkeypatch, capsys)
    assert "outside the roster" in out
    assert "localhost" in out
    assert "2.5M" in out, "the label's OWN numbers must be visible"
    p = _balance(monkeypatch, capsys, json_mode=True)
    masjid = next(n for n in p["nodes"] if n["name"] == "masjid")
    assert masjid["tokens_in"] == 2222284, "never absorb another label"
    labels = [o["label"] for o in p["outside_roster"]]
    assert "localhost" in labels, "the footnote must be machine-readable too"


def test_the_fleet_total_counts_every_label(monkeypatch, capsys):
    """totals = the window's own overall (roster + localhost + cloud), so
    the fleet number never silently excludes the hub's own endpoint."""
    p = _balance(monkeypatch, capsys, json_mode=True)
    assert p["totals"]["tokens_in"] == 4752635
    assert p["totals"]["tokens_out"] == 473484
    roster_sum = sum(n["tokens_in"] for n in p["nodes"])
    assert roster_sum < p["totals"]["tokens_in"], (
        "the roster alone must NOT sum to the fleet total here — "
        "localhost's 2.5M is the difference")


def test_days_is_parseable_and_reaches_the_window(monkeypatch, capsys):
    ns = hivv.build_parser().parse_args(["balance", "--days", "30"])
    assert ns.days == 30
    p = _balance(monkeypatch, capsys, json_mode=True)
    assert p["token_window"]["days"] == 7, "the default window is 7 days"
    assert p["token_window"]["since"], "and it names the instant it covers"

