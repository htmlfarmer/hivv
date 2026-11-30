#!/usr/bin/env python3
"""The preview must not touch production.

The preview exists because the only place to SEE a change was production:
/var/www/vhosts/hivv.org is simultaneously the deploy target and a working
tree, and deploy.sh refuses a dirty or non-main one. So the only ways to see
a change were to edit production directly (forbidden) or to deploy it (which
is the thing you wanted to preview first).

A preview that needed a database would either use production is — and a
preview that can write to production data is not a preview — or need its own.
So it runs LOCAL-FIRST, with no database at all.

Run:
    python3 tests/test_fleet_preview.py
"""

from __future__ import annotations

import importlib.util
import json
import os
import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
CLI = ROOT / "public_html" / "hivv-cli.py"

PASS = FAIL = 0


def check(name, cond, detail=""):
    global PASS, FAIL
    if cond:
        PASS += 1
        print("  \033[32mPASS\033[0m  " + name)
    else:
        FAIL += 1
        print("  \033[31mFAIL\033[0m  " + name + "  " + detail)
    return bool(cond)


def load_cli():
    spec = importlib.util.spec_from_file_location("hivv_preview_test", CLI)
    mod = importlib.util.module_from_spec(spec)
    assert spec.loader is not None
    spec.loader.exec_module(mod)
    return mod


def main():
    mod = load_cli()

    with tempfile.TemporaryDirectory(prefix="hivv-preview-") as td:
        os.environ["HIVV_CONFIG_DIR"] = td
        mod.CONFIG_DIR = Path(td)
        root = Path(td) / "preview"
        mod._preview_root = lambda: root

        check("no state file means no preview",
              mod._preview_running() is None)

        root.mkdir(parents=True, exist_ok=True)
        (root / "state.json").write_text(json.dumps({
            "branch": "main", "port": 0, "pid": 0,
            "tree": "/tmp/x", "data_dir": "/tmp/y",
            "started": "2026-01-01T00:00:00Z",
        }))
        check("a state file with a dead port is not running",
              mod._preview_running() is None)

        d = mod._preview_data("my-branch")
        check("the preview data dir is under preview-data",
              "preview-data" in str(d), str(d))
        prod = str(Path.home() / ".local" / "share" / "hivv")
        check("the preview data dir is not production is",
              str(d) != prod, str(d))
        check("the preview data dir is per-branch",
              "my-branch" in str(d), str(d))
        check("two branches get two data dirs",
              mod._preview_data("a") != mod._preview_data("b"), "")

        check("an odd branch name is made safe",
              "/" not in mod._safe_name("feat/weird/../name"),
              mod._safe_name("feat/weird/../name"))
        check("a long branch name is truncated",
              len(mod._safe_name("x" * 300)) <= 60, "")

    src = CLI.read_text(encoding="utf-8", errors="replace")
    check("the preview sets HIVV_DB_REQUIRED=0",
          'env["HIVV_DB_REQUIRED"] = "0"' in src)
    check("the preview sets its own data dir",
          'env["HIVV_DATA_DIR"] = str(data_dir)' in src)
    check("the preview sets its own port",
          'env["HIVV_PORT"] = str(port)' in src)
    check("the preview checks the branch out as a worktree",
          '"worktree", "add", "--detach"' in src)
    check("the preview removes its worktree on stop",
          '"worktree", "remove"' in src and '"worktree", "prune"' in src)

    # The sharpest version of what this file exists to prevent. A symlink
    # to production's node_modules looks like a free win — until something
    # runs `npm ci` in the checkout. npm ci WIPES node_modules before it
    # installs, so it wipes the TARGET, which is the production tree. That
    # is not hypothetical: it happened on 2026-11-29. Production's
    # node_modules was emptied through exactly such a link, the gateway
    # crash-looped on "Cannot find module 'express'", and deploy.sh's
    # rollback could NOT restore health — a ten-minute outage.
    #
    # The fix is a HARD-LINK COPY (copy_function=os.link): no extra space,
    # deletion-safe (rm -rf unlinks the copy; the originals survive), and
    # it still saves the minutes of a real install this line exists for.
    # If hard links are refused (EXDEV — another filesystem) the preview
    # installs its own copy instead. A slow preview is a cost; a wiped
    # production tree is an outage.
    # Comments may SAY the word "symlink" — this file is full of them, and
    # the first draft of this check failed on its own explanation. Only
    # executable lines can commit the crime.
    code_lines = [ln for ln in src.splitlines()
                  if not ln.strip().startswith("#")]
    symlink_lines = [ln.strip() for ln in code_lines
                     if "node_modules" in ln and "symlink" in ln.lower()]
    check("the preview NEVER symlinks node_modules",
          not symlink_lines, str(symlink_lines[:1]))
    check("the preview reuses node_modules via HARD LINKS",
          "copy_function=os.link" in src,
          "hard links cost nothing and survive rm -rf")

    print("")
    print("  %d passed, %d failed" % (PASS, FAIL))
    return 1 if FAIL else 0


if __name__ == "__main__":
    sys.exit(main())
