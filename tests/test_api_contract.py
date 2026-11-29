#!/usr/bin/env python3
"""openapi.yaml PROMISES these endpoints — this proves they exist.

WHY THIS EXISTS
---------------------------------------------------------------------
A documented endpoint that is not registered is a PHANTOM: a client reads
the spec, calls the endpoint, and gets a 404. The failure lands on the
CONSUMER — a partner integrating against the doc — long after the commit
that removed the route, and nowhere near the person who can fix it.

Claim 5 of the architecture review asked for exactly this: a contract test
keeping openapi.yaml and the actual route handlers in sync as endpoints
evolve.

WHAT COUNTS AS REGISTERED (both are real, and a spec-only check misses half):
  * router files       router.get("/sub")  +  app.use("/mount", ThatRouter)
  * inline in server   app.get("/api/chat")  — 102 of them live here

WHAT IT DELIBERATELY DOES NOT DO: complain about routes that are registered
but undocumented. openapi.yaml is a curated PUBLIC surface, not an inventory —
half the routes are operator- or internal-only on purpose. Promising too much
is a bug; documenting too little is a choice.

Run:  python3 -m pytest tests/test_api_contract.py -q
"""

from __future__ import annotations

import re
from pathlib import Path

import pytest
import yaml

REPO = Path(__file__).resolve().parents[1]
SPEC = REPO / "public_html" / "openapi.yaml"
SERVER = REPO / "api" / "server.js"


def _norm(path: str) -> str:
    """Reduce a path to its SHAPE, so the two dialects compare.

    Three things make the same endpoint look different in a spec and in the
    code, and every one of them is a false phantom if compared raw:
      * {node_id} in the spec  vs  :nodeId in express   — dialect AND name
      * /api/agents/:nodeId    vs  /api/agents/:node_id — the NAME does not
        change the URL a client calls, only the placeholder it fills in
      * /api/chat vs /v1/chat/stream registered together in an ARRAY

    So: every parameter becomes the same token. What is compared is the
    shape of the path, which is the only thing a caller can observe.
    """
    p = re.sub(r"\{[^}]+\}", "*", path)
    p = re.sub(r":[A-Za-z_][A-Za-z0-9_]*", "*", p)
    return p.rstrip("/") or "/"


def _router_routes(mount: str, router_var: str, requires: dict) -> set:
    rel = requires.get(router_var)
    if not rel:
        return set()
    base = (REPO / "api") / rel[2:] if rel.startswith(".") else REPO / rel
    fp = next((c for c in (base.with_suffix(".js"), base) if c.exists()), None)
    if fp is None:
        return set()
    src = fp.read_text(encoding="utf-8", errors="replace")
    out = set()
    for m in re.finditer(r"router\.(?:get|post|put|delete|patch)\('([^']*)'", src):
        sub = m.group(1)
        full = (mount.rstrip("/") if sub == "/"
                else mount.rstrip("/") + "/" + sub.lstrip("/"))
        out.add(full)
    return out


def _registered_endpoints() -> set:
    """Every route the gateway actually serves: mounts + inline handlers."""
    srv = SERVER.read_text(encoding="utf-8", errors="replace")
    requires = dict(re.findall(r"const\s+(\w+)\s*=\s*require\('([^']+)'\)", srv))
    out = set()

    # (a) mounted routers
    for mount, var in re.findall(r"app\.use\('([^']+)',\s*(\w+)\)", srv):
        out |= _router_routes(mount, var, requires)

    # (b) inline handlers — the ones that never touch a router file.
    # app.post(['/api/chat', '/v1/chat/stream'], ...) takes an ARRAY, and a
    # regex that wants a quote right after the paren silently misses every
    # multi-path registration — which is how /api/chat looked like a phantom.
    for m in re.finditer(
            r"app\.(?:get|post|put|delete|patch)\(\s*(\[[^\]]*\]|'[^']+')", srv):
        raw = m.group(1)
        if raw.startswith("["):
            for p in re.findall(r"'([^']+)'", raw):
                out.add(p)
        else:
            out.add(raw.strip("'"))

    return out


@pytest.fixture(scope="module")
def spec():
    assert SPEC.exists(), f"{SPEC} is missing — the public contract is gone"
    data = yaml.safe_load(SPEC.read_text(encoding="utf-8"))
    assert isinstance(data, dict) and "paths" in data, "the spec has no paths"
    return data


def test_the_spec_parses_and_promises_something(spec):
    paths = spec.get("paths") or {}
    assert len(paths) >= 20, f"the spec documents only {len(paths)} paths"


def test_every_documented_endpoint_is_actually_registered(spec):
    """No phantoms. This is the whole test."""
    registered = {_norm(p) for p in _registered_endpoints()}
    documented = list((spec.get("paths") or {}).keys())
    assert documented, "the spec documents nothing — that is its own bug"

    phantoms = sorted(p for p in documented if _norm(p) not in registered)
    assert not phantoms, (
        "openapi.yaml promises endpoints that are not registered — a client "
        "following the spec gets a 404:\n  " + "\n  ".join(phantoms))


def test_the_checker_scans_both_halves(spec):
    """Guards the checker itself. A scanner that only read one half would
    report ~17 false phantoms (the inline handlers), and someone would 'fix'
    it by deleting real docs."""
    registered = _registered_endpoints()
    srv = SERVER.read_text(encoding="utf-8", errors="replace")
    inline = len(re.findall(r"app\.(?:get|post|put|delete|patch)\('", srv))
    mounted = len(re.findall(r"app\.use\('", srv))
    assert inline > 50, f"expected many inline handlers, found {inline}"
    assert mounted > 20, f"expected many mounts, found {mounted}"
    # /api/chat is inline; /api/proposals is a mounted router — both must
    # appear, or the scanner only sees one shape.
    assert "/api/chat" in registered, "the inline half stopped being scanned"
    assert any(p.startswith("/api/proposals") for p in registered), (
        "the mounted-router half stopped being scanned")
