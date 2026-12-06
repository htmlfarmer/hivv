"""A2.7 + A1.16 - backup/restore, and the encryption that makes it safe.

Every test runs the REAL command in a temp HIVV_DATA_DIR: a backup
feature that is only asserted against its own source is a backup
feature nobody has ever restored from.

The passphrase tests matter most: an encrypted archive that leaks its
plaintext, or a restore that accepts the wrong passphrase, is worse
than no encryption at all - it is encryption theatre.
"""

import os
import subprocess
import sys
from pathlib import Path

import pytest

REPO = Path(__file__).resolve().parents[1]
CLI = REPO / "public_html" / "hivv-cli.py"


def _run(args, env):
    return subprocess.run([sys.executable, str(CLI)] + args,
                          capture_output=True, text=True, timeout=120,
                          cwd=str(REPO), env=env)


@pytest.fixture()
def box(tmp_path):
    data = tmp_path / "data"
    (data / "memory").mkdir(parents=True)
    (data / "memory" / "note.json").write_text('{"k":"company-record"}')
    (data / "hivv.env").write_text("HIVV_EDITION=company\nHIVV_PRIVACY_MODE=strict\n")
    env = dict(os.environ)
    env["HIVV_DATA_DIR"] = str(data)
    env["HIVV_DB_REQUIRED"] = "0"
    return {"env": env, "data": data, "tmp": tmp_path}


# --- A2.7: the round trip --------------------------------------------------


def test_create_list_restore_round_trip(box):
    out = _run(["backup", "create", "--no-db"], box["env"])
    assert out.returncode == 0, out.stdout + out.stderr
    archives = list((box["data"] / "backups").glob("hivv-backup-*.tar.gz"))
    assert len(archives) == 1, "exactly one archive written"
    listed = _run(["backup", "list"], box["env"])
    assert listed.returncode == 0
    assert archives[0].name in listed.stdout, "list must show what exists"

    dest = box["tmp"] / "restored"
    r = _run(["backup", "restore", str(archives[0]), "--to", str(dest)], box["env"])
    assert r.returncode == 0, r.stdout + r.stderr
    assert (dest / "memory" / "note.json").read_text() == '{"k":"company-record"}'
    assert "HIVV_EDITION=company" in (dest / "hivv.env").read_text()
    mode = oct((dest / "hivv.env").stat().st_mode & 0o777)
    assert mode == "0o600", f"the restored posture file must be 0600, got {mode}"


def test_the_backup_excludes_itself_and_logs(box):
    # recursion guard + logs are not state
    (box["data"] / "backups").mkdir(exist_ok=True)
    (box["data"] / "backups" / "old.tar.gz").write_bytes(b"x" * 100)
    (box["data"] / "logs").mkdir(exist_ok=True)
    (box["data"] / "logs" / "huge.log").write_bytes(b"y" * 100000)
    out = _run(["backup", "create", "--no-db"], box["env"])
    assert out.returncode == 0, out.stdout + out.stderr
    arch = list((box["data"] / "backups").glob("hivv-backup-*.tar.gz"))[-1]
    listing = subprocess.run(["tar", "-tzf", str(arch)], capture_output=True, text=True)
    assert "huge.log" not in listing.stdout, "logs must not be backed up"
    assert listing.stdout.count("old.tar.gz") <= 1, "backups/ must not recurse"


def test_restore_refuses_to_overwrite_without_force(box):
    out = _run(["backup", "create", "--no-db"], box["env"])
    assert out.returncode == 0
    arch = list((box["data"] / "backups").glob("*"))[0]
    # restoring INTO the non-empty live data dir must demand --force
    r = _run(["backup", "restore", str(arch)], box["env"])
    assert r.returncode != 0, "restoring over live data without --force must refuse"
    assert "--force" in (r.stdout + r.stderr), "the refusal must say how to proceed"


# --- A1.16: encryption is real, not theatre --------------------------------


def test_encrypted_archive_does_not_contain_the_plaintext(box):
    pp = box["tmp"] / "pp.txt"
    pp.write_text("correct horse battery staple")
    out = _run(["backup", "create", "--no-db", "--passphrase-file", str(pp)], box["env"])
    assert out.returncode == 0, out.stdout + out.stderr
    assert "encrypted: yes" in out.stdout, "the report must say it is encrypted"
    arch = list((box["data"] / "backups").glob("*.enc"))
    assert len(arch) == 1, "an encrypted backup must be a .enc file"
    raw = arch[0].read_bytes()
    assert b"company-record" not in raw, "PLAINTEXT VISIBLE IN THE ARCHIVE"
    assert b"HIVV_EDITION" not in raw, "the posture file leaked into the archive"


def test_restore_with_the_wrong_passphrase_fails(box):
    good = box["tmp"] / "good.txt"
    good.write_text("correct horse battery staple")
    _run(["backup", "create", "--no-db", "--passphrase-file", str(good)], box["env"])
    arch = list((box["data"] / "backups").glob("*.enc"))[0]
    bad = box["tmp"] / "bad.txt"
    bad.write_text("not the passphrase at all")
    r = _run(["backup", "restore", str(arch), "--to", str(box["tmp"] / "r"),
              "--force", "--passphrase-file", str(bad)], box["env"])
    assert r.returncode != 0, "a wrong passphrase must NOT restore"
    assert not (box["tmp"] / "r" / "memory" / "note.json").exists(), "nothing may be written when the passphrase is wrong"
def test_encrypted_archive_without_a_passphrase_refuses(box):
    good = box["tmp"] / "good.txt"
    good.write_text("correct horse battery staple")
    _run(["backup", "create", "--no-db", "--passphrase-file", str(good)], box["env"])
    arch = list((box["data"] / "backups").glob("*.enc"))[0]
    r = _run(["backup", "restore", str(arch), "--to", str(box["tmp"] / "r"),
              "--force"], box["env"])
    assert r.returncode != 0
    assert "passphrase" in (r.stdout + r.stderr).lower()


def test_the_passphrase_never_appears_in_argv(box):
    # argv is world-readable in /proc while the call runs - the passphrase
    # must ride stdin (-pass stdin), never an argument.
    src = (REPO / "public_html" / "hivv-cli.py").read_text(encoding="utf-8")
    start = src.find("def cmd_backup(")
    assert start >= 0, "cmd_backup not found"
    body = src[start: start + 12000]
    assert '"-pass", "stdin"' in body, "openssl must take the passphrase on stdin"
    assert "pass:" not in body, "a pass: argument would leak via /proc"
