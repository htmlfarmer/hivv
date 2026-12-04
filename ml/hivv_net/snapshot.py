"""ml/hivv_net/snapshot.py — hub state -> HIVV-NET graph.

Two loaders, one pure builder:

    load_orchestrator(path)   the roster file (api/data/nodes.json) — NO database
    query_db(conn)            optional PostgreSQL enrichment, best-effort per table
    build_graph(orch, db, ..) PURE: plain dicts in, finalized hashed graph out

The mirrors of deriveNodeCaps / model-kind below are parity-checked by
tests/test_hivv_net.py against api/lib/capabilities.js and model-kind.js —
if the JS side moves, the test goes red (the fast-scan parity pattern).
Every DB read is best-effort: a box with no database builds a smaller graph,
never a broken one (local-first law).
"""

from __future__ import annotations

import hashlib
import json
import math
import os
import re
import time
from datetime import datetime, timezone

from .graph import (add_edge, add_node, add_similar_edges, finalize,
                    new_graph, nid)

STALE_MS = 180_000  # mirrors orchestrator.js staleThresholdMs

# ---- mirror of api/lib/model-kind.js --------------------------------------
EMBED_MODEL_RE = re.compile(r"embed|bge-|all-minilm|sentence-transformers|gte-", re.I)
VISION_RE = re.compile(
    r"(vision|-vl|vl-|llava|moondream|minicpm-v|qwen.*vl|pixtral|gemini)", re.I)


def is_embed(name) -> bool:
    return bool(EMBED_MODEL_RE.search(str(name or "")))


def chat_models(models) -> list:
    """Models that could ANSWER a chat (embedders excluded) — model-kind mirror."""
    if not isinstance(models, list):
        return []
    return [m for m in models
            if isinstance(m, dict) and not is_embed(m.get("model") or m.get("name"))]


# ---- mirror of api/lib/capabilities.js TOOL_CAPS ---------------------------
# Parity-checked against the JS map by tests/test_hivv_net.py. If a tool is
# added there and not here, the test goes red — drift is loud, not silent.
TOOL_CAPS = {
    "time": "local.computation",
    "calculate": "local.computation",
    "sysinfo": "local.computation",
    "search": "web.search",
    "news": "web.search",
    "fetch": "web.fetch",
    "coding.execute": "coding.execute",
    "exec": "coding.execute",
    "shell": "coding.execute",
    "run": "coding.execute",
    "opencode": "coding",
    "web_search": "web.search",
    "current_time": "local.computation",
    "calculator": "local.computation",
    "web_fetch": "web.fetch",
    "http_request": "web.fetch",
    "code_interpreter": "coding.execute",
    "file_read": "data.file.read",
    "file_search": "data.file.read",
    "memory": "data.memory",
    "knowledge": "memory.discover",  # HIVV-MEMORY tool (hub-only; static default posture)
    "mind": "knowledge.discover",  # HIVV-MIND discovery tool (read-only by design)
    "hivv_mind": "knowledge.discover",
    "feedback": "feedback.report",  # the reporting door (hub-only): file a report, read back the reply
    "report": "feedback.report",
    "bug_report": "feedback.report",
    "file_bug": "feedback.report",
    "text_parser": "local.computation",
    "timezone_convert": "local.computation",
    "translate": "translation",
    "get_time": "local.computation",
    "now": "local.computation",
    "calc": "local.computation",
    "math": "local.computation",
    "reader": "web.fetch",
    "web_reader": "web.fetch",
    "read_url": "web.fetch",
    "request": "web.fetch",
    "curl": "web.fetch",
    "run_code": "coding.execute",
    "python": "coding.execute",
    "sandbox": "coding.execute",
    "read_file": "data.file.read",
    "read_document": "data.file.read",
    "open_file": "data.file.read",
    "search_files": "data.file.read",
    "grep": "data.file.read",
    "remember": "data.memory",
    "recall": "data.memory",
    "parse": "local.computation",
    "json_parse": "local.computation",
    "structure": "local.computation",
    "tz": "local.computation",
    "convert_time": "local.computation",
    "translation": "translation",
}

# capabilities a chat model implies (deriveNodeCaps) — known so knowledge
# tags and request capabilities can wire to capability nodes that exist.
DERIVED_CAPS = ("reasoning", "coding", "translation", "vision", "compute.donated")


def tool_to_cap(tool) -> str:
    return TOOL_CAPS.get(str(tool), f"tool.{str(tool or 'unknown').lower()}")


def derive_node_caps(node: dict) -> list[str]:
    """Mirror of capabilities.js deriveNodeCaps — hub-observed truth only."""
    caps: set[str] = set()
    models = node.get("local_models") or []
    if chat_models(models):  # a bee running ONLY embedders has nothing to answer
        caps.update(("reasoning", "coding", "translation"))
        if any(VISION_RE.search(f"{m.get('model') or m.get('name') or ''} "
                                f"{m.get('provider') or ''}") for m in chat_models(models)):
            caps.add("vision")
    for t in (node.get("tools") or []):
        caps.add(tool_to_cap(t))
    vol = node.get("volunteer")
    if vol is True or (isinstance(vol, dict) and vol.get("on")):
        caps.add("compute.donated")
    return sorted(caps)


# migration 033 mirror: seeded demo agents are not graph citizens. The
# migration marks by name AND creation window so a real later "Carol" survives;
# when the is_demo column exists we trust it alone.
SEED_AGENT_NAMES = {
    "alice", "bob", "carol", "techcorp", "code assistant", "web scraper",
    "data analyzer", "email agent", "customer support", "trading bot",
    "finance agent",
}
SEED_CUTOFF = datetime(2026, 9, 8, tzinfo=timezone.utc)


def _is_demo_agent(row: dict) -> bool:
    if row.get("is_demo"):
        return True
    name = str(row.get("public_name") or row.get("private_name") or "").strip().lower()
    if name in SEED_AGENT_NAMES:
        created = _as_dt(row.get("created_at"))
        # name + window, exactly the migration's rule; no timestamp = cannot
        # prove it is NOT a seed row, so the safer read applies.
        if created is None or created <= SEED_CUTOFF:
            return True
    return False


# ---- small coercers (law 3: null when unknown, never 0) --------------------

def _num(v):
    if isinstance(v, bool):
        return None
    if isinstance(v, (int, float)) and math.isfinite(v):
        return v
    return None


def _first(*vals):
    for v in vals:
        if v is not None:
            return v
    return None


def _gb(v):
    """bytes/MB -> GB; an unrecognisable unit is null, never a guess."""
    n = _num(v)
    if n is None or n <= 0:
        return None
    if n >= 1e9:
        return round(n / 1e9, 2)      # bytes
    if n >= 1e6:
        return round(n / 1e3, 2)      # MB
    return None                       # unit unknown -> null (law 3)


def _as_dt(v):
    if isinstance(v, datetime):
        return v if v.tzinfo else v.replace(tzinfo=timezone.utc)
    if isinstance(v, str) and v:
        try:
            d = datetime.fromisoformat(v.replace("Z", "+00:00"))
            return d if d.tzinfo else d.replace(tzinfo=timezone.utc)
        except ValueError:
            return None
    return None


def _age_days(v, now_ms: float):
    d = _as_dt(v)
    if d is None:
        return None
    return round((now_ms - d.timestamp() * 1000) / 86_400_000, 3)


def _hour(v):
    d = _as_dt(v)
    return d.hour if d else None


def _jsonable(v):
    """psycopg2 values -> JSON-safe (datetime/Decimal/uuid never reach json.dump)."""
    if isinstance(v, datetime):
        return v.isoformat()
    if isinstance(v, (int, float, str, bool)) or v is None:
        return v
    if isinstance(v, (dict, list)):
        return v
    if isinstance(v, (bytes, bytearray)):
        return v.decode("utf-8", "replace")
    return str(v)


# ---- loader 1: the roster file (works with NO database) --------------------

def load_orchestrator(path: str) -> dict | None:
    """api/data/nodes.json — the persisted roster. None when absent/corrupt."""
    try:
        with open(path, "r", encoding="utf-8") as f:
            data = json.load(f)
        return data if isinstance(data, dict) else None
    except (OSError, ValueError):
        return None


# ---- loader 2: optional PostgreSQL (best-effort per table) -----------------

_QUERIES = {
    "node_stats": """SELECT node_id, honey, minutes_online, jobs_completed,
        tokens_served, streak_days, bee_rank, tokens_per_sec, avg_ping_ms,
        first_seen_at FROM hivv_node_stats""",
    "model_perf": """SELECT node_id, model, via, ewma_tps, ewma_ttfb_ms,
        ewma_latency_ms, samples, ok_count, err_count FROM hivv_model_perf""",
    "capabilities": """SELECT key, tier, default_verdict
        FROM hivv_capabilities WHERE active = TRUE""",
    "provenance": """SELECT request_id, answered_by_node, route_mode, capability,
        transport, model, total_tokens, success, tool_names, endpoint,
        user_id, anonymous_visitor_id, principal, tokens_per_sec, created_at
        FROM hivv_request_provenance ORDER BY id DESC LIMIT 50000""",
    "agents": "SELECT * FROM hivv_agents",
    "tasks": """SELECT id, kind, state, priority, lease_worker
        FROM hivv_task_queue LIMIT 20000""",
    "memory": """SELECT id, principal, key, tags, updated_at
        FROM hivv_memory LIMIT 20000""",
    # MIND cards: STRUCTURE ONLY — no title, no abstract in the SELECT
    # (the query is the first line of the leak law, same as memory's value)
    "mind_cards": """SELECT id, node_id, kind, concepts, visibility, created_at
        FROM hivv_mind_cards LIMIT 2000""",
    "mind_links": "SELECT src, dst, kind FROM hivv_mind_links LIMIT 5000",
    "providers": """SELECT name, is_active, is_cloud, cost_in_per_mtok,
        cost_out_per_mtok, supported_models FROM ai_providers""",
}


def connect_db():
    """psycopg2 if present AND reachable, else None. Never raises."""
    try:
        import psycopg2  # noqa: PLC0415 — optional by law
    except ImportError:
        return None
    try:
        return psycopg2.connect(
            host=os.environ.get("DB_HOST", "localhost"),
            port=int(os.environ.get("DB_PORT", "5432")),
            dbname=os.environ.get("DB_NAME", "hivv"),
            user=os.environ.get("DB_USER", "hivv"),
            password=os.environ.get("HIVV_DB_PASSWORD") or None,
            connect_timeout=3,
        )
    except Exception:
        return None


def query_db(conn) -> tuple[dict, list[str]]:
    """Fetch every table the graph reads. A missing table shrinks the graph
    (with a warning) — it never aborts the snapshot."""
    tables: dict[str, list[dict]] = {}
    warnings: list[str] = []
    for name, sql in _QUERIES.items():
        try:
            cur = conn.cursor()
            cur.execute(sql)
            cols = [d[0] for d in cur.description]
            rows = [{c: _jsonable(v) for c, v in zip(cols, r)}
                    for r in cur.fetchall()]
            cur.close()
            tables[name] = rows
        except Exception as e:  # table absent / perms / drift
            warnings.append(f"{name}: {type(e).__name__}: {e}")
            tables[name] = []
    return tables, warnings


# ---- the builder -----------------------------------------------------------

def _requester_ids(row: dict) -> list[str]:
    """Stable, non-identifying requester keys — up to TWO per request.

    The principal is the hub's own identity primitive (policy identifies
    callers by it), so it carries far more granularity than user_id — one
    account owns most CLI keys, and collapsing 3,483 principals into one
    user node throws away who is asking. Anything that is not already a
    structural id is digested: an email-shaped principal never becomes a
    node id. Both ids are linked when both exist (a request is attributable
    to its key AND its account).
    """
    out: list[str] = []
    raw = row.get("principal")
    if raw:
        out.append("p" + hashlib.sha256(str(raw).encode("utf-8")).hexdigest()[:16])
    raw = row.get("anonymous_visitor_id")
    if raw:
        out.append("v" + hashlib.sha256(str(raw).encode("utf-8")).hexdigest()[:16])
    uid = row.get("user_id")
    if uid is not None:
        out.append(f"u{uid}")
    return out


def build_graph(orch: dict | None = None, db: dict | None = None,
                now_ms: float | None = None, source: str = "orchestrator",
                similar_k: int = 0) -> dict:
    """Pure: roster dict + optional DB tables -> finalized, hashed graph."""
    now_ms = now_ms if now_ms is not None else time.time() * 1000
    db = db or {}
    g = new_graph(source)
    excluded_demo = 0
    home_answered: dict[str, list] = {}   # home -> [count, successes, tps list]
    user_rollup: dict[str, list] = {}     # user -> [count, successes, last_seen_ms]
    known_caps: set[str] = set(DERIVED_CAPS)

    # ---------- capability registry (edges below may reference these) -------
    for row in db.get("capabilities") or []:
        key = str(row.get("key") or "").strip()
        if not key:
            continue
        known_caps.add(key)
        add_node(g, "capability", key, {
            "tier": row.get("tier"),
            "default_verdict": row.get("default_verdict"),
        })

    # ---------- homes: the orchestrator roster ------------------------------
    for home_key, node in (orch or {}).items():
        if not isinstance(node, dict):
            continue
        hb = _num(node.get("last_heartbeat"))
        hb_age_s = round((now_ms - hb) / 1000, 1) if hb else None
        alive = hb_age_s is not None and hb_age_s <= STALE_MS / 1000
        system = node.get("system") or {}
        metrics = node.get("metrics") or {}
        load = node.get("current_load") or {}
        exam = node.get("exam_summary") or {}
        cum = node.get("cum") or {}
        vol = node.get("volunteer")
        loc = node.get("location") or {}
        feats = {
            "alive": alive,
            "status": str(node.get("status") or "") or None,
            "hb_age_s": hb_age_s,
            "volunteer": bool(vol is True or (isinstance(vol, dict) and vol.get("on"))),
            "version": str(node.get("version") or "") or None,
            "registered_age_days": _age_days(node.get("registered_at"), now_ms),
            # law 4: self-reported hardware stays named claimed_*
            "claimed_cpus": _num(system.get("cpus")),
            "claimed_memory_gb": _gb(system.get("memory_total")),
            "claimed_disk_gb": _gb(system.get("disk_total")),
            "cpu_model": str(system.get("cpu_model") or "") or None,
            "cpu_percent": _first(_num(node.get("total_cpu_percent")),
                                  _num(metrics.get("cpu_percent"))),
            "mem_percent": _first(_num(node.get("total_mem_percent")),
                                  _num(metrics.get("mem_pct"))),
            "uptime_s": _first(_num(node.get("uptime_seconds")),
                               _num(metrics.get("uptime_s"))),
            "active_jobs": _first(_num(node.get("active_tasks")),
                                  _num(metrics.get("active_jobs"))),
            "max_jobs": _num(node.get("max_concurrent_jobs")),
            "load_cpu": _num(load.get("cpu")),
            "load_mem": _num(load.get("mem")),
            "quality_score": _num(node.get("quality_score")),
            "exam_score": _num(exam.get("score")),
            "selftest_ok": node.get("selftest", {}).get("ok")
            if isinstance(node.get("selftest"), dict) else None,
            "quarantined": bool(node.get("quarantined")),
            "flap_count": len(node.get("flap_events") or []),
            "tasks_completed": _num(cum.get("tasks_completed")),
            "tokens_processed": _num(cum.get("tokens_processed")),
            "lat": _first(_num(loc.get("lat")), _num(loc.get("latitude"))),
            "lon": _first(_num(loc.get("lon")), _num(loc.get("lng")),
                          _num(loc.get("longitude"))),
            "gpu_count": len(node.get("gpus") or []),
            "gpu_names": [str((x or {}).get("name") if isinstance(x, dict) else x)
                          for x in (node.get("gpus") or [])][:8],
            "tool_count": len(node.get("tools") or []),
            "model_count": len(node.get("local_models") or []),
        }
        home_id = add_node(g, "home", home_key, feats)

        for t in (node.get("tools") or []):
            t = str(t)
            add_node(g, "tool", t, {"capability": tool_to_cap(t),
                                    "source": "toolkit"})
            add_edge(g, home_id, nid("tool", t), "has_tool")

        for m in node.get("local_models") or []:
            if not isinstance(m, dict):
                continue
            name = str(m.get("model") or m.get("name") or "").strip()
            if not name:
                continue
            mid = add_node(g, "model", name, {
                "embed": is_embed(name),
                "ctx_slot": _num(m.get("ctx_slot")),
                "provider": str(m.get("provider") or "") or None,
                "locked": bool(m.get("locked")),
            })
            add_edge(g, home_id, mid, "serves")

        for cap in derive_node_caps(node):
            known_caps.add(cap)
            add_node(g, "capability", cap, {})
            add_edge(g, home_id, nid("capability", cap), "has_capability")

    # ---------- honey / trust rollup ---------------------------------------
    for row in db.get("node_stats") or []:
        key = str(row.get("node_id") or "").strip()
        if not key:
            continue
        add_node(g, "home", key, {
            "honey": _num(row.get("honey")),
            "minutes_online": _num(row.get("minutes_online")),
            "jobs_completed": _num(row.get("jobs_completed")),
            "tokens_served": _num(row.get("tokens_served")),
            "streak_days": _num(row.get("streak_days")),
            "bee_rank": str(row.get("bee_rank") or "") or None,
            "tokens_per_sec": _num(row.get("tokens_per_sec")),
            "avg_ping_ms": _num(row.get("avg_ping_ms")),
            "first_seen_age_days": _age_days(row.get("first_seen_at"), now_ms),
        })

    # ---------- perf lives on the serves edge (node::model::via) -----------
    for row in db.get("model_perf") or []:
        home_key = str(row.get("node_id") or "").strip()
        model = str(row.get("model") or "").strip()
        if not home_key or not model:
            continue
        h = add_node(g, "home", home_key, {})   # history may outlive the roster
        m = add_node(g, "model", model, {})
        via = re.sub(r"[^a-z0-9]+", "_", str(row.get("via") or "direct")).strip("_")
        # keyed per via: direct and relay are DIFFERENT measurements and must
        # never borrow each other's numbers (the sibling-borrowing law).
        add_edge(g, h, m, "serves", feats={
            f"{via}_ewma_tps": _num(row.get("ewma_tps")),
            f"{via}_ewma_ttfb_ms": _num(row.get("ewma_ttfb_ms")),
            f"{via}_ewma_latency_ms": _num(row.get("ewma_latency_ms")),
            f"{via}_samples": _num(row.get("samples")),
            f"{via}_ok": _num(row.get("ok_count")),
            f"{via}_err": _num(row.get("err_count")),
        })

    # ---------- provenance: the training labels ----------------------------
    for row in db.get("provenance") or []:
        req = str(row.get("request_id") or "").strip()
        if not req:
            continue
        answered = str(row.get("answered_by_node") or "").strip() or None
        cap = str(row.get("capability") or "").strip() or None
        model = str(row.get("model") or "").strip() or None
        success = row.get("success")
        tools = row.get("tool_names")
        rid = add_node(g, "request", req, {
            "route_mode": str(row.get("route_mode") or "") or None,
            "capability": cap,   # a request FEATURE too — the tower sees it
            "endpoint": str(row.get("endpoint") or "") or None,
            "total_tokens": _num(row.get("total_tokens")),
            "success": bool(success) if success is not None else None,
            "hour": _hour(row.get("created_at")),
            "age_days": _age_days(row.get("created_at"), now_ms),
            "tools": [str(t) for t in tools][:16] if isinstance(tools, list) else [],
        })
        if answered:
            h = add_node(g, "home", answered, {})
            w = 1.0 if success is True else (0.0 if success is False else None)
            add_edge(g, h, rid, "satisfied", w=w)
            agg = home_answered.setdefault(answered, [0, 0, []])
            agg[0] += 1
            agg[1] += 1 if success is True else 0
            tps = _num(row.get("tokens_per_sec"))
            if tps is not None:
                agg[2].append(tps)
        if cap:
            known_caps.add(cap)
            add_node(g, "capability", cap, {})
            add_edge(g, rid, nid("capability", cap), "needs")
        if model:
            add_node(g, "model", model, {})
            add_edge(g, rid, nid("model", model), "used_model")
        for requester in _requester_ids(row):
            u = add_node(g, "user", requester, {})
            add_edge(g, u, rid, "asked_by")
            agg = user_rollup.setdefault(requester, [0, 0, None])
            agg[0] += 1
            agg[1] += 1 if success is True else 0
            created = _as_dt(row.get("created_at"))
            if created and (agg[2] is None or created.timestamp() > agg[2]):
                agg[2] = created.timestamp()

    # rollups onto nodes
    for home_key, (count, ok, tps_list) in home_answered.items():
        add_node(g, "home", home_key, {
            "answered_count": count,
            "answer_success_rate": round(ok / count, 4) if count else None,
            "answer_tps_avg": round(sum(tps_list) / len(tps_list), 2)
            if tps_list else None,
        })
    for user_key, (count, ok, last_ts) in user_rollup.items():
        add_node(g, "user", user_key, {
            "requests": count,
            "successes": ok,
            "last_seen_age_days": round((now_ms / 1000 - last_ts) / 86_400, 3)
            if last_ts else None,
        })

    # ---------- agents (is_demo excluded — law 2) --------------------------
    for row in db.get("agents") or []:
        if _is_demo_agent(row):
            excluded_demo += 1
            continue
        agent_key = str(row.get("id") or "").strip()
        if not agent_key:
            continue
        public_name = str(row.get("public_name") or "").strip() or None
        n = add_node(g, "agent", agent_key, {
            "agent_type": str(row.get("agent_type") or "") or None,
            "state": str(row.get("state") or "") or None,
            "label": public_name[:120] if public_name else None,  # public only
            "model": str(row.get("model") or "") or None,
        })
        owner = row.get("owner_user_id")
        if owner is not None:
            u = add_node(g, "user", f"u{owner}", {})
            add_edge(g, n, u, "owned_by")
        skills = row.get("skills")
        if isinstance(skills, list):
            for s in skills:
                sname = str(s.get("name") if isinstance(s, dict) else s).strip()
                if not sname:
                    continue
                add_node(g, "tool", sname, {"source": "skill",
                                            "capability": tool_to_cap(sname)})
                add_edge(g, n, nid("tool", sname), "has_skill")
        model = str(row.get("model") or "").strip()
        if model:
            add_node(g, "model", model, {})
            add_edge(g, n, nid("model", model), "uses_model")

    # ---------- tasks -------------------------------------------------------
    for row in db.get("tasks") or []:
        task_key = str(row.get("id") or "").strip()
        if not task_key:
            continue
        t = add_node(g, "task", task_key, {
            "kind": str(row.get("kind") or "") or None,
            "state": str(row.get("state") or "") or None,
            "priority": _num(row.get("priority")),
        })
        worker = str(row.get("lease_worker") or "").strip()
        if worker:
            h = add_node(g, "home", worker, {})
            add_edge(g, h, t, "worked_on")

    # ---------- knowledge: keys are DIGESTED, values never enter (law 1) ---
    for row in db.get("memory") or []:
        mem_key = str(row.get("key") or "")
        principal = str(row.get("principal") or "")
        digest = hashlib.sha256(f"{principal}\0{mem_key}".encode("utf-8")).hexdigest()[:16]
        ident = str(row.get("id") or digest)
        tags = [str(t)[:64] for t in (row.get("tags") or [])][:16]             if isinstance(row.get("tags"), list) else []
        k = add_node(g, "knowledge", f"m{ident}", {
            "tags": tags,
            "age_days": _age_days(row.get("updated_at"), now_ms),
        })
        for tag in tags:
            if tag in known_caps:
                # a tag that IS a capability becomes an edge — and the
                # capability node must EXIST for it (an empty-registry
                # snapshot has no other writer of capability nodes)
                add_node(g, "capability", tag, {})
                add_edge(g, k, nid("capability", tag), "tagged")

    # ---------- MIND cards: ADVERTISEMENTS — structure only (MIND §7) -----
    # WHAT a card is about (concept ids) enters; WHAT IT SAYS never does —
    # title and abstract are not even selected in _QUERIES above. The
    # advertises edge is the privacy-bearing one: both-direction
    # aggregation means a home's structure flows from its advertisements
    # BY DESIGN — kind/concepts/visibility, never text.
    card_ids = set()
    for row in db.get("mind_cards") or []:
        cid = str(row.get("id") or "").strip()
        if not cid:
            continue
        concepts = ([str(c)[:64] for c in row.get("concepts")][:32]
                    if isinstance(row.get("concepts"), list) else [])
        c = add_node(g, "knowledge", f"c{cid}", {
            "age_days": _age_days(row.get("created_at"), now_ms),
            "card_kind": str(row.get("kind") or "")[:16],
            "concepts": concepts,
            "visibility": str(row.get("visibility") or "")[:8],
        })
        card_ids.add(c)
        home = str(row.get("node_id") or "").strip()
        if home:
            add_edge(g, add_node(g, "home", home, {}), c, "advertises")

    # declared relations between advertisements — only card→card structure,
    # and only when BOTH ends exist (a URL target has no node: skipped)
    _LINK_EDGE = {"related": "related_to", "cites": "cites",
                  "solves": "solves", "extends": "extends"}
    for row in db.get("mind_links") or []:
        etype = _LINK_EDGE.get(str(row.get("kind") or ""))
        src_c, dst_c = str(row.get("src") or ""), str(row.get("dst") or "")
        if not etype:
            continue
        s, d = nid("knowledge", f"c{src_c}"), nid("knowledge", f"c{dst_c}")
        if s in card_ids and d in card_ids:
            add_edge(g, s, d, etype)

    # ---------- cloud providers --------------------------------------------
    for row in db.get("providers") or []:
        pname = str(row.get("name") or "").strip()
        if not pname:
            continue
        p = add_node(g, "provider", pname, {
            "is_active": row.get("is_active"),
            "is_cloud": row.get("is_cloud"),
            "cost_in_per_mtok": _num(row.get("cost_in_per_mtok")),
            "cost_out_per_mtok": _num(row.get("cost_out_per_mtok")),
        })
        supported = row.get("supported_models")
        if isinstance(supported, list):
            for mm in supported:
                mname = str(mm).strip()
                if mname:
                    add_node(g, "model", mname, {})
                    add_edge(g, p, nid("model", mname), "offers")

    # ---------- finish ------------------------------------------------------
    if similar_k:
        g["meta"]["similar_edges"] = add_similar_edges(g, similar_k)
    g["meta"]["db"] = bool(db)
    g["meta"]["excluded_demo"] = excluded_demo
    g["meta"]["now_ms"] = int(now_ms)
    return finalize(g)
