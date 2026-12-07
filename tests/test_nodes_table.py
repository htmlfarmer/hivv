"""Tests for the `hivv nodes` table: it must FIT the terminal, and the
hive TOTALS row must be right.

Why this matters
----------------
`hivv nodes` used to print a 12-column table ~186 characters wide. In any
terminal narrower than that the output wrapped into unreadable mush, and
the columns that wrapped were the ones that matter (cores, RAM, GPU). The
table now measures the real terminal width and drops the least important
columns until it fits.

The TOTALS row answers the question the per-bee rows cannot: how big is
this hive and how fast is it running right now. It is easy to get subtly
wrong — counting a stale bee's RAM as live capacity, for instance — so it
is pinned here.

Pure formatting + pure arithmetic: no network, no hub.
"""
import ast
import hashlib
import importlib.util
import json
import os
import re
import subprocess
import sys
from pathlib import Path

import pytest

REPO = Path(__file__).resolve().parents[1]
CLI_PATH = REPO / "public_html" / "hivv-cli.py"

spec = importlib.util.spec_from_file_location("hivv_cli", CLI_PATH)
hivv = importlib.util.module_from_spec(spec)
sys.modules["hivv_cli"] = hivv
spec.loader.exec_module(hivv)

ANSI = re.compile(r"\033\[[0-9;]*[A-Za-z]")


def _gateway_up() -> bool:
    # OPT-IN LAW (HIVV_TEN_RECOMMENDATIONS.md · P0-2): this probe gates tests
    # that drive the RUNNING gateway — on the deploy box that IS production
    # (prod rows, raw psql, real model calls, https writes). The deploy gate
    # is hermetic unless HIVV_LIVE_TESTS=1.
    if os.environ.get("HIVV_LIVE_TESTS") != "1":
        return False
    import urllib.request
    try:
        with urllib.request.urlopen("http://localhost:3011/api/health", timeout=3) as r:
            return r.status == 200
    except Exception:
        return False


def vis(s: str) -> int:
    """Visible width (ANSI escapes are not width)."""
    return len(ANSI.sub("", s))


def node(name="bee", status="online", tps=0.0, mem_total=8192, mem_used=4096,
         phys=4, threads=8, gpu_mem=4096, gpu_used=0, models=1, tokens=0):
    return {
        "id": name, "name": name, "status": status, "version": "0.2.abc12345",
        "local_models": [{"model": f"{name}-model", "provider": "llama.cpp:8080"}] * models,
        "system": {"cpus": threads, "cpu_physical": phys, "arch": "x86_64"},
        "metrics": {"mem_total_mb": mem_total, "mem_used_mb": mem_used,
                    "mem_percent": int(mem_used * 100 / max(1, mem_total))},
        "gpus": ([{"name": "Test GPU", "mem_total_mb": gpu_mem,
                   "mem_used_mb": gpu_used, "util_pct": 0}] if gpu_mem else []),
        "stats": {"tokens_per_sec": tps, "total_tokens_processed": tokens},
        "quality_score": None,
    }


class TestTermWidth:
    def test_defaults_when_no_tty(self, monkeypatch):
        monkeypatch.delenv("HIVV_COLUMNS", raising=False)
        monkeypatch.delenv("COLUMNS", raising=False)
        monkeypatch.setattr(hivv.shutil if hasattr(hivv, "shutil") else __import__("shutil"),
                            "get_terminal_size", lambda fallback=(100, 24): os_size(fallback))
        w = hivv._term_width()
        assert 40 <= w <= 400

    def test_env_override_wins(self, monkeypatch):
        monkeypatch.setenv("HIVV_COLUMNS", "77")
        assert hivv._term_width() == 77

    def test_absurd_override_is_clamped(self, monkeypatch):
        monkeypatch.setenv("HIVV_COLUMNS", "99999")
        assert hivv._term_width() <= 400

    def test_tiny_override_is_clamped(self, monkeypatch):
        monkeypatch.setenv("HIVV_COLUMNS", "5")
        assert hivv._term_width() >= 40


def os_size(fallback):
    class S:
        columns = fallback[0]
        lines = fallback[1]

        def __iter__(self):
            # THE REAL os.terminal_size IS A NAMEDTUPLE, so it unpacks:
            #     width, _ = shutil.get_terminal_size(...)
            # This patch targets hivv.shutil, which IS the global shutil
            # module — so pytest's OWN terminal writer calls it while this
            # test runs. Without __iter__ that call raised
            #     TypeError: cannot unpack non-iterable S object
            # and pytest died with INTERNALERROR mid-suite (found live:
            # 2035 passed then abort, leaving ~41% of the suite unrun — a
            # deploy gate that silently tests only half of everything).
            # A mock that cannot do what the real object does is not a mock,
            # it is a trap.
            return iter((self.columns, self.lines))

    return S()


class TestTruncation:
    def test_short_string_untouched(self):
        assert hivv._trunc("hello", 10) == "hello"

    def test_long_string_truncated_to_visible_width(self):
        out = hivv._trunc("abcdefghijklmnop", 8)
        assert vis(out) <= 8
        assert out.endswith("…")

    def test_ansi_is_not_counted_as_width(self):
        coloured = "\033[32mabcdefghij\033[0m"
        out = hivv._trunc(coloured, 6)
        # 5 visible chars + the ellipsis = 6
        assert vis(out) <= 6

    def test_colour_is_reclosed(self):
        coloured = "\033[32mabcdefghij\033[0m"
        out = hivv._trunc(coloured, 6)
        assert out.endswith("\033[0m"), "a truncated cell must not leak colour"

    def test_zero_width(self):
        assert hivv._trunc("abc", 0) == ""


class TestWrapText:
    def test_wraps_at_width(self):
        lines = hivv._wrap_text("aaa bbb ccc ddd eee", 7)
        assert all(len(l) <= 7 for l in lines)
        assert " ".join(lines) == "aaa bbb ccc ddd eee"

    def test_long_word_is_not_chopped(self):
        lines = hivv._wrap_text("short https://example.com/a/very/long/path", 10)
        assert any("https://example.com/a/very/long/path" in l for l in lines)

    def test_empty(self):
        assert hivv._wrap_text("", 10) == [""]


class TestFitTable:
    def test_wide_table_drops_columns(self, monkeypatch):
        monkeypatch.setenv("HIVV_COLUMNS", "30")
        headers = ["A", "B", "C", "D", "E"]
        rows = [["a" * 10, "b" * 10, "c" * 10, "d" * 10, "e" * 10]]
        heads, out = hivv._fit_table(headers, rows, [10] * 5)
        assert len(heads) < 5, "a too-wide table must drop columns"
        assert len(heads) == len(out[0]), "header and row must stay aligned"

    def test_narrow_table_keeps_everything(self, monkeypatch):
        monkeypatch.setenv("HIVV_COLUMNS", "200")
        headers = ["A", "B", "C"]
        rows = [["a", "b", "c"]]
        heads, out = hivv._fit_table(headers, rows, [10, 10, 10])
        assert len(heads) == 3

    def test_always_keeps_at_least_one_column(self, monkeypatch):
        monkeypatch.setenv("HIVV_COLUMNS", "40")
        headers = ["A" * 50, "B" * 50]
        rows = [["x" * 50, "y" * 50]]
        heads, out = hivv._fit_table(headers, rows, [50, 50])
        assert len(heads) >= 1
        assert len(out[0]) == len(heads)

    def test_empty_rows(self):
        heads, out = hivv._fit_table(["A", "B"], [], [5, 5])
        assert len(heads) == 2
        assert out == []


class TestHiveTotals:
    def test_sums_tps(self):
        nodes = [node(name="a", tps=10.5), node(name="b", tps=4.5)]
        t = hivv._hive_totals(nodes, {})
        assert t["tps"] == pytest.approx(15.0)

    def test_counts_bees_and_online(self):
        nodes = [node(name="a"), node(name="b"), node(name="c", status="offline")]
        t = hivv._hive_totals(nodes, {})
        assert t["bees"] == 3
        assert t["online"] == 2

    def test_quarantined_bee_counts_as_registered_capacity(self):
        """The hub counts a quarantined bee as online (status !== 'offline').

        The totals row must agree with the hub's own number, or the hive
        looks smaller than the hub says it is."""
        nodes = [node(name="a"), node(name="q", status="quarantined")]
        t = hivv._hive_totals(nodes, {})
        assert t["online"] == 2

    def test_offline_bee_ram_is_excluded(self):
        """A bee that has not heartbeated contributes NO live capacity.

        Counting its RAM would make the hive look bigger than it is."""
        nodes = [node(name="a", mem_total=8192), node(name="dead", status="offline",
                                                      mem_total=65536)]
        t = hivv._hive_totals(nodes, {})
        assert t["ram_total_mb"] == 8192

    def test_sums_cores_and_threads(self):
        nodes = [node(name="a", phys=8, threads=16), node(name="b", phys=4, threads=8)]
        t = hivv._hive_totals(nodes, {})
        assert t["cores"] == 12
        assert t["threads"] == 24

    def test_sums_ram(self):
        nodes = [node(name="a", mem_total=8192, mem_used=4096),
                 node(name="b", mem_total=8192, mem_used=1024)]
        t = hivv._hive_totals(nodes, {})
        assert t["ram_total_mb"] == 16384
        assert t["ram_used_mb"] == 5120

    def test_sums_gpu_memory_and_count(self):
        nodes = [node(name="a", gpu_mem=4096, gpu_used=2048),
                 node(name="b", gpu_mem=8192, gpu_used=0)]
        t = hivv._hive_totals(nodes, {})
        assert t["gpu_count"] == 2
        assert t["gpu_mem_total_mb"] == 12288
        assert t["gpu_mem_used_mb"] == 2048

    def test_average_ping(self):
        pings = {"a": 10, "b": 20, "c": 60}
        nodes = [node(name="a"), node(name="b"), node(name="c")]
        t = hivv._hive_totals(nodes, pings)
        assert t["avg_ping"] == pytest.approx(30.0)
        assert t["ping_n"] == 3

    def test_no_pings_gives_none_not_zero(self):
        t = hivv._hive_totals([node(name="a")], {})
        assert t["avg_ping"] is None

    def test_counts_models(self):
        nodes = [node(name="a", models=2), node(name="b", models=1)]
        t = hivv._hive_totals(nodes, {})
        assert t["models"] == 3

    def test_empty_node_list(self):
        t = hivv._hive_totals([], {})
        assert t["bees"] == 0
        assert t["tps"] == 0.0

    def test_non_numeric_tps_is_ignored(self):
        n = node(name="a")
        n["stats"]["tokens_per_sec"] = "not-a-number"
        t = hivv._hive_totals([n], {})
        assert t["tps"] == 0.0

    def test_missing_metrics_do_not_crash(self):
        n = {"id": "x", "name": "x", "status": "online"}
        t = hivv._hive_totals([n], {})
        assert t["bees"] == 1
        assert t["ram_total_mb"] == 0


class TestBuiltColumn:
    """VERSION is a content hash — equality, not a date. The BUILT column
    answers the human question ('is that from last week?') with the
    author date of the commit that shipped that exact hash (2026-11-23)."""

    def test_headers_and_widths_include_built(self):
        src = CLI_PATH.read_text()
        assert '"BUILT"' in src, "the nodes table needs the BUILT column"
        # width16 = 'YYYY-MM-DD HH:MM'
        assert "IDEAL = [16, 9, 12, 16," in src

    def test_row_carries_version_date(self):
        src = CLI_PATH.read_text()
        assert 'n.get("version_date")' in src, (
            "the row must read version_date from the payload"
        )

    def test_payload_provides_version_date(self):
        src = (REPO / "api" / "routes" / "control-routes.js").read_text()
        assert "version_date" in src
        assert "version-date" in src, "must use the git-backed helper"

    def test_helper_exists_and_parses(self):
        r = subprocess.run(["node", "--check",
                            str(REPO / "api" / "lib" / "version-date.js")],
                           capture_output=True, text=True)
        assert r.returncode == 0, r.stderr

    @pytest.mark.skipif(not _gateway_up(),
                        reason="live gate closed — set HIVV_LIVE_TESTS=1")
    def test_live_payload_has_wellformed_dates(self):
        import urllib.request
        with urllib.request.urlopen(
                "http://localhost:3011/api/control/nodes", timeout=10) as r:
            data = json.loads(r.read().decode())
        pat = re.compile(r"^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$")
        for n in data.get("nodes", []):
            vd_ = n.get("version_date")
            if vd_ is None:
                continue          # uncommitted or unknown → table shows '—'
            assert pat.match(vd_), f"bad date {vd_!r} for {n.get('name')}"
        # NO ">=1 dated node" assertion: bees auto-update from the WORKTREE
        # the hub serves, so "every version uncommitted" is the NORMAL steady
        # state — it failed exactly that way on 2026-11-25 with all six bees
        # tracking uncommitted work. The map's health is pinned
        # deterministically by test_git_map_resolves_a_known_commit below.

    def test_git_map_resolves_a_known_commit(self):
        """The map machinery itself: a KNOWN committed blob → a date;
        an unknown sha → null. Deterministic — no fleet dependence.

        (The live test above used to require >=1 dated node, but bees follow
        the served worktree, so a fully-uncommitted fleet is valid state.)
        """
        rev = subprocess.run(
            ["git", "log", "--format=%H", "-1", "--", "public_html/hivv-cli.py"],
            cwd=str(REPO), capture_output=True, text=True, timeout=30,
        ).stdout.strip()
        assert rev, "no commits touch the CLI file?"
        blob = subprocess.run(
            ["git", "cat-file", "blob", f"{rev}:public_html/hivv-cli.py"],
            cwd=str(REPO), capture_output=True, timeout=60,
        ).stdout
        assert blob, "could not read the committed blob"
        sha8 = hashlib.sha256(blob).hexdigest()[:8]
        node_script = (
            "const vd = require(process.env.VDF);\n"
            "const d = vd.forVersion(process.env.VSHA);\n"
            "const u = vd.forVersion('deadbeef');\n"
            "if (!/^\\d{4}-\\d{2}-\\d{2} \\d{2}:\\d{2}$/.test(d || '')) "
            "{ console.error('bad date:', d); process.exit(1); }\n"
            "if (u !== null) { console.error('unknown sha must be null:', u); process.exit(1); }\n"
            "console.log('ok', d);\n"
        )
        r = subprocess.run(
            ["node", "-e", node_script],
            env=dict(os.environ,
                     VDF=str(REPO / "api" / "lib" / "version-date.js"),
                     VSHA=sha8),
            capture_output=True, text=True, timeout=90,
        )
        assert r.returncode == 0, r.stdout + r.stderr
        assert "ok" in r.stdout, r.stdout


class TestOsName:
    """`hivv nodes` must say what OS each bee runs, with the detailed
    version when the bee reported one (asked for 2026-12-03).

    The data has always flowed (metrics.os/kernel/distro on every register
    and heartbeat -> node.system.*); only the projection and the display
    were missing. No data must render as em-dash, never as a guess."""

    def test_linux_distro_is_the_cell(self):
        n = {"system": {"platform": "Linux", "distro": "Ubuntu 26.04.1 LTS",
                        "kernel": "7.3.0-1004-oem", "arch": "x86_64"}}
        assert hivv._os_name(n) == "Ubuntu 26.04.1 LTS"

    def test_windows_platform_shape_is_pretty(self):
        """platform.platform() emits 'Windows-11-10.0.22631-SP0' - the build
        number is the detailed version a Windows operator wants, so it must
        read as a version, not a hyphen salad."""
        n = {"system": {"platform": "Windows",
                        "distro": "Windows-11-10.0.22631-SP0"}}
        assert hivv._os_name(n) == "Windows 11 (10.0.22631)"

    def test_macos_platform_shape_is_pretty(self):
        n = {"system": {"platform": "Darwin",
                        "distro": "macOS-14.5-x86_64-64bit"}}
        assert hivv._os_name(n) == "macOS 14.5"

    def test_distroless_bee_falls_back_to_platform_and_kernel(self):
        """A bee with no /etc/os-release answer still says something
        version-y instead of a bare 'Linux'."""
        n = {"system": {"platform": "Linux", "kernel": "6.8.0-45-generic"}}
        assert hivv._os_name(n) == "Linux 6.8.0-45-generic"

    def test_darwin_without_distro_is_macos_not_a_darwin_build(self):
        """platform.release() on a Mac is a DARWIN build (23.5.0), not a
        macOS version (14.5) - pairing them would invent a version."""
        n = {"system": {"platform": "Darwin", "kernel": "23.5.0"}}
        assert hivv._os_name(n) == "macOS"

    def test_no_data_is_empty_not_a_guess(self):
        assert hivv._os_name({}) == ""
        assert hivv._os_name({"system": None}) == ""
        assert hivv._os_name({"system": {"arch": "x86_64"}}) == ""

    def test_summary_counts_and_orders(self):
        nodes = ([{"system": {"distro": "Ubuntu 24.04 LTS"}}] * 2
                 + [{"system": {"distro": "Debian 12"}}])
        assert hivv._os_summary(nodes) == "2\u00d7 Ubuntu 24.04 LTS \u00b7 Debian 12"

    def test_summary_counts_unknown_but_never_prints_all_unknown(self):
        """A bee that never sent platform specs is its own 'unknown' entry
        (no data is not zero, and not silently dropped either) - but when
        NOTHING is known the line must not appear at all: no claim."""
        assert "unknown" in hivv._os_summary(
            [{"system": {"distro": "Ubuntu 24.04 LTS"}}, {"system": {}}])
        assert hivv._os_summary([{"system": {}}, {"id": "x"}]) == ""

    def test_hub_projects_distro_kernel_python(self):
        """The list door must carry the detail - the roster stores it all
        (metrics -> system.*), but /api/control/nodes projects an explicit
        object, so anything it omits never reaches the CLI."""
        src = (REPO / "api" / "routes" / "control-routes.js").read_text()
        assert "distro: n.system?.distro" in src
        assert "kernel: n.system?.kernel" in src
        assert "python: n.metrics?.python" in src

    def test_detail_view_prints_the_os_line(self):
        """`hivv node <name>` shows the full string plus kernel/arch/python
        - the place 'detailed version if possible' fully lands."""
        src = CLI_PATH.read_text()
        body = src.split("def cmd_node(", 1)[1].split("\ndef ", 1)[0]
        assert "_os_name(n)" in body, "hivv node <name> must show the OS"
        assert "os:         {_os}" in body


class TestColumnAlignment:
    """HEADERS, IDEAL, the per-bee row and the TOTALS row must agree.

    The BUILT column shipped 2026-11-23 without a matching TOTALS cell, so
    every totals value sat one column to the LEFT of its header (tps under
    BUILT, RAM under Q, GPU with no cell at all) - silently, because
    nothing rendered the alignment. Pinned by STRUCTURE (AST), not
    spelling: a new column must land in all four lists at once."""

    @staticmethod
    def _lists() -> dict:
        tree = ast.parse(CLI_PATH.read_text())
        fn = next(n for n in ast.walk(tree)
                  if isinstance(n, ast.FunctionDef) and n.name == "cmd_nodes")
        found: dict = {}
        for nd in ast.walk(fn):
            if (isinstance(nd, ast.Assign) and len(nd.targets) == 1
                    and isinstance(nd.targets[0], ast.Name)
                    and nd.targets[0].id in ("HEADERS", "IDEAL", "tot_row")
                    and isinstance(nd.value, ast.List)):
                found.setdefault(nd.targets[0].id, nd.value)
            if (isinstance(nd, ast.Call) and isinstance(nd.func, ast.Attribute)
                    and nd.func.attr == "append"
                    and isinstance(nd.func.value, ast.Name)
                    and nd.func.value.id == "table_rows"
                    and nd.args and isinstance(nd.args[0], ast.List)):
                found.setdefault("row", nd.args[0])
        return found

    @staticmethod
    def _values(lst) -> list:
        return [e.value for e in lst.elts if isinstance(e, ast.Constant)]

    def test_four_lists_agree_on_the_column_count(self):
        found = self._lists()
        want = {"HEADERS", "IDEAL", "tot_row", "row"}
        assert want <= set(found), f"missing lists: {sorted(want - set(found))}"
        lens = {k: len(v.elts) for k, v in found.items()}
        assert len(set(lens.values())) == 1, f"column lists disagree: {lens}"

    def test_os_column_sits_after_last_hb_at_width_20(self):
        found = self._lists()
        headers = self._values(found["HEADERS"])
        ideal = self._values(found["IDEAL"])
        i = headers.index("OS")
        assert headers[i - 1] == "LAST HB", "OS is identity, not live ops - after LAST HB"
        assert ideal[i] == 20, "OS carries full distro strings (up to 26 visible chars)"



    def test_totals_cells_sit_under_their_headers(self):
        """Length equality is NOT alignment.

        The independent tot_row fix that shipped on main carried the right
        cell COUNT but left 'cores' under the CPU header — a total that
        lines up with the wrong column name is the same lie as one cell
        short. Pin the position of every NAMED cell instead."""
        found = self._lists()
        headers = self._values(found["HEADERS"])
        cells = found["tot_row"].elts

        def idx(pred):
            for i, c in enumerate(cells):
                if pred(c):
                    return i
            raise AssertionError("cell not found in tot_row")

        def named(c, ident):
            return isinstance(c, ast.Name) and c.id == ident

        assert headers[idx(lambda c: named(c, "avg_ping"))] == "PING"
        assert headers[idx(lambda c: named(c, "cores"))] == "CORES/USE"
        assert headers[idx(lambda c: named(c, "ram_tot"))] == "RAM"
        assert headers[idx(lambda c: named(c, "gpu_tot"))] == "GPU"
        assert headers[idx(lambda c: isinstance(c, ast.Call)
                           and isinstance(c.func, ast.Name)
                           and c.func.id == "str")] == "MODELS"

        def is_tps(c):
            if not isinstance(c, ast.JoinedStr):
                return False
            for sub in ast.walk(c):
                if (isinstance(sub, ast.Subscript)
                        and isinstance(sub.value, ast.Name)
                        and sub.value.id == "t"
                        and isinstance(sub.slice, ast.Constant)
                        and sub.slice.value == "tps"):
                    return True
            return False
        assert headers[idx(is_tps)] == "TPS"

class TestOsRender:
    """End-to-end: the table shows each bee's OS, and the hive's OS mix
    survives a terminal too narrow for the OS COLUMN."""

    @staticmethod
    def _render(monkeypatch, capsys, nodes, columns) -> str:
        monkeypatch.setenv("HIVV_COLUMNS", columns)
        monkeypatch.setattr(hivv, "_fetch_nodes",
                            lambda: (200, {"nodes": nodes, "total": len(nodes),
                                           "online": len(nodes)}, "cache"))
        hivv.cmd_nodes(type("A", (), {"json_output": False})())
        # NB: the module-level vis() here returns the WIDTH (int); this
        # class needs the stripped TEXT.
        return ANSI.sub("", capsys.readouterr().out)

    @staticmethod
    def _bee(name, **system):
        n = node(name=name)
        n["system"].update(system)
        return n

    @staticmethod
    def _header_line(out: str) -> str:
        return next(ln for ln in out.splitlines()
                    if "NAME" in ln and "STATUS" in ln)

    def test_os_column_and_mix_line_at_wide_terminal(self, monkeypatch, capsys):
        out = self._render(
            monkeypatch, capsys,
            [self._bee("a", platform="Linux", distro="Ubuntu 26.04.1 LTS",
                       kernel="7.3.0-1004-oem"),
             self._bee("b", platform="Linux", distro="Ubuntu 26.04.1 LTS",
                       kernel="7.3.0-1004-oem"),
             self._bee("c", platform="Windows",
                       distro="Windows-11-10.0.22631-SP0")],
            columns="400")
        assert "OS" in self._header_line(out).split()
        assert "Ubuntu 26.04.1 LTS" in out          # the per-bee column
        assert "2\u00d7 Ubuntu 26.04.1 LTS" in out   # the mix line counts the pair
        assert "Windows 11 (10.0.22631)" in out     # full string - the column may truncate

    def test_mix_line_survives_a_terminal_that_drops_the_column(self, monkeypatch, capsys):
        """The two-tier law: at 50 cols the OS COLUMN cannot fit and is
        dropped like any tail column - but the hive's OS mix still gets
        answered in full below the totals, because a wrapped line fits any
        terminal."""
        out = self._render(
            monkeypatch, capsys,
            [self._bee("a", platform="Linux", distro="Ubuntu 26.04.1 LTS"),
             self._bee("b", platform="Darwin", distro="macOS-14.5-x86_64-64bit")],
            columns="50")
        assert "OS" not in self._header_line(out).split()
        joined = " ".join(out.split())   # reassemble what _wrap_text wrapped
        assert "os:" in joined
        assert "Ubuntu 26.04.1 LTS" in joined
        assert "macOS 14.5" in joined

    def test_no_platform_specs_anywhere_does_not_crash_or_lie(self, monkeypatch, capsys):
        """Old bees that never sent platform specs: empty cells, and NO mix
        line at all - no data must not print a claim."""
        out = self._render(monkeypatch, capsys,
                           [node(name="old1"), node(name="old2")],
                           columns="400")
        assert "os:" not in out
        header = self._header_line(out)
        assert "OS" in header.split()   # the column still exists...
        rows = [ln for ln in out.splitlines() if ln.strip().startswith("old1")]
        assert rows and "\u2014" in rows[0]  # ...and honestly empty
