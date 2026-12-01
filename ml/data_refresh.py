#!/usr/bin/env python3
"""ml/data_refresh.py — CLI for the corpus pipeline (logic: data/pipeline.py).

    python3 ml/data_refresh.py                  # build: ingest -> clean -> dedupe -> chunk -> version
    python3 ml/data_refresh.py --check          # watchdog: exit 0 fresh, 1 stale/absent/failed
    python3 ml/data_refresh.py --sources F --out DIR --max-age-days 14

Cron shape (documented, not installed):
    41 */6 * * *  cd <repo> && python3 ml/data_refresh.py >> logs/llm-corpus.log 2>&1
"""

from __future__ import annotations

import argparse
import json
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from data.pipeline import build, check, default_out  # noqa: E402


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description="LLM factory S1: the corpus pipeline")
    ap.add_argument("--check", action="store_true",
                    help="watchdog only: report freshness, build nothing")
    ap.add_argument("--out", default=None, help="corpus dir (default: state dir)")
    ap.add_argument("--sources", default=None,
                    help="registry JSON (default: <out>/sources.json)")
    ap.add_argument("--max-age-days", type=int, default=14)
    ap.add_argument("--max-chars", type=int, default=2000)
    ap.add_argument("--overlap", type=int, default=128)
    args = ap.parse_args(argv)
    out = args.out or default_out()

    if args.check:
        report = check(out, max_age_days=args.max_age_days)
        print(json.dumps(report, indent=1))
        return 0 if report["ok"] else 1

    receipt = build(out, sources_path=args.sources, max_chars=args.max_chars,
                    overlap=args.overlap)
    print(json.dumps({k: receipt.get(k) for k in
                      ("ok", "stage", "error", "corpus_hash", "counts",
                       "seconds", "stages")},
                     indent=1, default=str))
    return 0 if receipt["ok"] else 1


if __name__ == "__main__":
    raise SystemExit(main())
