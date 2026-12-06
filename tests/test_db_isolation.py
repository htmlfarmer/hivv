"""A6.5 - database isolation: the part that is testable TODAY.

A6.5 asks for a lot (company data in the company DB, no public
credentials, API exposure, employee isolation, memory ACLs, backup
restore). Half of it depends on A2.9 (user management) and A3.10
(memory permissions), which are EPICS not yet built - those parts stay
open rather than being faked.

What IS testable now, and is tested here:
  1. the pg_dump path of hivv backup - it had NEVER run (earlier tests
     all used --no-db), so the database half of a backup was unproven;
  2. the CLEAR-TEXT FOOTGUN: an unencrypted archive contains hivv.env,
     which carries HIVV_DB_PASSWORD and HIVV_ADMIN_TOKEN - the command
     must say so where the operator is looking;
  3. the encrypted path must NOT raise that warning (it is protected).

Skips honestly when PostgreSQL is absent - local-first law: a test that
fails on a legal configuration is worse than one that does not run.
"""

import os
import subprocess
import sys
import tarfile
from pathlib import Path

import pytest

REPO = Path(__file__).resolve().parents[1]
CLI = REPO / "public_html" / "hivv-cli.py"


def _db_available():
    try:
        p = subprocess.run(["pg_isready"], capture_output=True, timeout=5)
        return p.returncode == 0
    except Exception:
        return False


DB = pytest.mark.skipif(not _db_available(),
                        reason="no PostgreSQL - local-first: skip, never fail")


def _env(tmp_path, **over):
    e = dict(os.environ)
    e["HIVV_DATA_DIR"] = str(tmp_path / "data")
    e["HIVV_DB_REQUIRED"] = "1"
    e["DB_HOST"] = "localhost"
    e["DB_NAME"] = "hivv"
    e.update(over)
    return e


def _run(args, env):
    return subprocess.run([sys.executable, str(CLI)] + args,
                          capture_output=True, text=True, timeout=300,
                          cwd=str(REPO), env=env)


# --- 1: the pg_dump path actually runs -------------------------------------


@DB
def test_backup_includes_a_real_database_dump(tmp_path):
    (tmp_path / "data").mkdir()
    out = _run(["backup"], _env(tmp_path))
    assert out.returncode == 0, out.stdout + out.stderr
    archs = list((tmp_path / "data" / "backups").glob("hivv-backup-*"))
    assert len(archs) == 1, "one archive written"
    assert "database:  included" in out.stdout, (
        "the report must say the database was included: " + out.stdout[-400:])
    with tarfile.open(archs[0]) as tf:
        names = tf.getnames()
    assert any(n.endswith("db.sql") for n in names), (
        "the archive must carry db.sql, got: " + repr(names))
    with tarfile.open(archs[0]) as tf:
        member = [n for n in names if n.endswith("db.sql")][0]
        sql = tf.extractfile(member).read().decode()
    assert "PostgreSQL database dump" in sql, "not a pg_dump output"
    assert "CREATE TABLE" in sql, "the dump has no schema - restore would be empty"


# --- 2: the clear-text footgun --------------------------------------------


def test_an_unencrypted_backup_warns_that_it_holds_the_secrets(tmp_path):
    (tmp_path / "data").mkdir()
    (tmp_path / "data" / "hivv.env").write_text("HIVV_EDITION=company\n")
    out = _run(["backup", "--no-db"], _env(tmp_path))
    assert out.returncode == 0, out.stdout + out.stderr
    assert "WARNING" in out.stdout, "an unencrypted backup of hivv.env must warn"
    assert "HIVV_DB_PASSWORD" in out.stdout, "the warning must name WHAT is exposed, not just that something is"
    assert "--passphrase-file" in out.stdout, "the warning must say how to fix it"


def test_the_encrypted_path_does_not_raise_the_clear_text_warning(tmp_path):
    (tmp_path / "data").mkdir()
    (tmp_path / "data" / "hivv.env").write_text("HIVV_EDITION=company\n")
    pp = tmp_path / "pp.txt"
    pp.write_text("correct horse battery staple")
    out = _run(["backup", "--no-db", "--passphrase-file", str(pp)], _env(tmp_path))
    assert out.returncode == 0, out.stdout + out.stderr
    assert "encrypted: yes" in out.stdout
    assert "WARNING" not in out.stdout, "a protected archive must not cry wolf - that trains people to ignore it"