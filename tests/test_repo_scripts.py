"""Repo workflow scripts: deploy.sh · sync-mirrors.sh · MOVES.md.

These pin the SAFETY RAILS of the single-repo workflow (MOVES.md,
2026-11-25 — hivvz folded back into hivv):

 * deploy refuses a foreign origin, a STALE hivvz origin, a non-main branch
   and a dirty tree — all BEFORE any fetch/pm2 touch;
 * sync-mirrors refuses a foreign origin, and regenerates the WEBSITE
   projection (hivv.org) from LOCAL bare repos standing in for GitHub
   (fully offline);
 * the scripts exist, are executable, strict-bash, and carry their flags;
 * MOVES.md / AGENTS.md / CONTRIBUTING.md document the topology.

The scripts `cd` to their OWN parent — so every fixture runs a COPY installed
inside the fixture repo. Nothing here contacts github.com or the real gateway.
"""
from __future__ import annotations

import os
import shutil
import subprocess
from pathlib import Path

import pytest

REPO = Path(__file__).resolve().parents[1]
SCRIPTS = REPO / "scripts"
DEPLOY = SCRIPTS / "deploy.sh"
SYNC = SCRIPTS / "sync-mirrors.sh"


def run(args, cwd, *, env=None, check=True):
    """Run a command with a hermetic env (no DB password inherited)."""
    full_env = dict(os.environ)
    full_env.pop("HIVV_DB_PASSWORD", None)
    if env:
        full_env.update(env)
    proc = subprocess.run(
        [str(a) for a in args], cwd=str(cwd), env=full_env,
        capture_output=True, text=True, timeout=120,
    )
    if check and proc.returncode != 0:
        raise AssertionError(
            f"command failed ({proc.returncode}): {' '.join(map(str, args))}\n"
            f"stdout:\n{proc.stdout}\nstderr:\n{proc.stderr}"
        )
    return proc


def git(cwd, *args, check=True):
    return run(["git", *args], cwd, check=check)


def init_repo(path: Path, branch: str = "main") -> Path:
    """Fresh repo, identity set locally, global hooks bypassed (hermetic)."""
    path.mkdir(parents=True, exist_ok=True)
    git(path, "init", "-b", branch)
    git(path, "config", "user.email", "test@example.invalid")
    git(path, "config", "user.name", "Repo Scripts Test")
    git(path, "config", "core.hooksPath", "/dev/null")
    return path


def clone_repo(src: Path, dst: Path) -> Path:
    run(["git", "clone", str(src), str(dst)], dst.parent)
    git(dst, "config", "user.email", "test@example.invalid")
    git(dst, "config", "user.name", "Repo Scripts Test")
    git(dst, "config", "core.hooksPath", "/dev/null")
    return dst


def install_script(repo: Path, script: Path) -> Path:
    """The scripts cd to their own parent — run a COPY inside the fixture."""
    (repo / "scripts").mkdir(exist_ok=True)
    dest = repo / "scripts" / script.name
    shutil.copy(script, dest)
    dest.chmod(0o755)
    return dest


def commit_file(repo: Path, rel: str, content: str, msg: str = "add") -> None:
    p = repo / rel
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_text(content, encoding="utf-8")
    git(repo, "add", "-A")
    git(repo, "commit", "-m", msg)


# ── static pins ─────────────────────────────────────────────────────────────

@pytest.mark.parametrize("script", [DEPLOY, SYNC])
def test_script_exists_executable_strict_bash(script):
    assert script.is_file(), f"{script} missing"
    assert os.access(script, os.X_OK), f"{script} not executable"
    text = script.read_text(encoding="utf-8")
    assert text.startswith("#!/usr/bin/env bash"), "wrong shebang"
    assert "set -euo pipefail" in text, "must fail fast"
    assert "--help" in text, "must document itself"


def test_deploy_flags_and_rails_present():
    text = DEPLOY.read_text(encoding="utf-8")
    assert "--dry-run" in text and "--fast" in text
    assert "merge --ff-only" in text, "deploy must never diverge"
    assert "htmlfarmer/hivv.git" in text, "origin rail pins the canonical repo"
    assert "git status --porcelain" in text, "dirty-tree rail"
    assert "api/health" in text, "health poll"
    assert "rollback" in text, "automatic rollback"
    # rail 4 — without it two deploys can interleave and one rollback reverts
    # the other's green merge (the 2026-12-02 marker/HEAD divergence).
    assert "rail 4:" in text, "one-deploy-at-a-time rail"
    assert 'mkdir "$LOCKDIR"' in text, "the lock must be an atomic mkdir"
    assert "trap " in text and "EXIT" in text, (
        "the lock must be released on every exit path")


def test_sync_flags_and_safety_present():
    text = SYNC.read_text(encoding="utf-8")
    assert "--dry-run" in text
    assert "htmlfarmer/hivv.git" in text, "origin rail pins the canonical repo"
    assert "--force-with-lease" in text, "projection must lease, not blind-force"
    assert "GIT_INDEX_FILE" in text, "must not disturb the shared index"
    assert "subtree split" in text, "website projection source"
    assert "htmlfarmer/hivv.org.git" in text, "projection remote"
    # no blind --force anywhere outside a lease
    for line in text.splitlines():
        stripped = line.strip()
        if stripped.startswith("#"):
            continue
        assert "--force-with-lease" in stripped or "--force " not in stripped, (
            f"blind --force found: {line}"
        )


def test_moves_md_documents_topology():
    text = (REPO / "MOVES.md").read_text(encoding="utf-8")
    # the canonical repo + the fold-up entry
    assert "htmlfarmer/hivv.git" in text
    assert "ARCHIVED" in text, "the hivvz fold-up must be recorded"
    assert "sync-mirrors" in text and "deploy.sh" in text
    assert "2026-11-25" in text, "the topology entries must be dated"
    assert "nohup.out" in text, "pending cleanups belong here"


def test_agents_and_contributing_document_the_workflow():
    agents = (REPO / "AGENTS.md").read_text(encoding="utf-8")
    assert "Repository topology" in agents
    assert "htmlfarmer/hivv.git" in agents, "canonical clone URL"
    assert "ARCHIVED" in agents, "the hivvz archive must be documented"
    contrib = (REPO / "CONTRIBUTING.md").read_text(encoding="utf-8")
    assert "Repository topology" in contrib
    assert "htmlfarmer/hivv.git" in contrib
    assert "scripts/deploy.sh" in contrib


def test_gitignore_covers_db_password():
    text = (REPO / ".gitignore").read_text(encoding="utf-8")
    assert ".db-password" in text, (
        "setup.sh writes the DB password to the repo root — must be ignored"
    )


def test_every_runtime_store_in_api_data_is_ignored(tmp_path):
    """A store that rail 3 cannot see still blocks every deploy.

    `deploy.sh` refuses a dirty tree, and `git status` reports an
    UNTRACKED file as dirty. So a runtime store whose .gitignore line was
    forgotten does not merely look untidy — it makes the ONLY sanctioned
    deploy path refuse to run, for everyone, forever, while the file keeps
    being rewritten every heartbeat.

    Found live 2026-11-29: the dream-wall route added `dreams.json` in
    the api/data/ directory and shipped without its ignore line.
    Production went `dirty=0` -> `dirty=1` with a file no session had
    written, and the watcher blamed "another session". Every sibling
    (nodes · inbox · identities · party · wishes · recommendations) had
    one; dreams did not.

    The list is DERIVED from the source, not typed here — a new store is
    covered the moment it is written, which is the only version of this
    test that survives the next feature.
    """
    import re

    # path.join(__dirname, '..', 'data', 'inbox.json')  — the house style.
    pat = re.compile(r"['\"]data['\"]\s*,\s*['\"]([a-z0-9_-]+\.json)['\"]")
    stores: set[str] = set()
    for src in (REPO / "api").rglob("*.js"):
        # node_modules ships a DIRECTORY called ipaddr.js — read_text() on
        # it raises IsADirectoryError, which failed the whole suite inside
        # the nested `hivv verify` run (found 2026-11-29). Only real files.
        if not src.is_file():
            continue
        if "node_modules" in src.parts:
            continue
        stores.update(pat.findall(src.read_text(encoding="utf-8")))

    assert stores, (
        "no api/data/*.json stores found in source — the pattern the test "
        "relies on has drifted"
    )

    # Ask git — but in a THROWAWAY repo holding only .gitignore.
    #
    # Asking this checkout would read .git/info/exclude too, and that file
    # is (a) never committed and (b) SHARED BY EVERY WORKTREE. On this box
    # it already carries `api/data/`, so editing .gitignore could not make
    # the check fail — the local state masked the very regression the test
    # exists to catch (found 2026-11-29). CI clones have no such exclude,
    # so a green here meant nothing about a green there.
    #
    # A fresh repo has only the committed rules — which is what ships.
    ignore = (REPO / ".gitignore").read_text(encoding="utf-8")
    sandbox = tmp_path / "ignorecheck"
    sandbox.mkdir()
    subprocess.run(["git", "init", "-q", str(sandbox)], check=True,
                   capture_output=True)
    (sandbox / ".gitignore").write_text(ignore, encoding="utf-8")

    missing = []
    for store in sorted(stores):
        rel = f"api/data/{store}"
        proc = subprocess.run(
            ["git", "check-ignore", "-q", rel], cwd=str(sandbox),
            capture_output=True, check=False,
        )
        if proc.returncode != 0:
            missing.append(rel)

    assert not missing, (
        "runtime stores git does NOT ignore — each one blocks deploy.sh "
        "rail 3 (dirty tree) forever, because the gateway rewrites it "
        "every heartbeat:\n  " + "\n  ".join(missing)
    )
    # and the list must be non-trivial, or the source pattern drifted
    assert len(stores) >= 5, f"expected the api/data stores, found: {stores}"


def test_secret_guard_suppresses_blnq_test_vector():
    text = (REPO / ".secret-guard-suppress").read_text(encoding="utf-8")
    assert "api/tests/interop\\.test\\.js" in text, (
        "the blnq HMAC test vector must stay path-suppressed or pushes break"
    )


# ── deploy rails (offline: rails fire before any fetch) ─────────────────────

def test_deploy_refuses_foreign_origin(tmp_path):
    repo = init_repo(tmp_path / "work")
    commit_file(repo, "x.txt", "hi")
    git(repo, "remote", "add", "origin", "https://github.com/evil/evil.git")
    script = install_script(repo, DEPLOY)
    proc = run([script], repo, check=False)
    assert proc.returncode != 0
    assert "REFUSED" in proc.stderr and "htmlfarmer/hivv.git" in proc.stderr


def test_deploy_refuses_stale_hivvz_origin(tmp_path):
    # a machine that never ran the MOVES.md set-url one-liner must be told
    # exactly what to run — pushing to the ARCHIVED repo would fail anyway
    repo = init_repo(tmp_path / "work")
    commit_file(repo, "x.txt", "hi")
    git(repo, "remote", "add", "origin", "git@github.com:htmlfarmer/hivvz.git")
    script = install_script(repo, DEPLOY)
    proc = run([script], repo, check=False)
    assert proc.returncode != 0
    assert "REFUSED" in proc.stderr
    assert "git remote set-url origin git@github.com:htmlfarmer/hivv.git" in proc.stderr


def test_deploy_refuses_wrong_branch(tmp_path):
    repo = init_repo(tmp_path / "work")
    commit_file(repo, "x.txt", "hi")
    git(repo, "remote", "add", "origin", "git@github.com:htmlfarmer/hivv.git")
    git(repo, "checkout", "-b", "feat/x")
    script = install_script(repo, DEPLOY)
    proc = run([script], repo, check=False)
    assert proc.returncode != 0
    assert "REFUSED" in proc.stderr and "main" in proc.stderr


def test_deploy_refuses_dirty_tree(tmp_path):
    # origin URL passes rail 1 but is never contacted: the dirty rail fires
    # before the fetch.
    repo = init_repo(tmp_path / "work")
    commit_file(repo, "x.txt", "hi")
    git(repo, "remote", "add", "origin", "git@github.com:htmlfarmer/hivv.git")
    (repo / "uncommitted.txt").write_text("work in progress", encoding="utf-8")
    script = install_script(repo, DEPLOY)
    proc = run([script], repo, check=False)
    assert proc.returncode != 0
    assert "REFUSED" in proc.stderr
    assert "uncommitted" in proc.stderr
    # nothing was fetched or merged
    assert "fetching" not in proc.stdout


def _bare_origin(tmp_path: Path) -> Path:
    """A bare repo whose PATH satisfies rail 1 (must end in htmlfarmer/hivv.git).

    The other fixtures add a bare *github* URL, which is fine while a rail
    refuses first — but these two tests have to get all the way to the fetch,
    so the origin has to be both name-compatible and actually fetchable.
    """
    origin = tmp_path / "htmlfarmer" / "hivv.git"
    origin.parent.mkdir(parents=True, exist_ok=True)
    run(["git", "init", "--bare", str(origin)], tmp_path)
    return origin

def _fake_bin(tmp_path: Path, psql: str, *, python_gate: bool = False):
    """Fake pm2 / curl / psql (optionally python3) + the log of what ran.

    Every fixture that gets PAST the rails has to be able to restart the
    gateway — and none of them may restart the REAL one running on this box.
    The log is how a test proves a step DID or DID NOT happen, rather than
    inferring it from the exit code.
    """
    bin_ = tmp_path / "bin"
    bin_.mkdir(exist_ok=True)
    log = tmp_path / "calls.log"
    (bin_ / "pm2").write_text(f'#!/bin/sh\necho "pm2 $*" >> "{log}"\nexit 0\n')
    (bin_ / "curl").write_text(f'#!/bin/sh\necho "curl $*" >> "{log}"\nexit 0\n')
    (bin_ / "psql").write_text(psql)
    # systemctl: the deploy restarts the user-scope dial service best-effort.
    # The fake reports "no unit / no user systemd" so a test run NEVER
    # restarts the REAL hivv-dial on this box (same law as the fake pm2:
    # none of these fixtures may touch the live gateway — or the live shim).
    (bin_ / "systemctl").write_text(
        f'#!/bin/sh\necho "systemctl $*" >> "{log}"\nexit 1\n')
    if python_gate:
        (bin_ / "python3").write_text(
            f'#!/bin/sh\necho "python3 $*" >> "{log}"\nexit 0\n')
    for f in bin_.iterdir():
        f.chmod(0o755)
    env = {"PATH": str(bin_) + os.pathsep + os.environ.get("PATH", "")}
    return env, log


def _deploy_fixture(tmp_path: Path, *, with_migration: bool = False):
    """origin → base (script on main) → prod clone, the shape every
    end-to-end deploy test needs. `.gitignore` covers `.hivv-production`
    the way the real repo does — without it the marker this script WRITES
    would be an untracked file and rail 3 would refuse the second run.

    It covers `.deploy.lock` for the same reason, and that one is load-
    bearing for the LOCK tests specifically: rail 3 runs BEFORE rail 4, so
    an unignored lock would trip "uncommitted files" and hide the
    "another deploy is running" message the lock exists to print."""
    origin = _bare_origin(tmp_path)
    base = init_repo(tmp_path / "base")
    commit_file(base, ".gitignore", ".hivv-production\n.deploy.lock\n")
    commit_file(base, "x.txt", "hi")
    install_script(base, DEPLOY)
    git(base, "add", "-A")
    git(base, "commit", "-m", "deploy script")
    git(base, "remote", "add", "origin", str(origin))
    git(base, "push", "-u", "origin", "main")
    prod = clone_repo(base, tmp_path / "prod")
    git(prod, "remote", "set-url", "origin", str(origin))
    if with_migration:
        commit_file(base, "api/migrations/001_init.sql", "SELECT 1;")
        git(base, "push", "origin", "main")
    return prod, origin, base


def test_deploy_proceeds_when_another_worktree_holds_main(tmp_path):
    """git allows ONE worktree per branch — that must not kill the deploy.

    Found 2026-11-28: production sat on a feature branch — clean, zero
    unpublished commits, byte-identical to origin/main — and rail 2 refused
    it anyway, because another worktree happened to hold `main`. The only
    sanctioned deploy path was dead, with nothing to fix.
    """
    origin = _bare_origin(tmp_path)
    repo = init_repo(tmp_path / "prod")
    commit_file(repo, "x.txt", "hi")
    # The script has to be on MAIN and published BEFORE we branch: a commit
    # that exists only on the feature branch is genuinely unpublished, and the
    # unpublished-code rail must still refuse THAT (it does — verified while
    # writing this test).
    install_script(repo, DEPLOY)
    git(repo, "add", "-A")
    git(repo, "commit", "-m", "deploy script")
    git(repo, "remote", "add", "origin", str(origin))
    git(repo, "push", "-u", "origin", "main")
    git(repo, "checkout", "-b", "feat/x")
    # the exact situation: main is checked out somewhere we cannot touch
    git(repo, "worktree", "add", str(tmp_path / "holder"), "main")

    script = repo / "scripts" / "deploy.sh"

    # Rail 2 passes, so this fixture now gets all the way to the restart and
    # the gate — both faked, so a test can never restart the REAL gateway.
    # (It used to stop at "Already up to date" and never got that far: see
    # Known Issue 7 in the marker test below.)
    env, log = _fake_bin(tmp_path, "#!/bin/sh\nexit 0\n")
    proc = run([script, "--fast"], repo, env=env, check=False)
    out = proc.stdout + proc.stderr
    assert proc.returncode == 0, out
    assert "checked out in ANOTHER" in out, "the held-branch NOTE must be printed"
    assert "REFUSED — on 'feat/x'" not in out, (
        "rail 2 must not refuse what git makes impossible")
    assert "deploy: OK" in out, out
    assert log.exists() and "pm2" in log.read_text(), "the restart must run"


def test_deploy_aborts_when_a_migration_fails(tmp_path):
    """A migration that exits non-zero must ABORT, not warn (Known Issue 6).

    The old branch warned "some items may already exist" and carried on, so
    deploy reported green over a schema that was never applied — 034's CREATE
    TABLE was self-created by ensureSchema while its CREATE INDEX and INSERT
    never ran. The CODE has to roll back too: by the time migrations run, the
    fast-forward has already moved HEAD.
    """
    origin = _bare_origin(tmp_path)
    base = init_repo(tmp_path / "base")
    commit_file(base, "x.txt", "hi")
    install_script(base, DEPLOY)          # track the script in the fixture
    git(base, "add", "-A")
    git(base, "commit", "-m", "deploy script")
    git(base, "remote", "add", "origin", str(origin))
    git(base, "push", "-u", "origin", "main")

    prod = clone_repo(base, tmp_path / "prod")
    # clone_repo points origin at `base`; rail 1 wants the canonical-looking
    # remote, and prod must read origin/main from the BARE repo to see the
    # migration at all.
    git(prod, "remote", "set-url", "origin", str(origin))
    before = git(prod, "rev-parse", "HEAD").stdout.strip()

    # origin moves ahead with a migration prod has never seen
    commit_file(base, "api/migrations/001_init.sql", "SELECT 1;")
    git(base, "push", "origin", "main")

    # A psql that fails, plus fakes for the two things rollback touches, so a
    # hermetic test can never restart the REAL gateway running on this box.
    bin_ = tmp_path / "bin"
    bin_.mkdir()
    (bin_ / "psql").write_text(
        "#!/bin/sh\necho 'ERROR: relation \"x\" does not exist' >&2\nexit 1\n",
        encoding="utf-8")
    (bin_ / "pm2").write_text("#!/bin/sh\nexit 0\n", encoding="utf-8")
    (bin_ / "curl").write_text("#!/bin/sh\nexit 0\n", encoding="utf-8")
    for f in (bin_ / "psql", bin_ / "pm2", bin_ / "curl"):
        f.chmod(0o755)
    env = {
        "PATH": str(bin_) + os.pathsep + os.environ.get("PATH", ""),
        # "dummy" is the pre-commit secret guard's own test-fixture word — it
        # matches PASSWORD=value, so a fixture must say what it is.
        "HIVV_DB_PASSWORD": "dummy",
    }

    # `prod` is a CLONE of `base`, which already tracks the script — copying it
    # again would be byte-identical and there would be nothing to commit.
    script = prod / "scripts" / "deploy.sh"
    assert script.is_file(), "the clone must already carry deploy.sh"

    proc = run([script], prod, env=env, check=False)
    out = proc.stdout + proc.stderr
    assert proc.returncode != 0, f"a migration failure must fail the deploy: {out}"
    assert "MIGRATION FAILED" in out, out
    assert "001_init.sql" in out, out
    assert "rolling back to" in out, "the CODE must roll back too"
    assert "already exist" not in out, "the old warn-and-continue path is gone"

    after = git(prod, "rev-parse", "HEAD", check=False).stdout.strip()
    assert after == before, f"rollback must restore {before}, got {after}"


def test_deploy_never_expands_the_db_password_bare():
    """A bare expansion of a possibly-unset variable under `set -u` kills the
    deploy — and the crash was in the message ABOUT the missing variable.

    feedback #420 (found live deploying HIVV-MATCH, 2026-11-29): the guard
    read `${HIVV_DB_PASSWORD:-}` correctly, the hint on the no-password
    branch expanded it bare, and bash aborted AFTER the fast-forward but
    BEFORE migration/restart/gate — tree advanced, schema and gateway behind,
    and the re-run then exited at "Already up to date" so the crashed steps
    never re-ran by themselves. Pin the whole class, not just line 157.
    """
    text = DEPLOY.read_text(encoding="utf-8")
    assert "${HIVV_DB_PASSWORD}" not in text, (
        "bare ${HIVV_DB_PASSWORD} under set -u — use ${HIVV_DB_PASSWORD:-…}")


def test_deploy_applies_migrations_over_trust_auth_when_no_password(tmp_path):
    """No password is NOT the same as no connection (Known Issue 8).

    The gateway box has no password anywhere — `psql -U hivv` connects over
    TRUST. The old guard skipped whenever no password VARIABLE was set, so
    every deploy here skipped its migrations and still ended in
    `deploy: OK`: a fully green deploy with zero schema applied, which
    never trips the Known-6 abort because the migration is never attempted.

    The feedback-#420 law is kept too: a missing password must never crash
    the deploy on an `unbound variable`.
    """
    prod, _origin, _base = _deploy_fixture(tmp_path, with_migration=True)
    # psql succeeds at everything, including the `SELECT 1` probe — which is
    # exactly what a healthy trust-auth connection looks like. Present on
    # purpose: macOS runners have no psql and would take the "psql not
    # installed" branch instead of the one this test exists to pin.
    env, _log = _fake_bin(tmp_path, "#!/bin/sh\nexit 0\n")

    script = prod / "scripts" / "deploy.sh"
    proc = run([script, "--fast"], prod, env=env, check=False)
    out = proc.stdout + proc.stderr
    assert proc.returncode == 0, f"a missing password must not kill the deploy: {out}"
    assert "applied: api/migrations/001_init.sql" in out, (
        "trust auth is a real connection — the migration must run: " + out)
    assert "no DB password" not in out, out
    assert "local-first mode" not in out, out
    assert "unbound variable" not in out, out
    assert "MIGRATION FAILED" not in out, out
    assert "deploy: OK" in out, out


def test_deploy_refuses_green_when_the_db_is_there_but_unauthorized(tmp_path):
    """A server we cannot get into must not become a green deploy.

    Skipping here would repeat Known Issue 6 in a new costume: `applied:`
    never printed, schema behind the code, and `deploy: OK` at the end. The
    distinction that matters is "no server" (local-first, a supported
    configuration) versus "server, but not us" (a real failure).
    """
    prod, _origin, _base = _deploy_fixture(tmp_path, with_migration=True)
    psql = ("#!/bin/sh\n"
            "echo psql: error: FATAL: password authentication failed for user hivv >&2\n"
            "exit 1\n")
    env, _log = _fake_bin(tmp_path, psql)

    script = prod / "scripts" / "deploy.sh"
    proc = run([script, "--fast"], prod, env=env, check=False)
    out = proc.stdout + proc.stderr
    assert proc.returncode != 0, f"an unapplied schema must not go green: {out}"
    assert "MIGRATIONS NOT APPLIED" in out, out
    assert "applied:" not in out, out
    assert "deploy: OK" not in out, out
    assert "rolling back to" in out, "the CODE must roll back too"


def test_deploy_treats_no_server_as_local_first_not_as_a_failure(tmp_path):
    """A clone with no PostgreSQL must still deploy — local-first is a law.

    Same shape as the test above, different error: `Connection refused`
    means there is nothing to apply TO, so this is a skip with a hint, not
    an abort. The two must not be confused in either direction.
    """
    prod, _origin, _base = _deploy_fixture(tmp_path, with_migration=True)
    psql = ("#!/bin/sh\n"
            "echo psql: error: connection to server at localhost port 5432 failed: Connection refused >&2\n"
            "exit 1\n")
    env, _log = _fake_bin(tmp_path, psql)

    script = prod / "scripts" / "deploy.sh"
    proc = run([script, "--fast"], prod, env=env, check=False)
    out = proc.stdout + proc.stderr
    assert proc.returncode == 0, f"no database is a supported configuration: {out}"
    assert "local-first mode" in out, out
    assert "MIGRATIONS NOT APPLIED" not in out, out
    assert "applied:" not in out, out
    assert "deploy: OK" in out, out


def test_deploy_runs_the_gate_when_head_is_origin_main_but_the_marker_is_stale(tmp_path):
    """Known Issue 7: a push from this box used to skip the whole safety net.

    After `git push` from the gateway host, HEAD == origin/main, `incoming`
    was 0, and deploy.sh printed "Already up to date" and exited BEFORE the
    pm2 restart and the pytest gate — so the documented "branch → push →
    deploy" flow silently skipped its own safety net, and nothing in the
    output said a step had been missed. Being CHECKED OUT is not being
    DEPLOYED: the box-local .hivv-production marker is what distinguishes
    them, and it used to be only `touch`ed.
    """
    prod, _origin, _base = _deploy_fixture(tmp_path)
    env, log = _fake_bin(tmp_path, "#!/bin/sh\nexit 0\n", python_gate=True)
    head = git(prod, "rev-parse", "HEAD").stdout.strip()
    script = prod / "scripts" / "deploy.sh"

    # Run 1 — nothing recorded, so this box still owes restart + health + gate.
    proc = run([script], prod, env=env, check=False)
    out = proc.stdout + proc.stderr
    assert proc.returncode == 0, out
    assert "Already deployed" not in out, (
        "HEAD == origin/main must not short-circuit the safety net")
    assert "0 new commits, but this box last deployed" in out, out
    assert "pm2" in log.read_text(), "the restart must run"
    assert "python3" in log.read_text(), "the pytest gate must run"
    assert "deploy: OK" in out, out
    assert f"sha={head}" in (prod / ".hivv-production").read_text(), (
        "the sha that survived the gate must be recorded")

    # Run 2 — recorded, so it IS a no-op, and it must not gate twice.
    before = log.read_text()
    proc2 = run([script], prod, env=env, check=False)
    out2 = proc2.stdout + proc2.stderr
    assert proc2.returncode == 0, out2
    assert "Already deployed" in out2, out2
    assert log.read_text() == before, (
        "an already-deployed tree must not restart or gate again")


def test_a_fast_deploy_does_not_record_a_gate_that_never_ran(tmp_path):
    """`--fast` skips the gate, so it must not write the marker.

    Otherwise `deploy.sh --fast` followed by a plain `deploy.sh` would say
    "Already deployed" and skip the gate for code that was never gated —
    a green receipt for a check that did not happen. The receipt has to
    describe what happened, not what was intended: a fast deploy leaves the
    previous gated sha in place, so the next full run still owes the check.
    """
    prod, _origin, _base = _deploy_fixture(tmp_path)
    env, log = _fake_bin(tmp_path, "#!/bin/sh\nexit 0\n", python_gate=True)
    head = git(prod, "rev-parse", "HEAD").stdout.strip()
    script = prod / "scripts" / "deploy.sh"

    # The fast deploy — restart + health, no gate, no receipt.
    proc = run([script, "--fast"], prod, env=env, check=False)
    out = proc.stdout + proc.stderr
    assert proc.returncode == 0, out
    assert "test gate SKIPPED (--fast)" in out, out
    assert "python3" not in log.read_text(), "the gate must not run under --fast"
    recorded = (prod / ".hivv-production").read_text()
    assert f"sha={head}" not in recorded, (
        "--fast must not claim a gate ran: " + recorded)

    # The next FULL deploy still owes the gate — and it runs it.
    proc2 = run([script], prod, env=env, check=False)
    out2 = proc2.stdout + proc2.stderr
    assert proc2.returncode == 0, out2
    assert "test gate:" in out2, "a fast deploy must not satisfy the next full one"
    assert "python3" in log.read_text(), "the gate must actually run now"
    assert f"sha={head}" in (prod / ".hivv-production").read_text()


def test_deploy_restarts_the_dial_service_best_effort(tmp_path):
    """The shim loads hivv-cli.py from disk at spawn, so a shim-side fix
    sat UNLOADED after every deploy (a Nov-24 PID still serving after the
    84a49ad deploy). deploy.sh bounces the user-scope dial service after
    the gateway restart + health check — NON-FATALLY: a box without user
    systemd (CI) or without the unit must still finish the deploy green.
    """
    prod, _origin, _base = _deploy_fixture(tmp_path)
    env, log = _fake_bin(tmp_path, "#!/bin/sh\nexit 0\n", python_gate=True)
    bin_ = Path(env["PATH"].split(os.pathsep)[0])
    script = prod / "scripts" / "deploy.sh"

    # Run 1 — no user systemd / no unit: skipped, deploy still green.
    # (--fast reaches the dial step — it sits right after health — and
    # leaves NO marker, so run 2 below still runs the full path.)
    proc = run([script, "--fast"], prod, env=env, check=False)
    out = proc.stdout + proc.stderr
    assert proc.returncode == 0, out
    assert "dial service: not present \u2014 skipped" in out, out
    assert "deploy: OK" in out, out

    # Run 2 — the unit exists: the restart must actually be attempted.
    (bin_ / "systemctl").write_text(
        f'#!/bin/sh\necho "systemctl $*" >> "{log}"\nexit 0\n')
    (bin_ / "systemctl").chmod(0o755)
    proc2 = run([script], prod, env=env, check=False)
    out2 = proc2.stdout + proc2.stderr
    assert proc2.returncode == 0, out2
    assert "dial service: restarted" in out2, out2
    calls = log.read_text()
    assert "systemctl --user restart hivv-dial" in calls, calls


def test_deploy_restarts_the_dial_service_on_rollback_too(tmp_path):
    """rollback() must bounce hivv-dial TOO — symmetry with the forward path.

    A failed gate reverts the GATEWAY to the old code, but the shim loads
    public_html/hivv-cli.py from disk at spawn: without the same restart
    the rollback would leave the shim serving NEW code while the gateway
    served OLD — a half-rolled-back box, which is worse than either state.

    The migration-failure path triggers rollback BEFORE the forward dial
    block ever runs, so the "dial service: restarted" line seen here can
    only have come from rollback() itself.
    """
    prod, _origin, _base = _deploy_fixture(tmp_path, with_migration=True)
    env, log = _fake_bin(tmp_path, "#!/bin/sh\nexit 1\n")
    # A password is REQUIRED to reach the migration itself — same law as
    # the lock-release rollback test above.
    env["HIVV_DB_PASSWORD"] = "dummy"
    # systemctl SUCCEEDS here (the forward test's run 2 shape): the unit
    # exists, so rollback must actually ATTEMPT the restart — the default
    # fake reports "no unit" and would only prove the skipped branch.
    bin_ = Path(env["PATH"].split(os.pathsep)[0])
    (bin_ / "systemctl").write_text(
        f'#!/bin/sh\necho "systemctl $*" >> "{log}"\nexit 0\n')
    (bin_ / "systemctl").chmod(0o755)
    script = prod / "scripts" / "deploy.sh"

    proc = run([script], prod, env=env, check=False)
    out = proc.stdout + proc.stderr
    assert proc.returncode != 0, out
    assert "MIGRATION FAILED" in out, out
    assert "rolling back to" in out, out
    # The forward dial block never ran (rollback exits first), so this line
    # is rollback's — that is the whole assertion.
    assert out.count("dial service: restarted") == 1, (
        "the dial restart must come from rollback(), once: " + out)
    assert "dial service: restarted" in out, (
        "rollback must bounce hivv-dial too — otherwise the shim keeps "
        "serving the NEW code while the gateway reverts: " + out)
    calls = log.read_text()
    assert "systemctl --user restart hivv-dial" in calls, calls


def _dead_pid() -> str:
    """A PID that is genuinely gone: spawn a child, reap it, prove it.

    Reuse is theoretically possible, so we VERIFY with os.kill rather than
    assuming — a test that guessed wrong would silently exercise the live
    path instead of the stale one, and pass for the wrong reason.
    """
    for _ in range(10):
        p = subprocess.Popen(["git", "--version"],
                             stdout=subprocess.DEVNULL,
                             stderr=subprocess.DEVNULL)
        p.wait()
        try:
            os.kill(p.pid, 0)
        except OSError:
            return str(p.pid)
    raise AssertionError("could not produce a dead PID on this box")


def test_deploy_takes_and_releases_the_lock(tmp_path):
    """A clean deploy must leave NO lock behind.

    The lock is the fix for 2026-12-02: two deploys ran in this tree at once,
    A merged 8def0c9 and wrote a green .hivv-production, then B — holding an
    old_sha of 18a0ed5 captured BEFORE A's merge — failed its own gate and
    rolled back with git reset --hard 18a0ed5. 18a0ed5 is an ANCESTOR of
    8def0c9, so HEAD went backwards while the receipt still claimed a gate
    had passed on it.
    """
    prod, _origin, _base = _deploy_fixture(tmp_path)
    env, log = _fake_bin(tmp_path, "#!/bin/sh\nexit 0\n", python_gate=True)
    script = prod / "scripts" / "deploy.sh"

    proc = run([script], prod, env=env, check=False)
    out = proc.stdout + proc.stderr
    assert proc.returncode == 0, out
    assert "deploy: OK" in out, out
    assert not (prod / ".deploy.lock").exists(), (
        "the EXIT trap must release the lock, or the next deploy is blocked")


def test_deploy_refuses_while_another_deploy_holds_the_lock(tmp_path):
    """The rail itself: a second deploy must stop BEFORE any mutation."""
    prod, _origin, _base = _deploy_fixture(tmp_path)
    lock = prod / ".deploy.lock"
    lock.mkdir()
    holder = subprocess.Popen(["sleep", "60"])
    (lock / "pid").write_text(str(holder.pid), encoding="utf-8")
    env, log = _fake_bin(tmp_path, "#!/bin/sh\nexit 0\n", python_gate=True)
    script = prod / "scripts" / "deploy.sh"

    try:
        proc = run([script], prod, env=env, check=False)
    finally:
        holder.kill()
        holder.wait()

    out = proc.stdout + proc.stderr
    assert proc.returncode != 0, f"a concurrent deploy must be refused: {out}"
    assert "another deploy is already running" in out, out
    assert str(holder.pid) in out, "the message must name the holder's PID"
    # stopped BEFORE the first mutation — no fetch, no merge, no restart
    assert "fetching" not in proc.stdout, out
    assert not log.exists() or "pm2" not in log.read_text(), out
    # and it must not have deleted a lock it does not own
    assert lock.exists(), "refusing must leave the holder's lock intact"
    assert (lock / "pid").read_text(encoding="utf-8").strip() == str(holder.pid)


def test_deploy_takes_over_a_stale_lock(tmp_path):
    """A deploy that died holding the lock must not wedge the box forever.

    SIGKILL cannot be trapped, so a crashed deploy DOES leave the lock
    behind. The PID check is what distinguishes still-running from corpse,
    and taking over is the only self-healing option.
    """
    prod, _origin, _base = _deploy_fixture(tmp_path)
    lock = prod / ".deploy.lock"
    lock.mkdir()
    (lock / "pid").write_text(_dead_pid(), encoding="utf-8")
    env, log = _fake_bin(tmp_path, "#!/bin/sh\nexit 0\n", python_gate=True)
    script = prod / "scripts" / "deploy.sh"

    proc = run([script], prod, env=env, check=False)
    out = proc.stdout + proc.stderr
    assert proc.returncode == 0, out
    assert "stale .deploy.lock" in out, "the takeover must be visible"
    assert "deploy: OK" in out, out
    assert not lock.exists(), "the taken-over lock must still be released"


def test_deploy_takes_over_a_lock_with_no_pid(tmp_path):
    """A lock dir with no pid file is the crash window between mkdir and
    writing the PID. It is waited out (one re-read) before being declared
    stale — declaring it stale instantly would let TWO deploys through,
    which is the exact bug the lock exists to prevent."""
    prod, _origin, _base = _deploy_fixture(tmp_path)
    (prod / ".deploy.lock").mkdir()
    env, log = _fake_bin(tmp_path, "#!/bin/sh\nexit 0\n", python_gate=True)
    script = prod / "scripts" / "deploy.sh"

    proc = run([script], prod, env=env, check=False)
    out = proc.stdout + proc.stderr
    assert proc.returncode == 0, out
    assert "stale .deploy.lock" in out, out
    assert "deploy: OK" in out, out


def test_deploy_releases_the_lock_when_it_rolls_back(tmp_path):
    """rollback() ends in exit 1 — the EXIT trap must still fire.

    Otherwise every FAILED deploy would strand a lock, and the next deploy
    would refuse against a corpse, turning one failure into an outage.
    """
    prod, _origin, _base = _deploy_fixture(tmp_path, with_migration=True)
    env, log = _fake_bin(tmp_path, "#!/bin/sh\nexit 1\n")
    # A password is REQUIRED to reach the migration itself: without one the
    # deploy stops at "cannot connect" and rolls back by a different branch.
    # Both release the lock, but only this one exercises Known Issue 6's
    # path — the migration actually ran and failed.
    env["HIVV_DB_PASSWORD"] = "dummy"
    script = prod / "scripts" / "deploy.sh"

    proc = run([script], prod, env=env, check=False)
    out = proc.stdout + proc.stderr
    assert proc.returncode != 0, out
    assert "MIGRATION FAILED" in out, out
    assert "rolling back to" in out, out
    assert not (prod / ".deploy.lock").exists(), (
        "a rolled-back deploy must release its lock: " + out)


def test_deploy_lock_is_gitignored():
    """Rail 3 runs BEFORE rail 4, so an unignored lock would trip
    "uncommitted files" and hide the "another deploy is running" message —
    the least useful diagnosis possible for the thing you need to read."""
    text = (REPO / ".gitignore").read_text(encoding="utf-8")
    assert ".deploy.lock" in text, (
        ".gitignore must cover .deploy.lock or rail 3 masks rail 4")

# ── a deploy must benefit from its own fix (the post-merge re-exec) ────────

def _push_modified_script(base: Path, sentinel: str) -> None:
    """Move origin ahead with a deploy.sh that prints SENTINEL at the top.

    The change has to be ABOVE the merge point: bash has already read the
    pre-merge file by then, so a sentinel at the top can only appear if the
    resumed run really is executing the MERGED script.
    """
    text = DEPLOY.read_text(encoding="utf-8")
    assert "set -euo pipefail" in text, "anchor for the sentinel moved"
    text = text.replace("set -euo pipefail",
                        'set -euo pipefail\necho "%s"' % sentinel, 1)
    commit_file(base, "scripts/deploy.sh", text, "modify the deploy script")
    git(base, "push", "origin", "main")


def test_deploy_reexecs_when_the_merge_replaces_the_script(tmp_path):
    """A deploy must be able to benefit from its own fix.

    bash reads a script incrementally, so the merge that rewrites
    scripts/deploy.sh mid-run leaves the REST of that run on the OLD code.
    Practical cost, measured: adding rail 4 took TWO deploys to take
    effect, and a broken deploy script could not be hot-fixed at all.
    """
    prod, _origin, base = _deploy_fixture(tmp_path)
    _push_modified_script(base, "__REEXEC_SENTINEL__")

    env, log = _fake_bin(tmp_path, "#!/bin/sh\nexit 0\n", python_gate=True)
    script = prod / "scripts" / "deploy.sh"

    proc = run([script], prod, env=env, check=False)
    out = proc.stdout + proc.stderr

    assert proc.returncode == 0, out
    assert "__REEXEC_SENTINEL__" in out, (
        "the merged script must actually execute: " + out)
    assert out.count("__REEXEC_SENTINEL__") == 1, (
        "exactly ONE re-exec — a loop would print it repeatedly")
    assert "another deploy is already running" not in out, (
        "a resumed run INHERITS the lock; acquiring again would refuse "
        "against its own still-live PID")
    assert "deploy: OK" in out, out


def test_rollback_after_a_reexec_still_reverts_the_merge(tmp_path):
    """old_sha must ride across the re-exec.

    The resumed run re-enters before the old_sha capture, so if it
    re-captured there it would get the POST-merge sha — and rollback would
    "revert" to exactly where it already is, changing nothing and leaving a
    failed gate's code running under a green-looking rollback message.
    """
    prod, _origin, base = _deploy_fixture(tmp_path)
    before = git(prod, "rev-parse", "HEAD").stdout.strip()
    _push_modified_script(base, "__REEXEC_SENTINEL__")

    env, log = _fake_bin(tmp_path, "#!/bin/sh\nexit 0\n", python_gate=True)
    # the gate FAILS, so rollback() runs — and must undo the merge
    gate = tmp_path / "bin" / "python3"
    gate.write_text('#!/bin/sh\necho "python3 $*" >> "%s"\nexit 1\n' % log,
                    encoding="utf-8")
    gate.chmod(0o755)
    script = prod / "scripts" / "deploy.sh"

    proc = run([script], prod, env=env, check=False)
    out = proc.stdout + proc.stderr

    assert proc.returncode != 0, out
    assert "__REEXEC_SENTINEL__" in out, "the re-exec must have happened"
    assert f"rolling back to {before}" in out, (
        "rollback must name the PRE-merge sha: " + out)
    after = git(prod, "rev-parse", "HEAD").stdout.strip()
    assert after == before, (
        f"rollback must undo the merge: {before} -> {after}")


def test_a_normal_deploy_does_not_reexec(tmp_path):
    """The common case: the merge did not touch deploy.sh.

    The re-exec has to be driven by an actual CHANGE, not a habit — every
    ordinary deploy would otherwise pay a pointless restart of its own
    argument parsing, rails and fetch.
    """
    prod, _origin, _base = _deploy_fixture(tmp_path)
    env, log = _fake_bin(tmp_path, "#!/bin/sh\nexit 0\n", python_gate=True)
    script = prod / "scripts" / "deploy.sh"

    proc = run([script], prod, env=env, check=False)
    out = proc.stdout + proc.stderr

    assert proc.returncode == 0, out
    assert "re-executing the new version" not in out, out
    assert "deploy: OK" in out, out

def test_deploy_help_lists_flags():
    # --help exits during argument parsing, before any git/network work
    proc = run([DEPLOY, "--help"], REPO)
    assert "--dry-run" in proc.stdout and "--fast" in proc.stdout


# ── sync-mirrors end-to-end (LOCAL bare repos stand in for GitHub) ──────────

@pytest.fixture()
def mirror_sandbox(tmp_path):
    """origin + hivv.org as local bare repos; a work clone on main.

    The origin path deliberately contains 'htmlfarmer/hivv.git' so the
    script's origin rail passes — while everything stays on the local
    filesystem. hivv.org starts with GitHub's real placeholder
    ('Initial commit'), so the first sync exercises the same
    force-with-lease path it takes in production.
    """
    origin_dir = tmp_path / "htmlfarmer"
    origin_dir.mkdir()

    # canonical repo with a website + gateway + license
    seed = init_repo(tmp_path / "seed")
    run(["git", "init", "--bare", "-b", "main", str(origin_dir / "hivv.git")], tmp_path)
    git(seed, "remote", "add", "origin", str(origin_dir / "hivv.git"))
    commit_file(seed, "public_html/index.html", "<html><body>site</body></html>", "site")
    commit_file(seed, "public_html/css/site.css", "body{color:#000}", "css")
    commit_file(seed, "api/server.js", "console.log('gateway')", "api")
    commit_file(seed, "LICENSE", "GPL-3.0", "license")
    commit_file(seed, "README.md", "# hivvz", "readme")
    git(seed, "push", "origin", "main")

    # work clone = what sync-mirrors runs in
    work = clone_repo(origin_dir / "hivv.git", tmp_path / "work")

    # website-projection target WITH GitHub's placeholder commit
    run(["git", "init", "--bare", "-b", "main", str(tmp_path / "hivv.org.git")], tmp_path)
    site_seed = init_repo(tmp_path / "site-seed")
    git(site_seed, "remote", "add", "origin", str(tmp_path / "hivv.org.git"))
    commit_file(site_seed, "LICENSE", "GPL-3.0", "Initial commit")
    commit_file(site_seed, "README.md", "hivv.org main website", "Initial commit")
    git(site_seed, "push", "origin", "main")
    git(work, "remote", "add", "hivv-org", str(tmp_path / "hivv.org.git"))

    script = install_script(work, SYNC)
    return {"work": work, "script": script, "seed": seed, "origin": origin_dir,
            "hivv_org": tmp_path / "hivv.org.git"}


def test_sync_refuses_foreign_origin(tmp_path):
    repo = init_repo(tmp_path / "work")
    commit_file(repo, "x.txt", "hi")
    git(repo, "remote", "add", "origin", "https://github.com/evil/evil.git")
    script = install_script(repo, SYNC)
    proc = run([script], repo, check=False)
    assert proc.returncode != 0
    assert "REFUSED" in proc.stderr and "htmlfarmer/hivv.git" in proc.stderr


def test_sync_generates_website_projection(mirror_sandbox):
    work = mirror_sandbox["work"]
    proc = run([mirror_sandbox["script"]], work)
    assert "sync-mirrors: done." in proc.stdout

    # website projection: public_html at the ROOT + generated README + LICENSE,
    # and NO api/ (that is not the website)
    site_files = git(mirror_sandbox["hivv_org"], "ls-tree", "-r", "--name-only", "main").stdout
    assert "index.html" in site_files, "public_html must be at the repo root"
    assert "css/site.css" in site_files
    assert "README.md" in site_files and "LICENSE" in site_files
    assert "api/server.js" not in site_files, "projection must not carry the gateway"
    assert "public_html/" not in site_files, "prefix must be stripped"
    readme = git(mirror_sandbox["hivv_org"], "show", "main:README.md").stdout
    assert "GENERATED MIRROR" in readme and "htmlfarmer/hivv" in readme
    # GitHub's placeholder is gone from main (documented in MOVES.md)
    subjects = git(mirror_sandbox["hivv_org"], "log", "--format=%s", "main").stdout
    assert "Initial commit" not in subjects.splitlines()[:1]


def test_sync_is_idempotent(mirror_sandbox):
    work = mirror_sandbox["work"]
    run([mirror_sandbox["script"]], work)
    site1 = git(mirror_sandbox["hivv_org"], "rev-parse", "main").stdout.strip()

    proc = run([mirror_sandbox["script"]], work)
    assert "already in sync" in proc.stdout, "second run must be a no-op"
    site2 = git(mirror_sandbox["hivv_org"], "rev-parse", "main").stdout.strip()
    assert site1 == site2, "projection must not churn empty commits"


def test_sync_reflects_new_website_commits(mirror_sandbox):
    work = mirror_sandbox["work"]
    origin = mirror_sandbox["seed"]
    run([mirror_sandbox["script"]], work)

    commit_file(origin, "public_html/index.html", "<html>v2</html>", "site v2")
    git(origin, "push", "origin", "main")
    git(work, "fetch", "origin")

    run([mirror_sandbox["script"]], work)
    content = git(mirror_sandbox["hivv_org"], "show", "main:index.html").stdout
    assert "v2" in content, "projection must pick up new commits"
