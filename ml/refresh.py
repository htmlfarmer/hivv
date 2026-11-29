#!/usr/bin/env python3
"""ml/refresh.py — CLI for the P7 retrain loop (logic: hivv_net/refresh.py).

    python3 ml/refresh.py                  # snapshot -> train -> export (receipt always written)
    python3 ml/refresh.py --check          # watchdog: exit 0 fresh, 1 stale/absent/failed
    python3 ml/refresh.py --epochs 100 --similar 3 --no-db

Cron shape (installs AFTER this branch reaches production):
    17 */6 * * *  cd <repo> && python3 ml/refresh.py >> logs/hivv-net-refresh.log 2>&1
"""

from __future__ import annotations

import argparse
import json
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from hivv_net.refresh import check, is_ok, run_refresh  # noqa: E402


def _default_out() -> str:
    from hivv_net.export import default_data_dir
    return os.path.join(default_data_dir(), "hivv-net")


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description="HIVV-NET retrain loop (P7)")
    ap.add_argument("--check", action="store_true",
                    help="watchdog only: report freshness, train nothing")
    ap.add_argument("--out", default=None, help="artifact dir (default: state dir)")
    ap.add_argument("--nodes", default=None, help="roster JSON (default: api/data/nodes.json)")
    ap.add_argument("--epochs", type=int, default=300)
    ap.add_argument("--seed", type=int, default=7)
    ap.add_argument("--similar", type=int, default=3)
    ap.add_argument("--no-db", action="store_true", help="roster-only snapshot")
    ap.add_argument("--max-age-days", type=int, default=14)
    args = ap.parse_args(argv)
    out = args.out or _default_out()

    if args.check:
        report = check(out, max_age_days=args.max_age_days)
        report["ok"] = is_ok(report)
        print(json.dumps(report, indent=1))
        return 0 if report["ok"] else 1

    receipt = run_refresh(out, nodes=args.nodes, epochs=args.epochs,
                          seed=args.seed, similar=args.similar,
                          use_db=not args.no_db)
    print(json.dumps({k: receipt[k] for k in
                      ("ok", "stage", "error", "graph_hash", "trained_at",
                       "seconds", "stages")},
                     indent=1, default=str))
    return 0 if receipt["ok"] else 1


if __name__ == "__main__":
    raise SystemExit(main())
