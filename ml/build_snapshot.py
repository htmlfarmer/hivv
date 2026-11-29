#!/usr/bin/env python3
"""ml/build_snapshot.py — build the HIVV-NET graph from live hub state.

    python3 ml/build_snapshot.py                    # roster + DB (when reachable)
    python3 ml/build_snapshot.py --no-db            # roster only (local-first)
    python3 ml/build_snapshot.py --similar 3        # add synthetic kNN edges
    python3 ml/build_snapshot.py --print            # stats to stdout

Output defaults to $HIVV_DATA_DIR/hivv-net/graph.json (the state dir law) —
derived artifacts never enter git. Exit codes: 0 ok · 1 build/law failure.
"""

from __future__ import annotations

import argparse
import json
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from hivv_net.graph import stats                      # noqa: E402
from hivv_net.snapshot import (build_graph, connect_db,  # noqa: E402
                               load_orchestrator, query_db)


def default_nodes_path() -> str:
    here = os.path.dirname(os.path.abspath(__file__))
    return os.path.join(here, "..", "api", "data", "nodes.json")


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


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description="Build the HIVV-NET graph snapshot")
    ap.add_argument("--nodes", default=default_nodes_path(),
                    help="orchestrator roster JSON (default: api/data/nodes.json)")
    ap.add_argument("--out", default=None,
                    help="output path (default: $HIVV_DATA_DIR/hivv-net/graph.json)")
    ap.add_argument("--no-db", action="store_true",
                    help="skip PostgreSQL even if reachable (local-first mode)")
    ap.add_argument("--similar", type=int, default=0, metavar="K",
                    help="add synthetic kNN similar-edges between homes (default 0)")
    ap.add_argument("--print", dest="do_print", action="store_true",
                    help="print graph stats to stdout")
    args = ap.parse_args(argv)

    orch = load_orchestrator(args.nodes)
    if orch is None:
        print(f"[snapshot] roster not readable: {args.nodes}", file=sys.stderr)

    db, warnings = {}, []
    if not args.no_db:
        conn = connect_db()
        if conn is not None:
            try:
                db, warnings = query_db(conn)
            finally:
                conn.close()
        else:
            warnings.append("database: unreachable or psycopg2 absent")

    source = "orchestrator+db" if db else "orchestrator"
    try:
        g = build_graph(orch=orch, db=db, source=source, similar_k=args.similar)
    except ValueError as e:
        print(f"[snapshot] REFUSED (data laws): {e}", file=sys.stderr)
        return 1

    out = args.out or os.path.join(default_data_dir(), "hivv-net", "graph.json")
    os.makedirs(os.path.dirname(out), exist_ok=True)
    tmp = out + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(g, f, ensure_ascii=False, indent=1, allow_nan=False)
    os.replace(tmp, out)  # atomic — a reader never sees a half-written graph

    for w in warnings:
        print(f"[snapshot] note: {w}", file=sys.stderr)
    print(f"[snapshot] wrote {out}")
    if args.do_print:
        print(stats(g))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
