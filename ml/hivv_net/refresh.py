"""ml/hivv_net/refresh.py — P7: the retrain loop that keeps the live brain fresh.

Three stages, each a SEPARATE process (a crash inside one can never corrupt
the parent), each writing atomically:

    1. snapshot   ml/build_snapshot.py --similar K     (tmp + rename)
    2. train      ml/train.py --graph G --epochs N     (checkpoint + report)
    3. export     ml/export.py                          (files, MANIFEST LAST)

TRANSACTIONALITY BY CONSTRUCTION — no locks, no database, three laws:

  * graph.json is replaced BEFORE training, so if training dies the OLD
    checkpoint still names the OLD graph_hash and export REFUSES it
    (the staleness law) — published artifacts only ever change as a set.
  * export renames weights/embeddings first and rewrites manifest.json
    LAST. A crash mid-export therefore leaves either the old manifest
    (whose sha256s no longer match -> the loader refuses -> the factor is
    NEUTRAL) or the new consistent set. A lie-free gap, never a wrong score.
  * every attempt — success or failure — lands in refresh.json, so decay is
    VISIBLE in the dry-run long before the loader's 14-day horizon silently
    neutralizes the factor.

THE WATCHDOG: check() reads manifest + receipt without training.
exit 0 = fresh · exit 1 = absent / stale / last refresh failed — cron or
any monitor can eat that exit code.

The whole thing is subprocess-orchestrated stdlib: no torch is imported by
this module (torch rides inside the child processes).
"""

from __future__ import annotations

import json
import os
import subprocess
import sys
import time
from datetime import datetime, timezone

REPO = os.path.abspath(os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", ".."))
DEFAULT_OUT = None  # resolved by callers via export.default_data_dir when needed

STAGES = ("snapshot", "train", "export")


def _iso(ts: float | None = None) -> str:
    dt = datetime.fromtimestamp(ts, timezone.utc) if ts else datetime.now(timezone.utc)
    return dt.isoformat(timespec="seconds")


def _atomic_json(path: str, obj: dict) -> None:
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(obj, f, ensure_ascii=False, indent=1)
    os.replace(tmp, path)


def _default_runner(cmd: list, timeout: int):
    return subprocess.run(cmd, capture_output=True, text=True, timeout=timeout,
                          cwd=REPO)


def _tail(text: str, n: int = 800) -> str:
    text = (text or "").strip()
    return text[-n:] if len(text) > n else text


def _plan(out_dir: str, nodes: str | None, epochs: int, seed: int,
          similar: int, use_db: bool) -> list[tuple[str, list, int]]:
    graph = os.path.join(out_dir, "graph.json")
    snap = [sys.executable, os.path.join(REPO, "ml", "build_snapshot.py"),
            "--out", graph, "--similar", str(similar)]
    if nodes:
        snap += ["--nodes", nodes]
    if not use_db:
        snap.append("--no-db")
    train = [sys.executable, os.path.join(REPO, "ml", "train.py"),
             "--graph", graph, "--epochs", str(epochs),
             "--seed", str(seed), "--out", out_dir]
    export_cmd = [sys.executable, os.path.join(REPO, "ml", "export.py"),
                  "--out", out_dir]
    return [("snapshot", snap, 300), ("train", train, 3600),
            ("export", export_cmd, 300)]


def run_refresh(out_dir: str, nodes: str | None = None, epochs: int = 300,
                seed: int = 7, similar: int = 3, use_db: bool = True,
                runner=None, log=print) -> dict:
    """Run the three stages. ALWAYS writes refresh.json; NEVER raises for a
    stage failure (the receipt IS the report). Returns the receipt."""
    runner = runner or _default_runner
    os.makedirs(out_dir, exist_ok=True)
    receipt = {
        "version": 1,
        "started_at": _iso(),
        "finished_at": None,
        "ok": False,
        "stage": None,
        "stages": {},
        "error": None,
        "graph_hash": None,
        "trained_at": None,
        "train_report": None,
        "out_dir": out_dir,
    }
    t_start = time.time()
    for stage, cmd, timeout in _plan(out_dir, nodes, epochs, seed, similar, use_db):
        receipt["stage"] = stage
        t0 = time.time()
        try:
            proc = runner(cmd, timeout)
        except Exception as e:  # timeout, missing binary, kill
            receipt["stages"][stage] = {"ok": False,
                                        "seconds": round(time.time() - t0, 1)}
            receipt["error"] = f"{stage}: {type(e).__name__}: {e}"
            break
        ok = int(getattr(proc, "returncode", 1) or 0) == 0
        receipt["stages"][stage] = {"ok": ok,
                                    "seconds": round(time.time() - t0, 1)}
        if not ok:
            receipt["error"] = f"{stage}: " + _tail(getattr(proc, "stderr", ""))
            break
    else:
        # all three green — pull the receipts the stages left behind
        receipt["ok"] = True
        receipt["stage"] = None
        try:
            with open(os.path.join(out_dir, "manifest.json"), encoding="utf-8") as f:
                m = json.load(f)
            receipt["graph_hash"] = m.get("graph_hash")
            receipt["trained_at"] = m.get("trained_at")
        except (OSError, ValueError) as e:
            receipt["ok"] = False
            receipt["error"] = f"export: manifest unreadable after success: {e}"
        try:
            with open(os.path.join(out_dir, "train_report.json"), encoding="utf-8") as f:
                receipt["train_report"] = json.load(f)
        except (OSError, ValueError):
            pass  # metrics are nice-to-have; the manifest carries them too
    receipt["finished_at"] = _iso()
    receipt["seconds"] = round(time.time() - t_start, 1)
    receipt["stage"] = receipt["stage"] if not receipt["ok"] else None
    try:
        _atomic_json(os.path.join(out_dir, "refresh.json"), receipt)
    except OSError as e:
        # A receipt we cannot write is not a failed refresh — say so in the
        # return value; the artifacts themselves are already settled.
        receipt["receipt_write_error"] = str(e)
    if log:
        if receipt["ok"]:
            log(f"[refresh] OK in {receipt['seconds']}s "
                f"(graph {str(receipt['graph_hash'])[:12]})")
        else:
            log(f"[refresh] FAILED at {receipt['stage']}: {receipt['error']}")
    return receipt


def check(out_dir: str, max_age_days: int = 14, now: float | None = None) -> dict:
    """Watchdog read — no training, no torch. Returns:
    {state: absent|fresh|stale, age_days, trained_at, refresh: {...}|null}
    and ok() tells a monitor what exit code to want."""
    now = now if now is not None else time.time()
    out: dict = {"state": "absent", "age_days": None, "trained_at": None,
                 "refresh": None, "out_dir": out_dir}
    try:
        with open(os.path.join(out_dir, "manifest.json"), encoding="utf-8") as f:
            m = json.load(f)
    except (OSError, ValueError):
        return out
    trained = m.get("trained_at")
    out["graph_hash"] = m.get("graph_hash")
    out["trained_at"] = trained
    try:
        age_s = now - datetime.fromisoformat(str(trained)).timestamp()
        out["age_days"] = round(age_s / 86400, 2)
        out["state"] = "fresh" if age_s <= max_age_days * 86400 else "stale"
    except (ValueError, TypeError, OSError):
        out["state"] = "stale"          # unparseable trained_at = not fresh
    try:
        with open(os.path.join(out_dir, "refresh.json"), encoding="utf-8") as f:
            out["refresh"] = json.load(f)
    except FileNotFoundError:
        out["refresh"] = None           # pre-P7: tolerated, not a failure
    except (OSError, ValueError):
        # exists-but-unreadable = the loop wrote garbage = something IS wrong
        # (the JS loader reports exactly this — the two stay consistent)
        out["refresh"] = {"ok": None, "error": "refresh.json unreadable"}
    return out


def is_ok(report: dict) -> bool:
    """True when a monitor should be happy: fresh AND the last refresh is
    affirmatively ok. Absent receipt (pre-P7) passes; a receipt that is
    failed OR unreadable does not — no data never claims health it cannot
    prove, and garbage never reads as fine."""
    if report.get("state") != "fresh":
        return False
    rf = report.get("refresh")
    if rf is not None and rf.get("ok") is not True:
        return False
    return True
