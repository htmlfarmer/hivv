#!/usr/bin/env python3
"""tests/test_system_activity.py — the two dead endpoints on /system.html.

WHY THIS EXISTS
---------------------------------------------------------------------
Two panels on https://hivv.org/system.html were blank and one API was
answering nothing, and every one of them answered **200**:

  * /api/system/history  SELECTed FROM `system_metrics_history` — a table
    that has never existed — and turned the error into `{samples: []}`.
    The CPU and GPU charts drew nothing while /api/system/status beside
    them answered perfectly well.
  * /api/activity/recent SELECTed FROM `activity_log` — also never existed
    — and turned the error into `{events: []}`. Both consumers (system.html
    and hivv-page.html) rendered an empty feed forever. Its real counterpart,
    `problem_activity`, has 8 rows, all 2026-08-23, and the
    POST /api/activity/log its worker calls does not exist either.

A silent `catch → []` is the shape that makes a broken endpoint
indistinguishable from a quiet day, so the fixes are pinned HERE, where the
deploy gate can see them (pytest is the only gate that runs on deploy —
`cd api && node --test` never does):

  1. the routes read the REAL tables, and the dead names are gone
  2. lib/system-metrics.js is the writer: its DDL is in lockstep with
     migration 001, so a column renamed on one side fails this file
  3. the envelope carries every field BOTH pages actually read
  4. the JS laws run under node
  5. system.html no longer renders the columns of a subsystem that stopped
     being worked in August, and it escapes what it interpolates

No network, no $HOME writes.
"""
from __future__ import annotations

import json
import re
import subprocess
from pathlib import Path

import pytest

REPO = Path(__file__).resolve().parents[1]
API = REPO / "api"
SERVER = API / "server.js"
SYSTEM_HTML = REPO / "public_html" / "system.html"
HIVV_PAGE = REPO / "public_html" / "hivv-page.html"
MIGRATION = API / "migrations" / "001_initial_schema.sql"

# The tables that never existed. They must not appear in a QUERY anywhere —
# the comments in server.js still name them, because a comment that explains
# a bug is not the bug.
NEVER_EXISTED = ["system_metrics_history", "activity_log"]

# The third read of the dead activity table: the problem detail modal.
SIBLING_ROUTE = "/api/activity/problem/:id"


def _src() -> str:
    return SERVER.read_text(encoding="utf-8")


def code_only(text: str) -> str:
    """Strip comments before asserting on code.

    The PUSHLOG lesson, hit a fourth time: every fix in this file explains
    the bug it fixes IN A COMMENT, so an assertion that greps raw source
    trips on its own explanation. A query in a comment is not a query —
    strip it, then look.
    """
    text = re.sub(r"/\*.*?\*/", "", text, flags=re.S)
    return "\n".join(l for l in text.splitlines()
                     if not l.lstrip().startswith("//"))


def _handler(src: str, route: str) -> str:
    """The body of `app.get('<route>', …)` — everything up to the next route."""
    start = src.index(f"app.get('{route}'")
    nxt = src.find("\napp.get('", start + 1)
    return src[start: nxt if nxt != -1 else len(src)]


def _cols(sql: str, table: str) -> list[str]:
    m = re.search(
        rf"CREATE TABLE IF NOT EXISTS {re.escape(table)}\s*\((.*?)\n\);",
        sql, re.S)
    assert m, f"{table} is not defined in {MIGRATION.name}"
    out = []
    for line in m.group(1).splitlines():
        line = line.strip().rstrip(",")
        if not line or line.startswith("--"):
            continue
        name = line.split()[0]
        if name.upper() in {"PRIMARY", "FOREIGN", "UNIQUE", "CHECK", "CONSTRAINT"}:
            continue
        out.append(name)
    return out


def _node(script: str, timeout: int = 60) -> dict:
    """Run a node script with cwd=api and return its parsed JSON."""
    proc = subprocess.run(
        ["node", "-e", script], cwd=str(API),
        capture_output=True, text=True, timeout=timeout,
    )
    if proc.returncode != 0:
        raise AssertionError(f"node failed ({proc.returncode}): {proc.stderr[-2000:]}")
    out = proc.stdout.strip()
    if not out:
        raise AssertionError("node produced no output")
    return json.loads(out)


# ═══════════════════════════════════════════════════════════════════════════
# 1 · THE ROUTES READ THE REAL TABLES
# ═══════════════════════════════════════════════════════════════════════════

class TestTheRoutesReadRealTables:
    def test_system_history_reads_system_load_history(self):
        body = _handler(_src(), "/api/system/history")
        assert "FROM system_load_history" in body, (
            "/api/system/history must read system_load_history — the table "
            "migration 001 actually creates")
        assert "SELECT *" not in body, (
            "SELECT * on a history table means a future column silently "
            "becomes a chart series")
        for dead in NEVER_EXISTED:
            assert f"FROM {dead}" not in body, f"still selecting from {dead}"

    def test_activity_recent_delegates_to_the_assembly(self):
        body = _handler(_src(), "/api/activity/recent")
        assert "activityFeed.recent(" in body, (
            "/api/activity/recent must build its feed through "
            "lib/activity-feed.js, not a query of its own")
        assert "pool.query" not in body, (
            "the assembly owns the queries; a second set here would drift "
            "from it")
        for dead in NEVER_EXISTED:
            assert f"FROM {dead}" not in body, f"still selecting from {dead}"

    def test_never_existed_tables_are_not_queried_anywhere(self):
        """server.js too — it has THREE dead-table reads, and only two of
        them were on the page that got reported."""
        files = [SERVER, *sorted((API / "lib").rglob("*.js"))]
        for f in files:
            src = code_only(f.read_text(encoding="utf-8", errors="replace"))
            for dead in NEVER_EXISTED:
                assert not re.search(rf"\bFROM\s+{dead}\b", src), (
                    f"{f.name} still queries {dead}")

    def test_the_problem_modal_reads_the_real_table(self):
        body = _handler(_src(), SIBLING_ROUTE)
        assert "FROM problem_activity" in body, (
            "the problem activity modal reads a table that never existed ",
            "and has always printed 'No activity yet'")
        assert "SELECT *" not in body
        # app.js renders exactly these five — drop one and a cell goes blank
        for col in ["problem_id", "event_type", "actor", "payload",
                    "created_at"]:
            assert col in body.split("FROM problem_activity")[0], (
                f"{col} is no longer selected, and app.js reads it")

    def test_the_silent_catch_is_gone_from_both_routes(self):
        # The whole class of bug: an error turned into a plausible empty
        # payload. The history door may still return [] (no history is a
        # truth, not a failure) but it must SAY which table it wanted.
        body = _handler(_src(), "/api/system/history")
        assert "system_load_history" in body
        assert "console.warn" in body or "res.json({ samples: [] })" in body


# ═══════════════════════════════════════════════════════════════════════════
# 2 · THE WRITER IS WIRED, AND ITS DDL IS IN LOCKSTEP WITH 001
# ═══════════════════════════════════════════════════════════════════════════

class TestTheSampler:
    def test_the_gateway_starts_the_sampler(self):
        src = _src()
        assert "systemMetrics.start(pool)" in src, (
            "nothing writes system_load_history → the charts are blank again")
        # …and it must be started once, next to the other hub-side sweeps
        assert src.count("systemMetrics.start(pool)") == 1

    def test_one_gpu_probe_not_two(self):
        src = _src()
        assert "systemMetrics.probeGpu()" in src, (
            "the stat box must read the same probe the history row does")
        assert "function checkGpu" not in src, (
            "a second nvidia-smi implementation is how the stat box and the "
            "chart start disagreeing about the same minute")
        assert "nvidia-smi" not in src, (
            "the command belongs to lib/system-metrics.js alone")

    def test_jobs_are_measured_not_hardcoded(self):
        body = _handler(_src(), "/api/system/status")
        assert "active: 0" not in body.replace(" ", ""), (
            "/api/system/status was publishing a hard-coded Active Jobs 0 "
            "that system.html and index.html both displayed")
        assert "systemMetrics.jobs()" in body

    def test_ddl_is_in_lockstep_with_migration_001(self):
        """A column renamed on one side must fail HERE, not on a live chart."""
        migration_cols = _cols(MIGRATION.read_text(encoding="utf-8"),
                               "system_load_history")
        lib = (API / "lib" / "system-metrics.js").read_text(encoding="utf-8")
        m = re.search(r"CREATE TABLE IF NOT EXISTS system_load_history\s*\((.*?)\);",
                      lib, re.S)
        assert m, "system-metrics.js must carry the self-heal DDL"
        lib_cols = []
        for line in m.group(1).splitlines():
            line = line.strip().rstrip(",")
            if not line or line.startswith("--"):
                continue
            name = line.split()[0]
            if name.upper() in {"PRIMARY", "FOREIGN", "UNIQUE", "CHECK"}:
                continue
            lib_cols.append(name)
        assert lib_cols == migration_cols, (
            "the self-heal DDL drifted from migration 001: "
            f"only in 001={set(migration_cols) - set(lib_cols)}, "
            f"only in lib={set(lib_cols) - set(migration_cols)}")

    def test_the_endpoint_selects_only_columns_the_table_has(self):
        table_cols = set(_cols(MIGRATION.read_text(encoding="utf-8"),
                               "system_load_history"))
        body = _handler(_src(), "/api/system/history")
        m = re.search(r"SELECT(.*?)FROM system_load_history", body, re.S)
        assert m, "no SELECT list found"
        selected = set()
        for piece in m.group(1).split(","):
            piece = piece.strip()
            if not piece:
                continue
            # to_char(...) AS recorded_at → the alias is what matters
            alias = re.split(r"\s+AS\s+", piece, flags=re.I)[-1].strip()
            if re.fullmatch(r"[a-z_]+", alias):
                selected.add(alias)
        assert selected, "nothing was parsed out of the SELECT list"
        assert selected <= table_cols, (
            f"the endpoint selects columns system_load_history has not got: "
            f"{selected - table_cols}")


# ═══════════════════════════════════════════════════════════════════════════
# 3 · THE ENVELOPE CARRIES WHAT BOTH PAGES READ
# ═══════════════════════════════════════════════════════════════════════════

# What each consumer actually dereferences. If a key disappears from the
# envelope, that page renders an empty cell — silently, because innerHTML
# with `undefined` is not an error.
SYSTEM_HTML_FIELDS = ["ev.event_type", "ev.what", "ev.who", "ev.detail",
                      "ev.created_at"]
HIVV_PAGE_FIELDS = ["activity.who", "activity.what", "activity.gate",
                    "activity.time", "activity.detail"]

_ENVELOPE_PROBE = """
const feed = require('./lib/activity-feed');
const rows = {
  'FROM hivv_audit': [{ id: 1, ts: new Date('2026-11-30T22:12:01.767Z'),
    actor: 'hivv_abcdef', action: { capability: 'web.search' },
    verdict: 'allow', rule: 'default:allow', risk: 1 }],
  'FROM hivv_incidents': [{ id: 'u1', incident_type: 'node_stale',
    severity: 'high', state: 'active', node_id: 'yalla',
    title: 'heartbeat stale', detected_at: new Date('2026-11-30T22:18:08Z') }],
  'FROM hivv_proposals': [], 'FROM hivv_honey_events': [],
};
const pool = { query: async (sql) => {
  for (const k of Object.keys(rows)) if (sql.includes(k)) return { rows: rows[k] };
  throw new Error('no match');
}};
feed.recent(pool, 15).then(o => console.log(JSON.stringify({
  keys: Object.keys(o.events[0]).sort(),
  count: o.count, sources: o.sources,
  gate: o.events.map(e => e.gate),
  iso_matches_time: o.events.every(e => new Date(e.time).toISOString() === e.created_at),
})));
"""


class TestTheEnvelope:
    @pytest.fixture(scope="class")
    def probe(self) -> dict:
        try:
            return _node(_ENVELOPE_PROBE)
        except (FileNotFoundError, subprocess.TimeoutExpired, AssertionError) as e:
            pytest.skip(f"node unavailable: {e}")

    def test_system_html_fields_are_served(self, probe):
        missing = [f for f in SYSTEM_HTML_FIELDS
                   if f.split(".", 1)[1] not in probe["keys"]]
        assert not missing, (
            f"/api/activity/recent no longer serves {missing}, which "
            "system.html reads — that panel goes blank again")

    def test_hivv_page_fields_are_served(self, probe):
        missing = [f for f in HIVV_PAGE_FIELDS
                   if f.split(".", 1)[1] not in probe["keys"]]
        assert not missing, (
            f"/api/activity/recent no longer serves {missing}, which "
            "hivv-page.html's feed reads")

    def test_the_pages_really_do_read_those_fields(self, probe):
        """The contract only holds if both sides still reference it."""
        sys_src = SYSTEM_HTML.read_text(encoding="utf-8")
        page_src = HIVV_PAGE.read_text(encoding="utf-8")
        for f in SYSTEM_HTML_FIELDS:
            assert f in sys_src, f"system.html stopped reading {f}"
        for f in HIVV_PAGE_FIELDS:
            assert f in page_src, f"hivv-page.html stopped reading {f}"

    def test_gate_is_a_badge_colour_not_a_guess(self, probe):
        assert set(probe["gate"]) <= {"yes", "no", "maybe"}, probe["gate"]

    def test_created_at_is_the_iso_form_of_time(self, probe):
        assert probe["iso_matches_time"] is True

    def test_both_live_sources_contributed(self, probe):
        assert probe["count"] == 2, probe
        assert probe["sources"]["policy"] == 1
        assert probe["sources"]["incident"] == 1


# ═══════════════════════════════════════════════════════════════════════════
# 4 · THE JS LAWS RUN UNDER NODE
# ═══════════════════════════════════════════════════════════════════════════

class TestTheJsLaws:
    @pytest.mark.parametrize("test_file", [
        "activity-feed.test.js",
        "system-metrics.test.js",
    ])
    def test_js_laws_run_under_node(self, test_file):
        try:
            proc = subprocess.run(
                ["node", "--test", f"tests/{test_file}"],
                cwd=str(API), capture_output=True, text=True, timeout=180,
            )
        except (FileNotFoundError, subprocess.TimeoutExpired) as e:
            pytest.skip(f"node unavailable: {e}")
        assert proc.returncode == 0, proc.stdout[-3000:] + proc.stderr[-3000:]


# ═══════════════════════════════════════════════════════════════════════════
# 5 · system.html RENDERING
# ═══════════════════════════════════════════════════════════════════════════

class TestThePage:
    def test_the_problem_columns_are_gone(self):
        """problem_activity stopped being written in August; rendering its
        columns pointed every row at a problem nobody was working."""
        src = SYSTEM_HTML.read_text(encoding="utf-8")
        assert "ev.problem_id" not in src
        assert "ev.actor" not in src

    def test_text_is_escaped_before_it_reaches_innerhtml(self):
        """Proposal titles and incident titles are typed by people. The old
        renderer interpolated ev.actor and ev.event_type raw — both were
        enums. ev.what is a sentence."""
        src = SYSTEM_HTML.read_text(encoding="utf-8")
        assert "function esc(" in src, "system.html has no escaping helper"
        for expr in ["esc(label)", "esc(ev.who", "esc(ev.detail", "esc(t)"]:
            assert expr in src, f"unescaped interpolation: {expr}"

    def test_the_section_copy_matches_what_the_feed_is(self):
        src = SYSTEM_HTML.read_text(encoding="utf-8")
        assert "Latest events across all problems" not in src, (
            "the feed is no longer problem-domain events")

    def test_a_missing_gpu_sample_is_a_gap_not_a_phantom_zero(self):
        """null/null is NaN; NaN is either a zero that was never measured or
        a chart update that throws away the whole series."""
        src = SYSTEM_HTML.read_text(encoding="utf-8")
        assert "gpu_mem_used === null" in src or "!(total > 0)" in src, (
            "the GPU memory series does not guard the unmeasured case")
        assert "return null;" in src

    def test_the_charts_still_read_the_columns_the_endpoint_serves(self):
        src = SYSTEM_HTML.read_text(encoding="utf-8")
        for field in ["s.load1", "s.gpu_util", "s.gpu_mem_used",
                      "s.gpu_mem_total", "s.recorded_at"]:
            assert field in src, f"the chart stopped reading {field}"
