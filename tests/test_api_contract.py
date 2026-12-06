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

TWO half-drifts are checked, because each is a phantom in its own way:
  * PATH   — documented but unregistered => 404 (the original test)
  * VERB   — documented GET on a POST-only route => 405, and a client
             that reads "GET /x" never thinks to try POST (the method
             test; a wrong verb is a promise broken just as loudly)

WHAT COUNTS AS REGISTERED (both are real, and a spec-only check misses half):
  * router files       router.get("/sub")  +  app.use("/mount", ThatRouter)
  * inline in server   app.get("/api/chat")  — 102 of them live here
  * INLINE require     app.use('/api/github', require('./routes/x'))
                       — the mount regex that wanted an identifier used to
                       walk right past these two (server.js:749, :4118),
                       leaving /api/tile/* and /api/github/* outside the
                       contract entirely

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

VERBS = ("GET", "POST", "PUT", "DELETE", "PATCH")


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


def _routes_of_file(mount: str, rel: str) -> set:
    """(METHOD, full path) pairs one router file registers under `mount`."""
    base = (REPO / "api") / rel[2:] if rel.startswith(".") else REPO / rel
    fp = next((c for c in (base.with_suffix(".js"), base) if c.exists()), None)
    if fp is None:
        return set()
    src = fp.read_text(encoding="utf-8", errors="replace")
    out = set()
    for m in re.finditer(
            r"router\.(get|post|put|delete|patch)\('([^']*)'", src):
        method, sub = m.group(1).upper(), m.group(2)
        full = (mount.rstrip("/") if sub == "/"
                else mount.rstrip("/") + "/" + sub.lstrip("/"))
        out.add((method, full))
    return out


def _router_routes(mount: str, router_var: str, requires: dict) -> set:
    rel = requires.get(router_var)
    if not rel:
        return set()
    return _routes_of_file(mount, rel)


def _registered_endpoints() -> set:
    """Every (METHOD, path) the gateway actually serves."""
    srv = SERVER.read_text(encoding="utf-8", errors="replace")
    requires = dict(re.findall(r"const\s+(\w+)\s*=\s*require\('([^']+)'\)", srv))
    out = set()

    # (a) mounted routers behind a const
    for mount, var in re.findall(r"app\.use\('([^']+)',\s*(\w+)\)", srv):
        out |= _router_routes(mount, var, requires)

    # (a2) mounted routers required INLINE: app.use('/api', require('./x'))
    # The (a) regex wants an identifier, so these two mounts (server.js:749
    # and :4118) were invisible — any future doc entry for /api/tile/* or
    # /api/github/* would have been reported as a false phantom.
    for mount, rel in re.findall(
            r"app\.use\('([^']+)',\s*require\('([^']+)'\)\)", srv):
        out |= _routes_of_file(mount, rel)

    # (b) inline handlers — the ones that never touch a router file.
    out |= _inline_handlers(srv)

    # (c) DELEGATED registrations: require('./lib/x').register(app, ...) —
    # the module receives `app` and registers on it (api/lib/responses-door.js
    # for /v1/responses). A scanner that only reads server.js calls every
    # such path a phantom — found live when the responses surface shipped
    # (56e4135): openapi.yaml documented it, the door was registered, and
    # this test still said 404.
    for rel in re.findall(r"require\('([^']+)'\)\.register\(\s*app", srv):
        mod = SERVER.parent / rel
        if mod.suffix == "":
            mod = mod.with_suffix(".js")   # require() omits the extension
        if mod.exists():
            out |= _inline_handlers(
                mod.read_text(encoding="utf-8", errors="replace"))

    return out


def _inline_handlers(src: str) -> set:
    """(METHOD, path) for every app.<verb>(...) handler in SRC.

    app.post(['/api/chat', '/v1/chat/stream'], ...) takes an ARRAY, and a
    regex that wants a quote right after the paren silently misses every
    multi-path registration — which is how /api/chat looked like a phantom.
    """
    out = set()
    for m in re.finditer(
            r"app\.(get|post|put|delete|patch)\(\s*(\[[^\]]*\]|'[^']+')",
            src):
        method = m.group(1).upper()
        raw = m.group(2)
        if raw.startswith("["):
            for p in re.findall(r"'([^']+)'", raw):
                out.add((method, p))
        else:
            out.add((method, raw.strip("'")))
    return out


@pytest.fixture(scope="module")
def spec():
    assert SPEC.exists(), f"{SPEC} is missing — the public contract is gone"
    data = yaml.safe_load(SPEC.read_text(encoding="utf-8"))
    assert isinstance(data, dict) and "paths" in data, "the spec has no paths"
    return data


def _spec_methods(item) -> set:
    """The verbs a path-item promises (ignoring `parameters` & prose keys)."""
    if not isinstance(item, dict):
        return set()
    # k.upper() BOTH ways: 'get' in ("GET", ...) is False, and a silently
    # empty verb set makes this whole test vacuous (caught by mutation).
    return {k.upper() for k in item if k.upper() in VERBS}


def test_the_spec_parses_and_promises_something(spec):
    paths = spec.get("paths") or {}
    assert len(paths) >= 20, f"the spec documents only {len(paths)} paths"


def test_every_documented_endpoint_is_actually_registered(spec):
    """No phantoms. This is the whole test."""
    registered = {_norm(p) for _m, p in _registered_endpoints()}
    documented = list((spec.get("paths") or {}).keys())
    assert documented, "the spec documents nothing — that is its own bug"

    phantoms = sorted(p for p in documented if _norm(p) not in registered)
    assert not phantoms, (
        "openapi.yaml promises endpoints that are not registered — a client "
        "following the spec gets a 404:\n  " + "\n  ".join(phantoms))


def test_every_documented_method_is_the_method_the_code_registers(spec):
    """A wrong VERB is a phantom at the verb level.

    The spec says `get: ...` on a route the gateway only registers as POST:
    the client sends GET, gets 405, and — unlike a 404 — never suspects the
    documentation is what lied. Path-only checking waves this through.
    """
    by_path: dict = {}
    for method, path in _registered_endpoints():
        by_path.setdefault(_norm(path), set()).add(method)

    wrong = []
    for path, item in (spec.get("paths") or {}).items():
        for method in sorted(_spec_methods(item)):
            if method not in by_path.get(_norm(path), set()):
                wrong.append(f"{method} {path}")
    assert not wrong, (
        "openapi.yaml documents methods the gateway does not register "
        "(405 for any client that trusts the doc):\n  " + "\n  ".join(wrong))


def test_api_html_inventory_paths_all_resolve():
    """The SECOND inventory: api.html hand-lists its endpoints as
    <span class="endpoint-path"> with curl examples — 15 of them, zero
    test coverage before this. All 15 resolved today; this is what keeps
    it that way when a route moves."""
    page = REPO / "public_html" / "api.html"
    assert page.exists(), "api.html is gone — the public API page"
    spans = re.findall(
        r'<span class="endpoint-path">([^<]+)</span>',
        page.read_text(encoding="utf-8", errors="replace"))
    assert spans, "the endpoint-path inventory vanished from api.html"
    registered = {_norm(p) for _m, p in _registered_endpoints()}
    missing = sorted({s.strip() for s in spans
                      if _norm(s.strip()) not in registered})
    assert not missing, (
        "api.html promises endpoints that are not registered:\n  "
        + "\n  ".join(missing))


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
    assert ("POST", "/api/chat") in registered, (
        "the inline half stopped being scanned")
    assert any(p.startswith("/api/proposals") for _m, p in registered), (
        "the mounted-router half stopped being scanned")
    # and the INLINE-require mounts (server.js:749, :4118) must be seen too
    assert any(p.startswith("/api/github") for _m, p in registered), (
        "the inline require() mounts stopped being scanned — /api/tile/* "
        "and /api/github/* are outside the contract again")
