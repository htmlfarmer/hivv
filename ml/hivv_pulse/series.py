"""ml/pulse/series.py — build the HIVV-PULSE time series.

THE DATA LAWS (each has a test in tests/test_hivv_pulse.py; the plan's §2
is the contract, this file is the enforcement point):

  1. Hub observes, bees claim nothing — inputs are hub-minted tables only
     (honey online_minute, usage_logs, provenance, bridge, pulse samples).
  2. A dark hour is UNKNOWN, not zero — an hour where NO source recorded
     anything means the hub itself was down; every value that hour is null.
     A hub outage must never teach the model "the hive is offline at 3 AM".
  3. Missing ≠ zero — before a bee's first_seen → null; a registered bee in
     an observed hour with no online minutes → 0 (measured absence); a
     capacity/completion cell with no measurement → null, never 0.
  4. Time only flows forward — this module never imputes or interpolates;
     the temporal split lives in train.py.
  5. Determinism — the same inputs produce the same series_hash (generation
     time excluded, contents included); the staleness anchor for export.
  6. Min-sample or null — enforced downstream by baselines.py; the series
     keeps raw counts (n, minutes) so the floor can decide.
  7. NaN/Inf refused at the door — any non-finite value aborts the build.
  8. No principal, no prompt — only counts and metrics; nothing identifying
     a requester ever enters this file.

Bucketing is UTC epoch hours, always: connect_db() pins TIME ZONE 'UTC'
(so date_trunc cannot drift with the box's local zone) and _epoch_ms()
converts every timestamp to UTC explicitly, naive-timestamp columns
included.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import math
import os
import sys
from datetime import date, datetime, timezone

SCHEMA = "hivv-pulse.series.v1"
HOUR_MS = 3_600_000
DAY_MS = 86_400_000
MAX_DAYS = 500          # sanity bound on the series range (refuse, don't OOM)


class SeriesRefused(ValueError):
    """A data law was violated — refuse loudly, never emit a bad series."""


# ---- loaders ----------------------------------------------------------------

def _epoch_ms(v):
    """UTC epoch ms. Naive timestamps are read as UTC (the Node driver writes
    UTC into TIMESTAMP columns); aware ones are converted. The UTC law."""
    if isinstance(v, datetime):
        if v.tzinfo is None:
            v = v.replace(tzinfo=timezone.utc)
        return int(v.astimezone(timezone.utc).timestamp() * 1000)
    if isinstance(v, date):                      # datetime is a date subclass — ordered above
        return int(datetime(v.year, v.month, v.day, tzinfo=timezone.utc)
                   .timestamp() * 1000)
    return v


def _jsonable(v):
    """ psycopg2 → plain JSON-safe values. datetime/date become UTC epoch ms;
    Decimal becomes float (a Decimal in a hash input would fork the canonical
    form); bytes become text. None passes through — NULL is data, not 0. """
    if v is None:
        return None
    if isinstance(v, datetime):
        return _epoch_ms(v)
    if isinstance(v, date):
        # A bare DATE (hivv_pulse_storage.day) stays an ISO string — epoch ms
        # would feed strptime('%Y-%m-%d') the number 1795910400000 and crash
        # the storage build the moment the first daily row landed (found live
        # 2026-11-29, the day the sampler's first row arrived).
        return v.isoformat()
    if v.__class__.__name__ == "Decimal":        # psycopg2 numeric → float
        return float(v)
    if isinstance(v, (bytes, bytearray)):
        return v.decode("utf-8", "replace")
    if isinstance(v, float):
        return v                                  # finiteness is checked by law 7 later
    return v


# Per-table best-effort: a missing table shrinks the series (with a warning)
# — it never aborts the build. The _QUERIES pattern from hivv_net/snapshot.py.
_QUERIES = {
    # availability label: hub-minted per-minute online events, per bee
    "availability": """
        SELECT node_id, date_trunc('hour', created_at) AS h, COUNT(*)::int AS minutes
          FROM hivv_honey_events
         WHERE kind = 'online_minute'
         GROUP BY 1, 2
         ORDER BY 1, 2""",
    # when each bee was first observed online (hours before → null, law 3)
    "first_seen": """
        SELECT node_id, MIN(created_at) AS first_seen
          FROM hivv_honey_events
         WHERE kind = 'online_minute'
         GROUP BY 1""",
    # demand label: requests/tokens per hour
    "demand": """
        SELECT date_trunc('hour', created_at) AS h,
               COUNT(*)::int AS requests,
               COALESCE(SUM(total_tokens), 0)::bigint AS tokens
          FROM usage_logs
         GROUP BY 1
         ORDER BY 1""",
    # completion times per bee per hour (#5)
    "completion": """
        SELECT answered_by_node AS node_id, date_trunc('hour', created_at) AS h,
               COUNT(*)::int AS n,
               percentile_cont(0.5) WITHIN GROUP (ORDER BY duration_ms::double precision) AS p50,
               percentile_cont(0.95) WITHIN GROUP (ORDER BY duration_ms::double precision) AS p95
          FROM hivv_request_provenance
         WHERE answered_by_node IS NOT NULL AND duration_ms IS NOT NULL
         GROUP BY 1, 2
         ORDER BY 1, 2""",
    # congestion components: queueing + network RTT per hour (#4)
    "congestion": """
        SELECT date_trunc('hour', created_at) AS h,
               percentile_cont(0.95) WITHIN GROUP (ORDER BY queue_ms::double precision) AS queue_p95,
               percentile_cont(0.95) WITHIN GROUP (ORDER BY rtt_ms::double precision) AS rtt_p95
          FROM hivv_request_provenance
         GROUP BY 1
         ORDER BY 1""",
    # cross-hive latency per hour (#4, second component)
    "bridge": """
        SELECT date_trunc('hour', created_at) AS h,
               percentile_cont(0.95) WITHIN GROUP (ORDER BY latency_ms::double precision) AS p95
          FROM hivv_bridge_attempts
         WHERE ok = TRUE
         GROUP BY 1
         ORDER BY 1""",
    # capacity label: 5-min sampler output, averaged per bee per hour (#2)
    "capacity": """
        SELECT node_id, date_trunc('hour', ts) AS h,
               AVG(cpu_pct) AS cpu_pct,
               AVG(mem_pct) AS mem_pct,
               AVG(active_jobs) AS jobs
          FROM hivv_pulse_samples
         GROUP BY 1, 2
         ORDER BY 1, 2""",
    # storage trend, one row per UTC day (#6)
    "storage": """
        SELECT day, db_bytes, files_bytes
          FROM hivv_pulse_storage
         ORDER BY day""",
}


def connect_db():
    """psycopg2 if present AND reachable, else None. Never raises.
    TIME ZONE 'UTC' pinned here so every date_trunc buckets on UTC hours
    regardless of the box's local zone (the UTC law, at the source)."""
    try:
        import psycopg2  # noqa: PLC0415 — optional by law (local-first)
    except ImportError:
        return None
    try:
        conn = psycopg2.connect(
            host=os.environ.get("DB_HOST", "localhost"),
            port=int(os.environ.get("DB_PORT", "5432")),
            dbname=os.environ.get("DB_NAME", "hivv"),
            user=os.environ.get("DB_USER", "hivv"),
            password=os.environ.get("HIVV_DB_PASSWORD") or None,
            connect_timeout=3,
        )
        with conn.cursor() as cur:
            cur.execute("SET TIME ZONE 'UTC'")
        conn.commit()
        return conn
    except Exception:
        return None


def query_db(conn) -> tuple[dict, list[str]]:
    """Fetch every source table. A missing table shrinks the series (warning)
    — it never aborts the build."""
    sources: dict[str, list[dict]] = {}
    warnings: list[str] = []
    for name, sql in _QUERIES.items():
        try:
            cur = conn.cursor()
            cur.execute(sql)
            cols = [d[0] for d in cur.description]
            rows = [{c: _jsonable(v) for c, v in zip(cols, r)}
                    for r in cur.fetchall()]
            cur.close()
            sources[name] = rows
        except Exception as e:               # table absent / perms / drift
            warnings.append(f"{name}: {type(e).__name__}: {e}")
    return sources, warnings


def load_roster(path: str) -> set[str] | None:
    """api/data/nodes.json — a flat {node_id: node} dict. None when absent/corrupt."""
    try:
        with open(path, "r", encoding="utf-8") as f:
            data = json.load(f)
        return set(data.keys()) if isinstance(data, dict) else None
    except (OSError, ValueError):
        return None


# ---- the builder (pure — tests feed synthetic rows, no database) ------------

def _hour_index(h_ms: int, start_ms: int) -> int:
    idx = (h_ms - start_ms) // HOUR_MS
    if (h_ms - start_ms) % HOUR_MS:
        raise SeriesRefused(f"hour bucket not UTC-hour-aligned: {h_ms}")
    return idx


def build_series(sources: dict, roster: set | None = None,
                 now_ms: int | None = None) -> dict:
    """Assemble series.json from fetched rows. Pure and deterministic:
    no clock reads unless now_ms is omitted (tests always pass it).

    Raises SeriesRefused on: no hourly sources · a range beyond MAX_DAYS ·
    any non-finite number (law 7)."""
    hourly_names = ("availability", "demand", "completion",
                    "congestion", "bridge", "capacity")

    # --- hour range over every hourly source (law 4: the data defines time) ---
    hours_seen: list[int] = []
    for name in hourly_names:
        for row in sources.get(name) or []:
            h = row.get("h")
            if isinstance(h, int):
                hours_seen.append(h)
    if not hours_seen:
        raise SeriesRefused("no hourly sources — no history to predict from")

    start_ms = min(hours_seen)
    end_ms = max(hours_seen)
    n_hours = (end_ms - start_ms) // HOUR_MS + 1
    if n_hours > MAX_DAYS * 24:
        raise SeriesRefused(f"series range {n_hours}h exceeds {MAX_DAYS}d bound")

    # --- law 2: observed[h] = SOME source recorded something that hour -------
    observed = [False] * n_hours
    for name in hourly_names:
        for row in sources.get(name) or []:
            h = row.get("h")
            if isinstance(h, int):
                observed[_hour_index(h, start_ms)] = True

    # --- per-node accumulation ----------------------------------------------
    node_ids: set[str] = set()
    for name in ("availability", "completion", "capacity"):
        for row in sources.get(name) or []:
            nid = row.get("node_id")
            if isinstance(nid, str) and nid:
                node_ids.add(nid)

    minutes_by: dict[str, dict[int, int]] = {}
    for row in sources.get("availability") or []:
        nid, h = row.get("node_id"), row.get("h")
        if not (isinstance(nid, str) and isinstance(h, int)):
            continue
        minutes_by.setdefault(nid, {})[_hour_index(h, start_ms)] = \
            int(row.get("minutes") or 0)

    first_seen: dict[str, int] = {}
    for row in sources.get("first_seen") or []:
        nid, fs = row.get("node_id"), row.get("first_seen")
        if isinstance(nid, str) and isinstance(fs, int):
            first_seen[nid] = fs
    # a bee with honey rows but no MIN row still has a first observation:
    # its earliest availability hour (law 3 — before that is unknown)
    for nid, by_h in minutes_by.items():
        if by_h and nid not in first_seen:
            first_seen[nid] = start_ms + min(by_h) * HOUR_MS

    cap_by: dict[str, dict[int, dict]] = {}
    for row in sources.get("capacity") or []:
        nid, h = row.get("node_id"), row.get("h")
        if isinstance(nid, str) and isinstance(h, int):
            cap_by.setdefault(nid, {})[_hour_index(h, start_ms)] = row

    comp_by: dict[str, dict[int, dict]] = {}
    for row in sources.get("completion") or []:
        nid, h = row.get("node_id"), row.get("h")
        if isinstance(nid, str) and isinstance(h, int):
            comp_by.setdefault(nid, {})[_hour_index(h, start_ms)] = row

    # --- build each node's arrays (laws 2 + 3) --------------------------------
    nodes_out: dict[str, dict] = {}
    for nid in sorted(node_ids):
        by_min = minutes_by.get(nid, {})
        fs = first_seen.get(nid)
        if fs is None and not cap_by.get(nid) and not comp_by.get(nid):
            continue                       # no observation of any kind — nothing to say
        # first_seen is a RAW timestamp (MIN of event times), not a bucket —
        # floor it to its hour: the bee was observed during that hour, and
        # every hour before it stays unknown (law 3).
        fs_idx = ((fs - start_ms) // HOUR_MS) if fs is not None else None

        online: list = [None] * n_hours
        if fs_idx is not None:
            for h in range(max(0, fs_idx), n_hours):
                if not observed[h]:
                    continue               # dark hour → unknown (law 2)
                online[h] = min(by_min.get(h, 0), 60) if h in by_min else 0
                # ↑ registered + observed + no minutes = measured absence (0);
                #   the min() bounds duplicate mints; baselines may use ≤60

        entry: dict = {
            "first_seen_ms": fs,
            "roster": (nid in roster) if roster is not None else None,
            "online": online,
        }

        caps = cap_by.get(nid)
        if caps:
            entry["capacity"] = {
                "cpu_pct": [_r3(caps[h].get("cpu_pct")) if h in caps and observed[h] else None
                            for h in range(n_hours)],
                "mem_pct": [_r3(caps[h].get("mem_pct")) if h in caps and observed[h] else None
                            for h in range(n_hours)],
                "jobs":    [_r2(caps[h].get("jobs")) if h in caps and observed[h] else None
                            for h in range(n_hours)],
            }

        comps = comp_by.get(nid)
        if comps:
            entry["completion"] = {
                "p50_ms": [_r1(comps[h].get("p50")) if h in comps else None
                           for h in range(n_hours)],
                "p95_ms": [_r1(comps[h].get("p95")) if h in comps else None
                           for h in range(n_hours)],
                "n":      [int(comps[h].get("n") or 0) if h in comps else None
                           for h in range(n_hours)],
            }

        nodes_out[nid] = entry

    # --- global demand (law 2: observed hour with no usage row = 0 requests) --
    req_by_h: dict[int, int] = {}
    tok_by_h: dict[int, int] = {}
    for row in sources.get("demand") or []:
        h = row.get("h")
        if isinstance(h, int):
            idx = _hour_index(h, start_ms)
            req_by_h[idx] = int(row.get("requests") or 0)
            tok_by_h[idx] = int(row.get("tokens") or 0)

    # Observed hour + no usage row = the hub was up and served NOTHING →
    # a measured 0. Unobserved hour → None (law 2/3: dark is unknown).
    demand = {
        "requests": [req_by_h.get(h, 0) if observed[h] else None
                     for h in range(n_hours)],
        "tokens": [tok_by_h.get(h, 0) if observed[h] else None
                   for h in range(n_hours)],
    }

    # --- congestion components (rows only; no measurement → null, law 3) ------
    queue_by_h: dict[int, float] = {}
    rtt_by_h: dict[int, float] = {}
    for row in sources.get("congestion") or []:
        h = row.get("h")
        if isinstance(h, int):
            idx = _hour_index(h, start_ms)
            if row.get("queue_p95") is not None:
                queue_by_h[idx] = float(row["queue_p95"])
            if row.get("rtt_p95") is not None:
                rtt_by_h[idx] = float(row["rtt_p95"])

    bridge_by_h: dict[int, float] = {}
    for row in sources.get("bridge") or []:
        h = row.get("h")
        if isinstance(h, int) and row.get("p95") is not None:
            bridge_by_h[_hour_index(h, start_ms)] = float(row["p95"])

    congestion = {
        "queue_p95_ms": [_r1(queue_by_h.get(h)) for h in range(n_hours)],
        "rtt_p95_ms": [_r1(rtt_by_h.get(h)) for h in range(n_hours)],
        "bridge_p95_ms": [_r1(bridge_by_h.get(h)) for h in range(n_hours)],
    }

    # --- storage: its own daily cadence, gaps stay null (law 3) ---------------
    storage = None
    srows = sources.get("storage") or []
    if srows:
        days = sorted({str(r["day"]) for r in srows if r.get("day") is not None})
        if days:
            by_day = {str(r["day"]): r for r in srows if r.get("day") is not None}
            d0 = datetime.strptime(days[0], "%Y-%m-%d").replace(tzinfo=timezone.utc)
            d1 = datetime.strptime(days[-1], "%Y-%m-%d").replace(tzinfo=timezone.utc)
            span = int((d1 - d0).total_seconds() // 86400) + 1
            if span > MAX_DAYS:
                raise SeriesRefused(f"storage range {span}d exceeds {MAX_DAYS}d bound")
            all_days = [(d0.timestamp() * 1000 + i * DAY_MS) for i in range(span)]
            all_days = [datetime.fromtimestamp(ms / 1000, tz=timezone.utc).strftime("%Y-%m-%d")
                        for ms in all_days]
            storage = {
                "days": all_days,
                "db_bytes": [_maybe_int(by_day[d].get("db_bytes")) if d in by_day else None
                             for d in all_days],
                "files_bytes": [_maybe_int(by_day[d].get("files_bytes")) if d in by_day else None
                                for d in all_days],
            }

    series = {
        "schema": SCHEMA,
        "generated_at_ms": int(now_ms) if now_ms is not None else int(
            datetime.now(timezone.utc).timestamp() * 1000),
        "timezone": "UTC",
        "start_ms": start_ms,
        "hours": n_hours,
        "bucket": "1h",
        "sources": {name: len(sources.get(name) or []) for name in _QUERIES},
        "observed": observed,
        "nodes": nodes_out,
        "global": {
            "demand": demand,
            "congestion": congestion,
            "storage": storage,
        },
    }

    _refuse_nonfinite(series)               # law 7 — the door
    series["series_hash"] = series_hash(series)
    return series


def _r3(v):
    return None if v is None else round(float(v), 3)


def _r2(v):
    return None if v is None else round(float(v), 2)


def _r1(v):
    return None if v is None else round(float(v), 1)


def _maybe_int(v):
    return None if v is None else int(v)


def _refuse_nonfinite(obj, path="$"):
    """Law 7: NaN/Inf anywhere aborts the build. json.dump(allow_nan=False)
    would also catch it at write time — refusing HERE names the path."""
    if isinstance(obj, float) and not math.isfinite(obj):
        raise SeriesRefused(f"non-finite value at {path}: {obj}")
    if isinstance(obj, dict):
        for k, v in obj.items():
            _refuse_nonfinite(v, f"{path}.{k}")
    elif isinstance(obj, list):
        for i, v in enumerate(obj):
            _refuse_nonfinite(v, f"{path}[{i}]")


def series_hash(series: dict) -> str:
    """sha256 over the canonical JSON of everything except the generation
    timestamp and the hash itself (law 5 — determinism)."""
    payload = {k: v for k, v in series.items()
               if k not in ("generated_at_ms", "series_hash")}
    blob = json.dumps(payload, sort_keys=True, separators=(",", ":"),
                      ensure_ascii=False, allow_nan=False)
    return hashlib.sha256(blob.encode("utf-8")).hexdigest()


def write_series(series: dict, out: str) -> None:
    """Atomic: a reader never sees a half-written series."""
    os.makedirs(os.path.dirname(out), exist_ok=True)
    tmp = out + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(series, f, ensure_ascii=False, allow_nan=False)
    os.replace(tmp, out)


def series_stats(series: dict) -> str:
    n_obs = sum(1 for o in series["observed"] if o)
    dark = series["hours"] - n_obs
    first = datetime.fromtimestamp(series["start_ms"] / 1000, tz=timezone.utc)
    last = datetime.fromtimestamp(
        (series["start_ms"] + (series["hours"] - 1) * HOUR_MS) / 1000,
        tz=timezone.utc)
    caps = sum(1 for n in series["nodes"].values() if "capacity" in n)
    comps = sum(1 for n in series["nodes"].values() if "completion" in n)
    st = series["global"]["storage"]
    return (f"series {series['hours']}h ({first:%Y-%m-%d %H:%M} → {last:%Y-%m-%d %H:%M} UTC) · "
            f"{len(series['nodes'])} bees ({caps} with capacity, {comps} with completion) · "
            f"{n_obs} observed / {dark} dark hours · "
            f"storage {len(st['days'])}d" if st else
            f"series {series['hours']}h · {len(series['nodes'])} bees · "
            f"{n_obs} observed / {dark} dark hours · storage none")


def default_data_dir() -> str:
    """The state dir law (mirrors ml/build_snapshot.py): derived artifacts
    live in $HIVV_DATA_DIR and never enter git."""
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
    ap = argparse.ArgumentParser(description="Build the HIVV-PULSE time series")
    ap.add_argument("--nodes", default=os.path.join(
        os.path.dirname(os.path.abspath(__file__)), "..", "..", "api", "data", "nodes.json"),
        help="orchestrator roster JSON (default: api/data/nodes.json)")
    ap.add_argument("--out", default=None,
                    help="output path (default: $HIVV_DATA_DIR/hivv-pulse/series.json)")
    ap.add_argument("--print", dest="do_print", action="store_true",
                    help="print series stats to stdout")
    args = ap.parse_args(argv)

    conn = connect_db()
    if conn is None:
        print("[series] REFUSED: no database (PULSE predicts from history — "
              "a clone with no PostgreSQL has none)", file=sys.stderr)
        return 1

    try:
        sources, warnings = query_db(conn)
    finally:
        conn.close()

    roster = load_roster(args.nodes)
    try:
        series = build_series(sources, roster=roster)
    except SeriesRefused as e:
        print(f"[series] REFUSED (data laws): {e}", file=sys.stderr)
        return 1

    out = args.out or os.path.join(default_data_dir(), "hivv-pulse", "series.json")
    write_series(series, out)

    for w in warnings:
        print(f"[series] note: {w}", file=sys.stderr)
    print(f"[series] wrote {out} (hash {series['series_hash'][:12]})")
    if args.do_print:
        print(series_stats(series))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
