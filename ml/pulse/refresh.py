"""ml/pulse/refresh.py — the HIVV-PULSE refresh loop (plan §5, the P7 law).

Three ISOLATED subprocesses — build_series → pulse_train → pulse_export —
so a dead stage can never half-write the next stage's input:

  transactionality by construction
    series.json swaps BEFORE training (a dead train leaves the old
    train_report naming an old series_hash → export REFUSES it), and
    export writes manifest.json LAST (a crash mid-swap → sha256 mismatch →
    loader `absent`, never a mismatched pair served as valid).

  every attempt lands in refresh.json — success or failure, the receipt is
  written, because a silent failure is how a forecast quietly stops being
  fresh while everything still looks green.

  `--check` is the exit-code watchdog: 0 fresh · 1 stale/absent/failed.
  An UNREADABLE receipt counts as failed — garbage never reads as fine.
"""

from __future__ import annotations

import argparse
import json
import os
import subprocess
import sys
import time
from datetime import datetime, timezone

HERE = os.path.dirname(os.path.abspath(__file__))   # <repo>/ml/pulse
ML_DIR = os.path.dirname(HERE)                      # <repo>/ml
REPO = os.path.dirname(ML_DIR)                      # <repo> — cwd for stages

DEFAULT_MAX_AGE_DAYS = 1     # cron runs every 6h → one missed cycle goes red

STAGES = (
    ("build_series", ["ml/build_series.py"], 300),
    ("train", ["ml/pulse_train.py"], 600),
    ("export", ["ml/pulse_export.py"], 300),
)


def default_data_dir() -> str:
    env = os.environ.get("HIVV_DATA_DIR")
    if env:
        return env
    home = os.path.expanduser("~")
    if sys.platform == "darwin":
        return os.path.join(home, "Library", "Application Support", "hivv")
    if sys.platform in ("win32", "cygwin"):
        base = os.environ.get("LOCALAPPDATA") or os.path.join(home, "AppData", "Local")
        return os.path.join(base, "hivv")
    return os.path.join(home, ".local", "share", "hivv")


def _default_runner(cmd: list[str], timeout: int) -> subprocess.CompletedProcess:
    return subprocess.run(cmd, cwd=REPO, timeout=timeout,
                          capture_output=True, text=True)


def _atomic_json(path: str, obj: dict) -> None:
    os.makedirs(os.path.dirname(path), exist_ok=True)
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(obj, f, ensure_ascii=False, indent=1, allow_nan=False)
    os.replace(tmp, path)


def _read_json(path: str):
    try:
        with open(path, "r", encoding="utf-8") as f:
            return json.load(f)
    except (OSError, ValueError):
        return None


def run_refresh(out_dir: str, nodes_path: str | None = None,
                runner=None, max_age_days: int = DEFAULT_MAX_AGE_DAYS) -> dict:
    """Run the three stages; NEVER raise for a stage failure — the receipt
    is written either way and returned."""
    run = runner or _default_runner
    started = time.time()
    receipt = {
        "version": 1,
        "started_at": datetime.now(timezone.utc).isoformat(timespec="seconds"),
        "ok": False,
        "stage": None,
        "stages": {},
        "error": None,
        "out_dir": out_dir,
        "max_age_days": max_age_days,
    }

    for name, argv, timeout in STAGES:
        receipt["stage"] = name
        cmd = [sys.executable, *argv, "--out", out_dir] if name == "export" \
            else [sys.executable, *argv]
        if name == "build_series" and nodes_path:
            cmd += ["--nodes", nodes_path, "--out",
                    os.path.join(out_dir, "series.json")]
        if name == "train":
            cmd += ["--series", os.path.join(out_dir, "series.json"),
                    "--out", os.path.join(out_dir, "train_report.json")]
        if name == "export":
            cmd += ["--series", os.path.join(out_dir, "series.json"),
                    "--report", os.path.join(out_dir, "train_report.json")]
        t0 = time.time()
        try:
            proc = run(cmd, timeout)
            ok = proc.returncode == 0
            err = None if ok else (proc.stderr or proc.stdout or "").strip()[-800:]
        except Exception as e:  # noqa: BLE001 — a crashed stage is a receipt
            ok, err = False, f"{type(e).__name__}: {e}"
        receipt["stages"][name] = {
            "ok": ok,
            "seconds": round(time.time() - t0, 1),
            **({"error": err} if err else {}),
        }
        if not ok:
            receipt["error"] = f"stage {name} failed: {err}"
            break

    # fill hashes from what actually landed (best-effort)
    manifest = _read_json(os.path.join(out_dir, "manifest.json"))
    if manifest:
        receipt["series_hash"] = manifest.get("series_hash")
        receipt["trained_at"] = manifest.get("trained_at_ms")
        receipt["forecast_valid_ms"] = manifest.get("forecast_valid_ms")
    receipt["ok"] = receipt["error"] is None and all(
        s.get("ok") for s in receipt["stages"].values())
    receipt["finished_at"] = datetime.now(timezone.utc).isoformat(timespec="seconds")
    receipt["seconds"] = round(time.time() - started, 1)
    receipt["stage"] = "done" if receipt["ok"] else receipt["stage"]

    _atomic_json(os.path.join(out_dir, "refresh.json"), receipt)
    return receipt


def check(out_dir: str, max_age_days: int = DEFAULT_MAX_AGE_DAYS) -> dict:
    """Watchdog view: manifest + receipt only (never runs anything).

    state: absent (no manifest) · fresh · stale
    ok:    fresh AND the last refresh affirmatively succeeded. An absent
           receipt passes (first run before the loop exists); a FAILED or
           UNREADABLE receipt does NOT — garbage never reads as fine."""
    manifest = _read_json(os.path.join(out_dir, "manifest.json"))
    if not isinstance(manifest, dict):
        return {"state": "absent", "ok": False, "age_days": None,
                "error": "no manifest.json", "refresh": None}

    generated = manifest.get("generated_at_ms")
    age_days = None
    if isinstance(generated, (int, float)):
        age_days = round((time.time() * 1000 - generated) / 86400000, 3)
    stale = age_days is None or age_days > max_age_days

    raw = _read_json(os.path.join(out_dir, "refresh.json"))
    if raw is None:
        exists = os.path.exists(os.path.join(out_dir, "refresh.json"))
        refresh = {"ok": None,
                   "error": "refresh.json unreadable" if exists else None}
    else:
        refresh = raw

    ok = (not stale) and refresh.get("ok") is True
    return {
        "state": "stale" if stale else "fresh",
        "ok": ok,
        "age_days": age_days,
        "refresh": refresh,
        **({} if refresh.get("error") is None else {"receipt_error": refresh["error"]}),
    }


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description="Refresh the HIVV-PULSE artifacts")
    ap.add_argument("--check", action="store_true",
                    help="watchdog only: 0 fresh · 1 stale/absent/failed")
    ap.add_argument("--out", default=None, help="artifact dir")
    ap.add_argument("--nodes", default=None, help="roster JSON for build_series")
    ap.add_argument("--max-age-days", type=float, default=DEFAULT_MAX_AGE_DAYS)
    args = ap.parse_args(argv)

    out_dir = args.out or os.path.join(default_data_dir(), "hivv-pulse")

    if args.check:
        result = check(out_dir, args.max_age_days)
        print(json.dumps(result, indent=1, default=str))
        return 0 if result.get("ok") else 1

    receipt = run_refresh(out_dir, nodes_path=args.nodes,
                          max_age_days=args.max_age_days)
    print(f"[refresh] {'ok' if receipt['ok'] else 'FAILED'} in "
          f"{receipt['seconds']}s → {os.path.join(out_dir, 'refresh.json')}")
    for name, st in receipt["stages"].items():
        mark = "✓" if st.get("ok") else "✗"
        print(f"  {mark} {name}: {st['seconds']}s"
              + (f" — {st['error']}" if st.get("error") else ""))
    return 0 if receipt["ok"] else 1


if __name__ == "__main__":
    raise SystemExit(main())
