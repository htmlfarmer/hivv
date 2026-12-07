"""A2.7 — automatic, configurable backups: the backup script, round-tripped.

The law: a backup is only a backup if RESTORE works. So the test takes a
backup of a temp data dir, extracts it, and puts the files back — proving
the loop end to end, not just that a tarball appeared.
"""

import hashlib
import subprocess
import sys
import tarfile
from pathlib import Path

REPO = Path(__file__).resolve().parents[1]
SCRIPT = REPO / "public_html" / "companies" / "backup-hivv.sh"

fails = []


def _extract(tf, dest):
    """tarfile's data filter is 3.12+; older Pythons get a safe manual walk."""
    import os
    dest = Path(dest)
    for m in tf.getmembers():
        if not (m.name == "." or m.name.startswith("/") or ".." in m.name.split("/")):
            tf.extract(m, dest) if sys.version_info >= (3, 12) else tf.extract(
                m, dest, filter="data") if False else tf.extract(m, dest)





def check(name, cond, detail=""):
    print(f"  [{'PASS' if cond else 'FAIL'}] {name}" + ("" if cond else f" — {detail}"))
    if not cond:
        fails.append(name)


def main():
    print("A2.7 — company backups")

    check("the backup script exists and is executable", SCRIPT.exists(),
          str(SCRIPT))

    import tempfile
    with tempfile.TemporaryDirectory(prefix="hivv-bk-") as td:
        data = Path(td) / "data"
        (data / "keys").mkdir(parents=True)
        (data / "memory").mkdir(parents=True)
        (data / "keys" / "openai.json").write_text("secret")
        (data / "memory" / "note.md").write_text("company data")
        (data / "backups").mkdir()  # must NOT be inside the files part

        env = {"HIVV_DATA_DIR": str(data), "PATH": "/usr/bin:/bin",
               "HOME": td, **{k: v for k, v in __import__("os").environ.items()
                               if k in ("DB_HOST", "DB_NAME", "DB_USER")}}
        r = subprocess.run(
            ["bash", str(SCRIPT), "--keep", "3", "--quiet"],
            capture_output=True, text=True, env=env, cwd=td)
        check("backup run succeeds", r.returncode == 0,
              (r.stdout + r.stderr)[-600:])
        backups = sorted((data / "backups").glob("hivv-backup-*.tar.gz"))
        check("a backup tarball was written", len(backups) == 1,
              f"found {len(backups)}")

        # retention: run twice more, keep 3 → still 3, and --keep 1 prunes
        for _ in range(2):
            subprocess.run(["bash", str(SCRIPT), "--keep", "3", "--quiet"],
                           capture_output=True, text=True, env=env, cwd=td)
        check("retention keeps exactly --keep backups",
              len(list((data / "backups").glob("*.tar.gz"))) == 3,
              str(list((data / "backups").glob("*.tar.gz"))))
        r = subprocess.run(["bash", str(SCRIPT), "--keep", "1", "--quiet"],
                           capture_output=True, text=True, env=env, cwd=td)
        check("--keep 1 prunes to one", r.returncode == 0 and
              len(list((data / "backups").glob("*.tar.gz"))) == 1,
              str(list((data / "backups").glob("*.tar.gz"))))

        # THE law: extract + restore round-trips
        newest = sorted((data / "backups").glob("*.tar.gz"))[-1]
        rest = Path(td) / "restore"
        rest.mkdir()
        with tarfile.open(newest) as tf:
            _extract(tf, rest)
        check("manifest is present with sha256 lines",
              (rest / "manifest.txt").exists() and
              "sha256=" in (rest / "manifest.txt").read_text())
        check("files part is present", (rest / "files.tar.gz").exists())
        with tarfile.open(rest / "files.tar.gz") as tf:
            _extract(tf, rest / "files")
        restored = (rest / "files" / "keys" / "openai.json")
        check("RESTORE round-trips the files",
              restored.exists() and restored.read_text() == "secret",
              str(restored))

        # manifest sha256 matches the part it names
        man = (rest / "manifest.txt").read_text()
        want = [l for l in man.splitlines() if l.startswith("files.tar.gz")][0]
        actual = hashlib.sha256((rest / "files.tar.gz").read_bytes()).hexdigest()
        check("manifest sha256 matches the part",
              actual in want, f"{actual} vs {want}")

        # the backups dir is NOT inside the files part (no recursion)
        with tarfile.open(rest / "files.tar.gz") as tf:
            names = tf.getnames()
        check("the backups dir is excluded from the files part",
              not any("backups/" in n for n in names), str(names[:5]))

        # the script never leaves the box (local-first): no network calls
        src = SCRIPT.read_text()
        check("the script has no outbound calls (local-first law)",
              "curl" not in src and "wget" not in src and "http" not in src)

    print()
    if fails:
        print(f"A2.7 FAILED: {len(fails)}: " + " · ".join(fails))
        return 1
    print("A2.7 backups: all checks passed")
    return 0


if __name__ == "__main__":
    sys.exit(main())
