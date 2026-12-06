#!/usr/bin/env python3
"""Private-mode route partition drift test (HIVV_PRIVATE_PLAN.md D1).

THE LAW
-------
In private (company) mode the gateway serves ONLY the paths classified
KEEP in api/lib/private-mode.js. Everything else answers
404 {"error":"disabled_in_private_mode"} — fail-CLOSED, so a route added
next month stays closed until someone classifies it.

A hand-maintained list rots (the original TODO listed ~15 routes; the real
table has ~148). This test extracts EVERY route registration from
api/server.js and fails until each one is classified KEEP, DROP, or
NEUTRAL. Unknown == not kept == a failing test, which is exactly the
fail-closed semantics the runtime has.

The lists are read AUTHORITATIVELY via `node -e` (the JS module is the
source of truth — parsing the file with regex drags comments into the
lists, which is how the first draft mis-classified `/v1/chat/completions`).

Run:  python3 -m pytest tests/test_private_routes.py -q
"""

from __future__ import annotations

import json
import pathlib
import re
import subprocess

REPO = pathlib.Path(__file__).resolve().parents[1]
SERVER = REPO / "api" / "server.js"


# ── extraction ───────────────────────────────────────────────────────────────

# app.use('/path' | app.get('/path' | app.post('/path' | app.put | app.delete
# also: app.use(['/a', '/b'], …) — arrays of paths in one registration.
_ROUTE_RE = re.compile(
    r"""app\.(?:use|get|post|put|delete|patch|all)\(\s*
        (?:
            '(/[^']*)'                                   # single quoted path
          | \[([^\]]*)\]                                 # array of paths
        )""",
    re.VERBOSE,
)


def extract_routes(source: str) -> list[str]:
    """Every literal path registered on `app` in server.js."""
    paths: list[str] = []
    for m in _ROUTE_RE.finditer(source):
        if m.group(1) is not None:
            paths.append(m.group(1))
        else:
            for p in re.findall(r"'(/[^']*)'", m.group(2)):
                paths.append(p)
    return paths


def load_lists() -> tuple[list[str], list[str], list[str]]:
    """(KEEP, DROP, NEUTRAL) straight from the JS module — no parsing."""
    out = subprocess.run(
        ["node", "-e", """
const m = require('./api/lib/private-mode');
console.log(JSON.stringify({
  keep: m.PRIVATE_KEEP,
  drop: m.PRIVATE_DROP,
  neutral: m.PRIVATE_NEUTRAL || [],
}));
"""],
        cwd=REPO,
        capture_output=True,
        text=True,
        check=True,
    )
    lists = json.loads(out.stdout)
    assert lists["keep"] and lists["drop"], "lists parsed empty — module shape changed?"
    return lists["keep"], lists["drop"], lists["neutral"]


def classify(path: str, keep: list[str], drop: list[str], neutral: list[str]) -> str:
    """Which class owns this path? Fail-closed: unclassified is NOT kept."""
    p = path.rstrip("/") or "/"
    # KEEP first: a keep prefix must win over any drop prefix (they don't
    # overlap by construction, but ordering documents the intent).
    for k in keep:
        kk = k.rstrip("/") or "/"
        if p == kk:
            return "keep"
        if kk != "/" and p.startswith(kk + "/"):
            return "keep"
    for d in drop:
        dd = d.rstrip("/") or "/"
        if p == dd:
            return "drop"
        if dd != "/" and p.startswith(dd + "/"):
            return "drop"
    for n in neutral:
        if p == (n.rstrip("/") or "/"):
            return "neutral"
    return "unclassified"


# ── tests ────────────────────────────────────────────────────────────────────


def test_extraction_finds_the_real_mount_table():
    """Sanity: server.js has ~148 registrations; a regex miss must not read
    as 'everything classified' (an empty extraction would pass trivially)."""
    routes = extract_routes(SERVER.read_text(encoding="utf-8"))
    assert len(routes) >= 100, (
        f"only {len(routes)} routes extracted from server.js — "
        "the extraction regex is stale, fix it before trusting results"
    )
    joined = " ".join(routes)
    for must in ("/api/health", "/v1/chat/completions", "/api/relay", "/api/hive"):
        assert must in joined, f"{must} registration not extracted"


def test_every_registered_route_is_classified():
    """FAIL-CLOSED DRIFT TEST: every route in server.js must be on
    PRIVATE_KEEP, PRIVATE_DROP, or PRIVATE_NEUTRAL. A new route forces a
    decision instead of leaking (or silently 404-ing) by default."""
    routes = extract_routes(SERVER.read_text(encoding="utf-8"))
    keep, drop, neutral = load_lists()
    unclassified = sorted(
        {r for r in routes if classify(r, keep, drop, neutral) == "unclassified"}
    )
    assert not unclassified, (
        "these routes are registered in server.js but classified NEITHER "
        "KEEP nor DROP nor NEUTRAL in private-mode.js (fail-closed: they "
        "would 404 in private mode, but the partition must be a deliberate "
        "decision):\n  " + "\n  ".join(unclassified)
    )


def test_the_doors_a_company_never_gets_are_dropped():
    """The F6/F8 leaks and hive surfaces must be DROP — pinned so a
    well-meaning edit cannot quietly move them to KEEP."""
    _keep, drop, _neutral = load_lists()
    for never in (
        "/api/keys",           # POST /api/keys/donate — a company key to strangers
        "/api/relay",          # hive work through the company's machine
        "/api/control",        # node control plane
        "/api/ip-info",        # fetches ipapi.co straight from server.js
        "/api/nodes",          # node registry — register/heartbeat (R5)
        "/api/hive",           # leaderboard / honey
        "/api/hivv",           # honey + stats
        "/api/free",           # free-pool probing (~30 vendors)
        "/api/bridge",         # hive-to-hive
        # "/api/a2a" is NOT here: A4.8 — kept, same call as A4.7 (MCP).
        # Its auth is a Bearer key or the anonymous visitor tier, and every
        # task passes policy.gate. Pinned as KEPT below.
        "/api/github",         # contributor sync
        "/api/auth",           # createSession() needs a DB; bearer-only in M1 (C3)
        "/api/visitor",        # anonymous-visitor machinery
        # "/mcp" is deliberately NOT here: A4.7 decided Q4. MCP is kept —
        # its own auth (no key = visitor tier, key with no backend = 503)
        # plus policy.gate on every tool, on a loopback bind. See
        # PRIVATE_KEEP's comment. It is pinned as KEPT in the test below.
        "/veil",               # Easter egg — declined by the handler too
    ):
        assert never in drop, f"{never} must be classified DROP"


def test_the_doors_a_company_needs_are_kept():
    _keep, _drop, _neutral = load_lists()
    for must in (
        "/v1/chat/completions",
        "/v1/chat/stream",
        "/v1/models",
        "/api/chat",
        "/api/health",
        "/api/privacy",        # session B's posture doors (installer probes them)
        "/api/company",        # session B's manifest
        "/api/private",
        "/mcp",              # A4.7: Q4 decided — MCP works on a local-only node
        "/api/a2a",          # A4.8: same call — agents exchange tasks without hivv.org
        "/agent-card.json",  # discovery for the door we now keep
        "/api/memory",
        "/api/mind",
        "/api/match",
        "/api/files",
        "/api/eval",
        "/api/policy",
        "/api/scan",
        "/api/tools",
        "/api/capabilities",
        "/api/sandbox",        # local jailed exec — docker --network=none
        "/omni",               # the LOCAL inference engine
        "/api/system",         # local box telemetry
        "/api/tts",            # loopback voice proxy (127.0.0.1:3013)
    ):
        assert must in _keep, f"{must} must be classified KEEP"


def test_no_prefix_collisions_between_keep_and_drop():
    """A path must not be owned by both lists — classify() resolves KEEP
    first, which would silently mask a DROP entry."""
    keep, drop, _neutral = load_lists()
    # Exact duplicates:
    overlap = set(keep) & set(drop)
    assert not overlap, f"paths on BOTH lists: {sorted(overlap)}"
    # Prefix masking: a DROP entry that sits UNDER a KEEP prefix can never
    # win (e.g. keep '/api' + drop '/api/relay' would keep the relay door).
    for d in drop:
        dd = d.rstrip("/") or "/"
        for k in keep:
            kk = k.rstrip("/") or "/"
            if kk == "/":
                continue
            if dd == kk or dd.startswith(kk + "/"):
                raise AssertionError(
                    f"DROP {d} is masked by KEEP prefix {k} — the drop "
                    "entry can never take effect"
                )


def test_neutral_is_exact_only_and_never_a_prefix():
    """NEUTRAL entries are container mounts ('/api', '/v1'). If one were
    allowed as a PREFIX, classify() would stop at the container and never
    reach the real door's classification — and the runtime must never read
    them at all (isKeptPath is KEEP-only)."""
    keep, drop, neutral = load_lists()
    assert set(neutral) <= {"/api", "/v1"}, (
        f"NEUTRAL should only hold container mounts, got: {neutral}"
    )
    # No neutral entry may duplicate a real classification:
    assert not (set(neutral) & set(keep))
    assert not (set(neutral) & set(drop))


def test_auth_exemptions_are_posture_not_data():
    """The bearer-auth exempt list in server.js must stay liveness/posture
    only — a data door landing there would bypass auth entirely."""
    src = SERVER.read_text(encoding="utf-8")
    m = re.search(r"const AUTH_EXEMPT\s*=\s*\[([^\]]*)\]", src)
    assert m, "AUTH_EXEMPT not found — private auth middleware missing?"
    exempt = [p.strip().strip("'\"") for p in m.group(1).split(",") if p.strip()]
    assert exempt == ["/api/health", "/api/privacy", "/api/company"], (
        f"AUTH_EXEMPT changed: {exempt} — only liveness/posture doors may "
        "skip bearer auth; a data door here bypasses R3 entirely"
    )
    # C7.3: the PREFIX is a filter, classify() is the exemption. Prefix-only
    # matching served /api/privacy/audit (DATA - a behavioural log) tokenless,
    # because the prefix /api/privacy covers four doors of which one is data.
    # The check must consult plane.classify before skipping auth; without this
    # the list above is necessary but not sufficient.
    after = src[src.find("const AUTH_EXEMPT"):]
    window = after[:2000]
    assert "planeLib.classify" in window and "publicSafe" in window, (
        "AUTH_EXEMPT no longer consults plane.classify - the prefix match "
        "alone would exempt data-plane doors under /api/privacy and "
        "/api/company (C7.3: the prefix is a filter, classify is the exemption)"
    )


def test_gate_is_registered_before_the_api_mounts():
    """The gate must sit between express.static and the first API mount,
    or dropped doors would answer before it runs."""
    src = SERVER.read_text(encoding="utf-8")
    gate_at = src.find("disabled_in_private_mode")
    assert gate_at > 0, "route gate missing from server.js"
    static_at = src.find("express.static(")
    first_mount = src.find("app.use('/api/")
    assert static_at < gate_at, "gate must run AFTER static (files still serve)"
    assert gate_at < first_mount, (
        "gate must run BEFORE the first app.use('/api/…') mount, "
        "or /api/relay etc. would answer ahead of it"
    )


def test_bind_is_private_aware():
    """R2/D8: the listen line must consult privateMode, not hardcode 0.0.0.0,
    and assertSafeStartup must run BEFORE listen."""
    src = SERVER.read_text(encoding="utf-8")
    listen_at = src.find("app.listen(")
    assert listen_at > 0
    listen_line = src[listen_at : src.find("\n", listen_at)]
    assert "0.0.0.0" not in listen_line, (
        f"listen line hardcodes 0.0.0.0: {listen_line.strip()}"
    )
    assert "BIND" in listen_line or "HIVV_BIND" in listen_line, (
        f"listen line ignores HIVV_BIND: {listen_line.strip()}"
    )
    assert_at = src.find("assertSafeStartup()")
    assert 0 < assert_at < listen_at, "assertSafeStartup must run BEFORE listen"


def test_egress_guard_is_required_first():
    """P2: the guard must be installed before any other require, or a module
    loaded earlier could capture an unpatched reference."""
    src = SERVER.read_text(encoding="utf-8")
    guard_at = src.find("require('./lib/egress-guard')")
    assert guard_at > 0, "egress-guard not required in server.js"
    head = src[:guard_at]
    other_requires = [
        ln for ln in head.splitlines()
        if ln.startswith("const ") and "require(" in ln
    ]
    assert not other_requires, (
        "modules required BEFORE the egress guard: "
        + "; ".join(r[:60] for r in other_requires)
    )


def test_no_second_resolver_creates_a_split_brain():
    """D9: private-mode.js is the enforcement annex; privacy-mode.js (session
    B) is the policy resolver. Neither may re-implement the other's job —
    this pins that private-mode's isPrivate reads the env directly (no
    require of privacy-mode, no duplicated edition tables) and honors BOTH
    contracts (HIVV_PRIVATE=1 and HIVV_EDITION=company)."""
    src = (REPO / "api" / "lib" / "private-mode.js").read_text(encoding="utf-8")
    assert "require('./privacy-mode')" not in src, (
        "private-mode must not require privacy-mode (cycle risk; D9 keeps "
        "them decoupled until the merge)"
    )
    assert "HIVV_EDITION" in src and "HIVV_PRIVATE" in src, (
        "isPrivate must honor BOTH contracts (HIVV_PRIVATE=1 and "
        "HIVV_EDITION=company) — B's installer sets only the edition"
    )


if __name__ == "__main__":
    # Useful standalone: print the partition table.
    keep, drop, neutral = load_lists()
    routes = extract_routes(SERVER.read_text(encoding="utf-8"))
    rows = sorted({(r, classify(r, keep, drop, neutral)) for r in routes})
    for path, verdict in rows:
        print(f"{verdict:15} {path}")
    print(f"\n{len(rows)} routes · {sum(1 for _, v in rows if v == 'keep')} kept")
    rc = subprocess.run(
        ["python3", "-m", "pytest", str(__file__), "-q"], cwd=REPO
    ).returncode
    raise SystemExit(rc)
