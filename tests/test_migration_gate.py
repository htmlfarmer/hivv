"""K4.2 — the from-scratch migration gate (HIVV_BACKLOG §K4).

"deploy: OK" is not evidence a migration landed: #6 shipped a green deploy
with 034's table self-created by ensureSchema() but its indexes and
capability row missing; #8 shipped green with migrations SKIPPED entirely.
The manual run that caught 034 (scratch DB → apply everything → verify) is
now scripts/check-migrations.sh, run by .github/workflows/migrations.yml on
every PR that touches migrations.

These tests pin the SCRIPT with a fake psql on PATH (the same technique as
test_deploy_aborts_when_a_migration_fails): which files it applies, in what
order, what it does when one fails, and that its verification can actually
go red. No database, no network — the deploy gate's law.
"""
from __future__ import annotations

import os
import shutil
import subprocess
from pathlib import Path

import pytest

REPO = Path(__file__).resolve().parents[1]
SCRIPT = REPO / "scripts" / "check-migrations.sh"
MIG_DIR = REPO / "api" / "migrations"
WORKFLOW = REPO / ".github" / "workflows" / "migrations.yml"

FAKE_PSQL = """#!/usr/bin/env bash
# fake psql: records every invocation, answers the script's probes from env.
printf '%s\n' "$*" >> "$FAKE_LOG"
for a in "$@"; do
    if [ "$prev" = "-f" ]; then
        base=$(basename "$a")
        if [ -n "$FAKE_FAIL_ON" ] && [ "$base" = "$FAKE_FAIL_ON" ]; then exit 1; fi
        exit 0
    fi
    prev="$a"
done
case "$*" in
    *"pg_roles WHERE rolname='hivv'"*)
        [ "$FAKE_ROLE_EXISTS" = "1" ] && echo 1
        ;;
    *"count(*) FROM pg_tables"*) echo "$FAKE_TABLES" ;;
    *"count(*) FROM hivv_capabilities"*) echo "$FAKE_CAPS" ;;
esac
exit 0
"""


@pytest.fixture()
def fake_psql(tmp_path):
    """A psql that logs everything and answers probes from env knobs."""
    bindir = tmp_path / "bin"
    bindir.mkdir()
    fake = bindir / "psql"
    fake.write_text(FAKE_PSQL, encoding="utf-8")
    fake.chmod(0o755)
    log = tmp_path / "psql.log"
    log.write_text("", encoding="utf-8")

    def run(*, fail_on="", role_exists="1", tables="77", caps="42", extra_env=None):
        env = dict(os.environ)
        env.update({
            "PATH": f"{bindir}:{env.get('PATH', '')}",
            "FAKE_LOG": str(log),
            "FAKE_FAIL_ON": fail_on,
            "FAKE_ROLE_EXISTS": role_exists,
            "FAKE_TABLES": tables,
            "FAKE_CAPS": caps,
            "HIVV_MIG_DB": "hivv_migcheck_test",
        })
        if extra_env:
            env.update(extra_env)
        proc = subprocess.run(["bash", str(SCRIPT)], capture_output=True,
                              text=True, env=env, timeout=120, cwd=REPO)
        return proc, log.read_text(encoding="utf-8")

    return run


def _applied(log: str) -> list[str]:
    """The migration files the fake psql saw via -f, in order."""
    out = []
    for line in log.splitlines():
        parts = line.split()
        if "-f" in parts:
            out.append(Path(parts[parts.index("-f") + 1]).name)
    return out


# ── the happy path ─────────────────────────────────────────────────────────

def test_script_exists_and_parses():
    assert SCRIPT.is_file()
    assert os.access(SCRIPT, os.X_OK), "CI runs ./scripts/check-migrations.sh directly"
    r = subprocess.run(["bash", "-n", str(SCRIPT)], capture_output=True, text=True)
    assert r.returncode == 0, r.stderr


def test_every_migration_applies_in_sorted_order(fake_psql):
    proc, log = fake_psql()
    assert proc.returncode == 0, proc.stderr + proc.stdout
    applied = _applied(log)
    expected = sorted(p.name for p in MIG_DIR.glob("*.sql"))
    assert applied == expected, (
        "the gate must apply EVERY migration file, numeric order — "
        f"missing: {sorted(set(expected) - set(applied))}, extra: {sorted(set(applied) - set(expected))}")


def test_the_015_duplicate_both_apply(fake_psql):
    # The historical collision (015_node_tps_ping + 015_tip_analytics) is
    # exactly the case a hand-ordered run skips: both must go through, and
    # idempotency is what makes that safe.
    proc, log = fake_psql()
    assert proc.returncode == 0, proc.stderr
    applied = _applied(log)
    assert applied.count("015_node_tps_ping.sql") == 1
    assert applied.count("015_tip_analytics.sql") == 1
    assert applied.index("015_node_tps_ping.sql") < applied.index("015_tip_analytics.sql")


def test_every_psql_invocation_stops_on_error(fake_psql):
    proc, log = fake_psql()
    assert proc.returncode == 0, proc.stderr
    lines = [l for l in log.splitlines() if l.strip()]
    assert lines, "fake psql never called"
    assert all("ON_ERROR_STOP=1" in l for l in lines), (
        "one failing statement must abort the run — a migration that dies "
        "halfway must not read as applied")


def test_fresh_database_is_created_and_dropped(fake_psql):
    proc, log = fake_psql()
    assert proc.returncode == 0, proc.stderr
    assert 'DROP DATABASE IF EXISTS "hivv_migcheck_test"' in log
    assert 'CREATE DATABASE "hivv_migcheck_test"' in log
    assert log.index("CREATE DATABASE") < log.index(_first_file_ref(log)), "create before apply"
    assert log.rindex("DROP DATABASE") > log.index(_first_file_ref(log)), "drop after apply"


def _first_file_ref(log: str) -> str:
    for line in log.splitlines():
        if " -f " in line:
            return line
    raise AssertionError("no -f invocation found")


def test_the_hivv_role_is_ensured_when_missing(fake_psql):
    # 001's ALTER DEFAULT PRIVILEGES ... TO hivv needs the CLUSTER role; a
    # fresh CI cluster does not have it and the first file would fail.
    proc, log = fake_psql(role_exists="0")
    assert proc.returncode == 0, proc.stderr + proc.stdout
    assert "CREATE ROLE hivv LOGIN" in log


def test_existing_role_is_not_recreated(fake_psql):
    proc, log = fake_psql(role_exists="1")
    assert proc.returncode == 0, proc.stderr
    assert "CREATE ROLE" not in log


# ── it can actually go red ─────────────────────────────────────────────────

def test_a_failing_migration_aborts_the_run(fake_psql):
    proc, log = fake_psql(fail_on="022_toolkit.sql")
    assert proc.returncode != 0, "a migration that fails must fail the gate"
    applied = _applied(log)
    assert "022_toolkit.sql" in applied
    after = applied[applied.index("022_toolkit.sql") + 1:]
    assert not after, f"files after the failure must NOT apply: {after}"


def test_too_few_tables_fails_verification(fake_psql):
    # psql exiting 0 is not evidence — an empty file would pass it.
    proc, _ = fake_psql(tables="3")
    assert proc.returncode != 0
    assert "only 3 tables" in (proc.stderr + proc.stdout)


def test_unseeded_capabilities_fails_verification(fake_psql):
    proc, _ = fake_psql(caps="0")
    assert proc.returncode != 0
    assert "hivv_capabilities" in (proc.stderr + proc.stdout)


# ── the workflow runs it ───────────────────────────────────────────────────



# ── the bugs the gate found on its first real run (keep them fixed) ────────

def test_no_migration_returns_rowtype():
    """001 shipped `RETURNS ai_keys%ROWTYPE` — %ROWTYPE is declaration-only
    plpgsql syntax; the SQL parser rejects it at CREATE time, so 001 could
    never apply to a fresh database (002 even documents the fix)."""
    offenders = []
    for p in sorted(MIG_DIR.glob("*.sql")):
        for i, line in enumerate(p.read_text(encoding="utf-8").splitlines(), 1):
            if "%ROWTYPE" in line.upper() and "RETURNS" in line.upper():
                offenders.append(f"{p.name}:{i}: {line.strip()}")
    assert not offenders, "RETURNS ...%ROWTYPE does not parse:\n  " + "\n  ".join(offenders)


def test_001_is_fully_rerunnable():
    """001 was EDITED (the %ROWTYPE fix) — and deploy re-runs CHANGED
    migrations, so this exact file must be safe to apply to a database that
    already has everything: every index guarded, every seed conflict-safe."""
    src = (MIG_DIR / "001_initial_schema.sql").read_text(encoding="utf-8")
    plain_indexes = [
        line.strip() for line in src.splitlines()
        if line.strip().upper().startswith("CREATE INDEX ")
        and "IF NOT EXISTS" not in line.upper()
    ]
    assert not plain_indexes, f"unguarded CREATE INDEX in a file the next deploy re-runs: {plain_indexes}"
    assert "ON CONFLICT (key) DO NOTHING" in src, "gateway_config seed must be conflict-safe"
    assert "ON CONFLICT (name) DO UPDATE" in src, "ai_providers seed must be conflict-safe"
    assert "CREATE TABLE IF NOT EXISTS" in src
    # the function001 creates must parse: RECORD, exactly as 002 rewrites it
    assert ") RETURNS RECORD AS $$" in src

def test_ci_workflow_runs_the_script_against_postgres():
    wf = WORKFLOW.read_text(encoding="utf-8")
    assert "scripts/check-migrations.sh" in wf
    assert "postgres:16" in wf, "a real PostgreSQL service — the point of the check"
    assert "api/migrations/**" in wf, "must trigger when migrations change"
    # paths-filtered, NOT required: a skipped required check blocks PRs forever
    # (the installers.yml lesson) — this one is advisory like the rest.
    assert "health-cmd" in wf, "the job must wait for the service, not race it"
