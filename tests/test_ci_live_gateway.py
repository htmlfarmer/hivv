"""K5.2 — CI boots a gateway, so the LIVE tests stop skipping (§K5).

Before this, 18 test files called gatewayUp() on :3011, got false, and
SKIPPED — every one of them. "CI green" meant "the offline tests are
green", and that is exactly the blind spot that hid the browser-sign bug
until production (the architecture review's #1 priority).

Pinned here: the boot step exists, runs BEFORE the node pass, is local-
mode (no database, no network, no hive), health-gates so a boot that
never comes up FAILS the job instead of silently restoring the old blind
spot, tears down with its log on every outcome, and uses the SAME url the
LIVE tests probe. The workflow parses as YAML.
"""
from __future__ import annotations

from pathlib import Path

import yaml

REPO = Path(__file__).resolve().parents[1]
WORKFLOW = REPO / ".github" / "workflows" / "local-install.yml"


def _steps(doc):
    return doc["jobs"]["unit"]["steps"]


def _step_named(doc, prefix):
    for s in _steps(doc):
        if str(s.get("name", "")).startswith(prefix):
            return s
    raise AssertionError(f"no step named {prefix!r}")


def test_workflow_parses_and_the_unit_job_exists():
    doc = yaml.safe_load(WORKFLOW.read_text(encoding="utf-8"))
    assert "unit" in doc["jobs"]


def test_the_gateway_boots_before_the_node_pass():
    """Order IS the contract: schema → boot → the one node run — LIVE
    tests execute in the SAME pass (booting after would double the job)."""
    doc = yaml.safe_load(WORKFLOW.read_text(encoding="utf-8"))
    names = [str(s.get("name", "")) for s in _steps(doc)]
    i_schema = next(i for i, n in enumerate(names) if n.startswith("Fresh schema"))
    i_boot = next(i for i, n in enumerate(names) if n.startswith("Boot a gateway"))
    i_node = next(i for i, n in enumerate(names) if n.startswith("Node tests"))
    assert i_schema < i_boot < i_node, names


def test_the_boot_is_database_backed_and_health_gated():
    """A boot that never comes up must FAIL the job — a silent skip here
    would restore the exact blind spot this step exists to close.

    NOT local mode: the first-ever gateway boot in CI ran pool=null and
    failed every DB-backed LIVE test — they were written against gateways
    WITH a database. The hive stays out (HIVV_HIVE_JOIN never set)."""
    doc = yaml.safe_load(WORKFLOW.read_text(encoding="utf-8"))
    step = _step_named(doc, "Boot a gateway for the LIVE suites")
    assert step.get("if") == "runner.os == 'Linux'", (
        "no Docker on macOS = no database = a pool-null gateway would fail "
        "every DB-backed LIVE test — that leg skips them, as it always did")
    script = step["run"]
    assert "HIVV_DB_PASSWORD=" in script, "pool forms only with a password"
    assert "DB_NAME=hivv_ci" in script, "the schema the step before created"
    assert "HIVV_HIVE_JOIN" not in script, "a CI runner must never join the hive"
    assert "::error::gateway never became healthy" in script
    assert "exit 1" in script, "health-gated: no healthy gateway = red job"
    assert "api/health" in script


def test_postgres_starts_as_a_linux_only_step_and_schema_is_fresh():
    """A STEP, not a job-level service: GitHub service containers need
    Docker and the macOS runner has none (the job died at 'docker:
    command not found'). Postgres starts on Linux only; macOS keeps its
    historical offline-only run. The schema arrives via the K4.2 gate,
    reused not reimplemented."""
    doc = yaml.safe_load(WORKFLOW.read_text(encoding="utf-8"))
    assert "services" not in doc["jobs"]["unit"], (
        "job-level services break the macOS leg — use the docker step")
    pg = _step_named(doc, "Postgres for the LIVE suites")
    assert pg.get("if") == "runner.os == 'Linux'"
    assert "postgres:16" in pg["run"]
    assert "pg_isready" in pg["run"], "health-wait before the schema"
    step = _step_named(doc, "Fresh schema for the LIVE suites")
    assert step.get("if") == "runner.os == 'Linux'"
    assert "check-migrations.sh --keep" in step["run"], "reuse the gate"
    assert "HIVV_MIG_DB=hivv_ci" in step["run"]


def test_the_boot_url_is_the_one_the_live_tests_probe():
    """The LIVE suites check http://127.0.0.1:3011/api/health — the boot
    must serve exactly that, or the tests skip just the same."""
    step = _step_named(yaml.safe_load(WORKFLOW.read_text(encoding="utf-8")),
                       "Boot a gateway for the LIVE suites")
    assert "127.0.0.1:3011/api/health" in step["run"]
    # The probe URL is usually split (BASE = 'http://localhost:3011' plus
    # '/api/health'), so count by the port every gatewayUp family uses.
    probes = 0
    for f in (REPO / "api" / "tests").glob("*.test.js"):
        src = f.read_text(encoding="utf-8")
        if "gatewayUp" in src and "3011" in src:
            probes += 1
    assert probes >= 15, f"the LIVE probes moved off :3011? found only {probes}"


def test_teardown_runs_on_every_outcome_and_keeps_the_log():
    step = _step_named(yaml.safe_load(WORKFLOW.read_text(encoding="utf-8")),
                       "Gateway log + teardown")
    assert step.get("if") == "always()", "a red step must still leave its evidence"
    assert "tail" in step["run"], "the gateway log is the first thing to read"
    assert "kill" in step["run"]


def test_the_job_timeout_left_room_for_the_live_suites():
    doc = yaml.safe_load(WORKFLOW.read_text(encoding="utf-8"))
    timeout = doc["jobs"]["unit"]["timeout-minutes"]
    assert timeout >= 25, (
        "the offline suite measured ~18min on the slowest leg and the LIVE "
        f"suites (formerly skips) now run on top — {timeout} is too tight")
