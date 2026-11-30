#!/usr/bin/env python3
"""
gen_data_catalog.py  ->  HIVV_DATA_CATALOG.md

WHY THIS EXISTS
---------------
On 2026-11-29 one session twice asserted HIVV had no training data:

  * "route decisions are not persisted, so NN-1 cannot be labelled"
      -> hivv_request_provenance held 4,798 label rows. Wrong.
  * "there is no presence history" (before PULSE)
      -> hivv_honey_events held 249,987 minute-level presence events
         across 65 days. Wrong, and it was never in any plan.

Both were written from the SCHEMA and the plan docs, never from the
DATABASE. So this catalog is GENERATED FROM THE DATABASE and every
measured number carries the moment it was measured - the live-numbers
law: a number that claims to describe NOW must be measured.

A second lesson is recorded too: hivv_task_queue and hivv_proposals look
time-series-shaped but carry NO timestamp column, so nothing temporal can
ever be trained on them. That is a GATHERING GAP - this file is as much
"what to start collecting" as "what exists".

Local-first: with no database the static half still renders and the
measured half says so. It never fabricates a zero.

    python3 scripts/gen_data_catalog.py            # regenerate
    python3 scripts/gen_data_catalog.py --check    # drifted? exit 1
"""
from __future__ import annotations

import argparse
import os
import subprocess
import sys
from datetime import datetime, timezone

REPO = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OUT = os.path.join(REPO, "HIVV_DATA_CATALOG.md")

# (table, what it holds, which model family it trains, privacy class)
INVENTORY = [
    ("usage_logs",
     "the long ledger: model, tokens, cost, latency, status, feature, "
     "peer_hive, tokens_per_sec, endpoint",
     "NN-4 output-length, NN-15 feature discovery, cost/capacity models",
     "no prompts; ip + user-agent retained"),
    ("hivv_request_provenance",
     "per-request: which bee answered, ttfb, duration, tokens, transport, "
     "route_mode, geo, policy receipt - raw prompts never stored, only "
     "sha256 digests and byte/token counts",
     "HIVV-NET labels, NN-4, PULSE v1 task-duration, routing",
     "digests only; private half in hivv_review_registry"),
    ("hivv_honey_events",
     "one event per minute a bee is online, plus job / tokens_served / "
     "proposal_merged",
     "HIVV-PULSE presence (v0: persistence still wins)",
     "node-level, no user content"),
    ("hivv_incidents",
     "LABELLED outcomes: type, severity, state, node, evidence, "
     "detected_at, resolved_at",
     "NN-6 anomaly, GUARD trust, any supervised failure predictor",
     "node-level evidence"),
    ("hivv_upgrade_reviews",
     "human and model votes on whether an upgrade is safe (verdict, votes, "
     "static_findings, attempts)",
     "a quality/safety judge - the richest feedback table we have",
     "findings, no user content"),
    ("hivv_audit",
     "hash-chained policy decisions: capability, tier, verdict, rule, risk",
     "NN-3 injection/policy learning, grant prediction",
     "args summarised, never raw"),
    ("hivv_grants",
     "approval lifecycle: pending/approved/denied/used/expired, scope, "
     "decided_by",
     "NN-2 tool selection, approval-workflow prediction",
     "args_summary only"),
    ("hivv_telemetry_counters",
     "metric x labels, exact percentiles, 18-class error taxonomy",
     "capacity and demand forecasting, anomaly baselines",
     "LABEL_ALLOW is the privacy boundary"),
    ("hivv_telemetry_spans",
     "trace/span tree with duration and error_class",
     "task-duration and bottleneck prediction",
     "attributes allow-listed"),
    ("hivv_model_perf",
     "EWMA tps / latency / TTFT keyed node::model::via",
     "routing priors, PULSE capacity",
     "node-level"),
    ("ai_models",
     "the universal model registry: provider, model id, context window, "
     "capabilities, access type, privacy tier, license, last verified",
     "routing priors, model selection features",
     "model metadata only - never a prompt"),
    ("ai_model_capabilities",
     "what each model can do (reasoning, vision, tools, embeddings, ...)",
     "capability matching for the router",
     "no content"),
    ("ai_provider_quotas",
     "rolling RPM/RPD/TPM/TPD counters and throttle windows per pool+model",
     "quota-aware routing - how much budget a pool has left",
     "counters only - never a prompt"),
    ("ai_provider_health",
     "per pool+model: ok/fail/429 counts, EWMA latency, last verified",
     "reliability priors and the free-pool observatory",
     "no content"),
    ("hivv_task_queue",
     "durable task states, leases, budgets, priorities, receipts",
     "ORBIT scheduling - but see the timestamp gap below",
     "no content"),
    ("hivv_proposals",
     "source-change proposals with study/authorize/test/approve gates",
     "MIND duplicate discovery (needs an embedding over titles)",
     "titles and bodies, public by design"),
    ("hivv_bridge_attempts",
     "hive-to-hive bridge attempts and outcomes",
     "federation reliability models",
     "endpoint metadata"),
    ("hivv_node_stats",
     "per-node honey, minutes_online, jobs, tokens, rank, streak",
     "trust and reputation features",
     "node-level"),
    ("hivv_memory",
     "memory tool store: key, value, tags, expiry",
     "MIND - keys and tags ONLY, values are forbidden as training input",
     "keys ok, VALUES NEVER"),
    ("hivv_mem_items",
     "HIVV-MEMORY records: title, body, category, scope, status, owner",
     "retrieval ranking features - titles/tags/statuses/scopes only",
     "metadata ok, BODIES NEVER"),
    ("hivv_mem_events",
     "append-only history of memory operations (actor, action, before/after)",
     "audit patterns - actions and actors only",
     "action names ok, CONTENT NEVER"),
    ("hivv_mem_evidence",
     "grounds attached to a memory (kind, ref, note)",
     "evidence-quality models - kinds and counts only",
     "kinds/counts ok, NOTES NEVER"),
    ("hivv_mem_access",
     "scope and per-item access grants (who may read/write what)",
     "none - authorization rows are never features",
     "NEVER (authorization truth)"),
    ("hivv_mem_relations",
     "declared relations between memories (related/supports/contradicts/...)",
     "graph structure - kinds only",
     "kinds ok, never paired with bodies"),
    ("hivv_mem_feedback",
     "retrieval usefulness (query as sha256 digest only)",
     "learning-to-rank labels",
     "digests and booleans ok, RAW QUERIES NEVER"),
    ("hivv_mem_scopes",
     "project/community scope registry (key, label, creator)",
     "none - labels are user text",
     "keys and kinds ok, LABELS NEVER"),
    ("hivv_guard_signals",
     "GUARD detector output, hub-observed vs node-claimed provenance",
     "trust calibration",
     "evidence class recorded per signal"),
]

# what to start recording BEFORE it is needed
GAPS = [
    ("Route verdicts - features at decision time",
     "computeFactors() builds an 11-dim vector per candidate per request "
     "and exports it only in dry-run dbg.factors. The LABEL exists "
     "(provenance has answered_by_node, success and ttfb); the FEATURES "
     "are thrown away.",
     "Write the winning candidate factors beside the outcome in "
     "router.js _scoreTargets, about 8 lines. Cheapest unblock in the repo."),

    ("Timestamps on tasks and proposals",
     "hivv_task_queue and hivv_proposals carry NO timestamp column, so "
     "nothing temporal can be trained about orchestration or review - "
     "exactly where ORBIT would need history.",
     "created_at and updated_at on both. One migration, about 10 lines."),
    ("Heartbeat metric history",
     "orchestrator.js updateHeartbeat receives vram, cpu, load and gpu "
     "data every 60s, but only the LATEST value is kept on the node "
     "record - there is no series per bee, only the honey presence bit. "
     "tests/test_data_catalog.py rejects this gap for naming no site.",
     "Append a downsampled or hourly rollup row beside the roster write "
     "in orchestrator.js updateHeartbeat. Unblocks capacity, congestion "
     "and congestion forecasting."),
    ("Multi-step task outcomes",
     "hivv_honey_events has 77 job events ever. RL for ORBIT needs "
     "thousands of completed multi-step runs before it can learn anything, "
     "so the counter starts now and pays off in a year.",
     "Log every task_queue transition with timings, from today."),
]

CLOSED = [
    ("Tool names per request",
     "REPORTED AS A GAP AND ALREADY FIXED - one session spent real effort "
     "documenting it as missing. server.js writes tool_call_count and "
     "tool_names at 3107-3108, 3155 and 3262-3263, and "
     "request-provenance.js:283/288 build them from the input.",
     "Genuinely open part was narrower: tool_calls_total was declared in "
     "telemetry SLO_DEFS and never incremented by anything, so the "
     "tool.availability SLO measured nothing. Now bumped by "
     "_countToolCall() in api/lib/toolkit.js at the three run-it exits - "
     "policy denials excluded, because an approval prompt is not an "
     "availability failure."),
    ("Presence history for forecasting",
     "REPORTED AS MISSING before PULSE. hivv_honey_events held 249,987 "
     "minute-level presence events across 65 days the whole time.",
     "Nothing to gather; it was a discovery, not a gap."),
]

LAWS = [
    "Raw prompts and raw model output are NEVER stored - provenance keeps "
    "sha256 digests and byte/token counts only.",
    "LABEL_ALLOW in telemetry.js is the privacy boundary for labels; "
    "anything outside it is dropped and counted.",
    "hivv_memory values are forbidden as training input; keys and tags "
    "only (the HIVV-NET law, adopted here). HIVV-MEMORY extends it: "
    "hivv_mem_items BODIES, event CONTENT, evidence NOTES and raw queries "
    "are never training input - metadata (titles, tags, statuses, kinds) only.",
    "is_demo rows are excluded everywhere (migration 033) - seeded "
    "samples are not training data.",
    "The private half of a review (email, phone, exact IP, coordinates) "
    "lives in hivv_review_registry and is never published.",
    "No data is NOT zero: absent measurements train on null, they do not "
    "impute 0 - the routers reliability-floor law.",
    "A home may advertise a capability without exposing the document "
    "behind it (the MIND constraint, already the bridges behaviour).",
]

SPANS = [("usage_logs", "created_at"),
         ("hivv_request_provenance", "created_at"),
         ("hivv_honey_events", "created_at"),
         ("hivv_incidents", "detected_at"),
         ("hivv_upgrade_reviews", "created_at"),
         ("hivv_bridge_attempts", "created_at"),
         ("hivv_audit", "ts")]


def measured():
    """Row counts and date spans, or None when there is no database."""
    try:
        q = ("SELECT c.relname, n_live_tup FROM pg_stat_user_tables s "
             "JOIN pg_class c ON c.oid = s.relid WHERE n_live_tup > 0 "
             "ORDER BY n_live_tup DESC;")
        out = subprocess.run([
            "psql", "-h", "localhost", "-U", "hivv", "-d", "hivv",
            "-tAF", "\t", "-c", q],
            capture_output=True, text=True, timeout=30)
        if out.returncode != 0:
            return None
        counts = {}
        for line in out.stdout.splitlines():
            if "\t" not in line:
                continue
            name, n = line.split("\t", 1)
            try:
                counts[name.strip()] = int(n)
            except ValueError:
                pass
        spans = {}
        for table, col in SPANS:
            if table not in counts:
                continue
            s = subprocess.run([
                "psql", "-h", "localhost", "-U", "hivv", "-d", "hivv",
                "-tAc", "SELECT min(%s)::date, max(%s)::date FROM %s;"
                         % (col, col, table)],
                capture_output=True, text=True, timeout=30)
            if s.returncode == 0:
                parts = s.stdout.strip().split("|")
                if len(parts) == 2 and parts[0]:
                    spans[table] = tuple(parts)
        return {"counts": counts, "spans": spans}
    except Exception:
        return None


def render(data) -> str:
    now = datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M UTC")
    L = []
    a = L.append
    a("# HIVV_DATA_CATALOG - what the hive recorded, and what it should record next")
    a("")
    a("> **Generated** by scripts/gen_data_catalog.py - the measured table is")
    a("> not hand-edited. Regenerate after adding a table.")
    a("> Measured: **" + now + "**")
    a("")
    a("## Why this file exists")
    a("")
    a("On 2026-11-29 one session twice concluded HIVV had no training data:")
    a("")
    a("- *route decisions are not persisted* - **hivv_request_provenance** held")
    a("  **4,798 rows** of answered_by_node / success / ttfb_ms.")
    a("- *there is no presence history* - **hivv_honey_events** held **249,987**")
    a("  minute-level presence events over **65 days**.")
    a("")
    a("Both were written from the SCHEMA and the plan docs, never from the")
    a("DATABASE. **Read the data, not the schema**: a gap described as")
    a("*nothing is persisted* routinely hides a table thousands of rows deep.")
    a("")
    a("## The inventory")
    a("")
    if data is None:
        a("Measured section **unavailable** - no database reachable from here.")
        a("Local-first: the static half renders and nothing is invented. Run")
        a("this script on a box with psql to fill the counts.")
        a("")
    a("| table | rows | span | what it holds | trains | privacy |")
    a("|---|---:|---|---|---|---|")
    for (t, holds, trains, priv) in INVENTORY:
        if data is None:
            cell, span = "?", "-"
        else:
            n = data["counts"].get(t)
            sp = data["spans"].get(t, ("-", "-"))
            cell = "{:,}".format(n) if n else "0 / not live"
            span = (sp[0] + " to " + sp[1]) if sp[0] != "-" else "-"
        a("| " + t + " | " + cell + " | " + span + " | " + holds
          + " | " + trains + " | " + priv + " |")
    a("")
    a("### Biggest sources, ranked")
    a("")
    if data is None:
        a("_unavailable without a database_")
    else:
        a("| table | rows |")
        a("|---|---:|")
        for name, n in list(data["counts"].items())[:12]:
            a("| " + name + " | " + "{:,}".format(n) + " |")
    a("")
    a("## GATHERING GAPS - start recording these before they are needed")
    a("")
    a("The point of this file is as much *what to collect next* as *what")
    a("exists*. Each gap names the call site so the next builder does not")
    a("have to hunt for it.")
    a("")
    for i, (title, why, fix) in enumerate(GAPS, 1):
        a("### " + str(i) + ". " + title)
        a("")
        a("- **Why it matters:** " + why)
        a("- **The fix:** " + fix)
        a("")
    a("## CLOSED - reported as gaps, verified already done")
    a("")
    a("Recorded so nobody burns effort re-finding them. One session did "
      "it on both of these: a gap described as missing can be one "
      "someone already closed, or a signal never looked for at all.")
    a("")
    for i, (title, why, fix) in enumerate(CLOSED, 1):
        a("### " + str(i) + ". " + title)
        a("")
        a("- **The claim:** " + why)
        a("- **The reality:** " + fix)
        a("")
    a("## The laws that bind whatever we collect")
    a("")
    for law in LAWS:
        a("- " + law)
    a("")
    a("## Query recipes")
    a("")
    a("~~~sql")
    a("-- presence for PULSE (the 65-day series v0 used)")
    a("SELECT node_id, date_trunc(quote_literal(q), created_at), count(*)")
    a("FROM hivv_honey_events GROUP BY 1, 2;   -- q = hour, see psql \\h")
    a("-- simpler:")
    a("SELECT node_id, extract(hour FROM created_at), count(*)")
    a("FROM hivv_honey_events WHERE kind = $$online_minute$$ GROUP BY 1, 2;")
    a("")
    a("-- routing labels: who answered, how fast, did it work")
    a("SELECT answered_by_node, route_mode, model, success, ttfb_ms")
    a("FROM hivv_request_provenance ORDER BY created_at DESC LIMIT 100;")
    a("")
    a("-- the long ledger for cost / length / capacity models")
    a("SELECT model, endpoint, feature, total_tokens, latency_ms,")
    a("       tokens_per_sec, status, created_at")
    a("FROM usage_logs ORDER BY created_at DESC;")
    a("")
    a("-- labelled failures for supervised anomaly work")
    a("SELECT incident_type, severity, state, node_id, detected_at")
    a("FROM hivv_incidents ORDER BY detected_at DESC;")
    a("")
    a("-- human and model verdicts on upgrades (a feedback signal)")
    a("SELECT verdict, count(*) FROM hivv_upgrade_reviews GROUP BY 1;")
    a("~~~")
    a("")
    a("## For the next AI")
    a("")
    a("1. **Run the queries above before claiming data is missing.** That one")
    a("   rule would have prevented two wrong conclusions in one session.")
    a("2. **Regenerate this file** after any migration that adds a table:")
    a("   python3 scripts/gen_data_catalog.py")
    a("3. **New gaps go in the generator, not in this markdown** - the next")
    a("   regeneration erases hand edits to the measured sections.")
    a("4. Cross-reference HIVV_NN_PLAN.md for which model each table trains,")
    a("   and HIVV_NET_PLAN.md / HIVV_GUARD_PLAN.md for models already built.")
    a("")
    return "\n".join(L) + "\n"


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--check", action="store_true")
    args = ap.parse_args()
    data = measured()
    if args.check:
        try:
            with open(OUT) as f:
                cur = f.read()
        except FileNotFoundError:
            print("HIVV_DATA_CATALOG.md missing")
            return 1
        if data is None:
            # Cannot verify without a database, and CANNOT improve the
            # file either - refreshing from here would replace measured
            # counts with the "unavailable" stub. Say so, exit 0, keep
            # the numbers. This is what makes it safe to call from
            # scripts/refresh-generated.sh on any box.
            print("no database - leaving the committed catalog untouched")
            return 0
        text = render(data)
        strip = lambda s: [l for l in s.splitlines()
                           if not l.startswith("> Measured:")]
        if strip(cur) != strip(text):
            print("HIVV_DATA_CATALOG.md is STALE - run: "
                  "python3 scripts/gen_data_catalog.py")
            return 1
        print("HIVV_DATA_CATALOG.md is fresh")
        return 0
    if data is None and os.path.exists(OUT):
        print("no database - leaving the committed catalog untouched")
        return 0
    text = render(data)
    with open(OUT, "w") as f:
        f.write(text)
    print("wrote " + OUT + " (" + str(len(text.splitlines())) + " lines)")
    return 0


if __name__ == "__main__":
    sys.exit(main())
