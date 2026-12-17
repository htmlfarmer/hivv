"""tests/test_live_security.py — the /live/ security view, and the request that
nobody was watching.

TWO BUGS, ONE PAGE (both found 2026-12-17 from a report that "today's request
is missing from /live/"):

  1. THE BYPASS WAS INVISIBLE. The OpenCode dial shim forwards each completion
     STRAIGHT TO THE BEE, so the router never ran: no provenance row, no live
     event, no "requests today". Seven real requests in one morning left the
     feed frozen on yesterday while the honest page said 0 today. The hub's
     only per-request signal about that traffic is POST /api/route/report —
     it now keeps the ledger (and is rate-limited, which it never was).
  2. NO SECURITY VIEW EXISTED. /live/ could not answer "who is knocking, what
     got rejected, what did the gate say".

Both are pinned here: the pytest gate is what deploy.sh runs, so these run
against a gateway that does NOT have the code yet — hence source-shape pins
plus one hermetic functional probe of the new door (no database, no network).
"""
from __future__ import annotations

import json
import re
import shutil
import subprocess
from pathlib import Path

import pytest

REPO = Path(__file__).resolve().parents[1]
API = REPO / "api"


def _read(*parts: str) -> str:
    return (REPO.joinpath(*parts)).read_text(encoding="utf-8")


# ── the hermetic probe ──────────────────────────────────────────────────────
# Mounts the REAL router in a tiny express app on a random loopback port. No
# database, no gateway, no network. Two deliberate seams:
#   * `x-test-ip` overrides req.ip, so the operator gate can be exercised from
#     a caller that is NOT loopback (on the box every caller is an operator and
#     the 403 branch would be unreachable).
#   * only ?view=public and the refused ?view=operator are asked, so the
#     handler never reaches require('../server') — loading that module here
#     would boot a second gateway.
PROBE = r"""
const express = require('express');
const router = require('./routes/live-routes');
const app = express();
app.use((req, _res, next) => {
  const fake = req.headers['x-test-ip'];
  if (fake) Object.defineProperty(req, 'ip', { value: fake, configurable: true });
  next();
});
app.use('/api/live', router);
const srv = app.listen(0, '127.0.0.1', async () => {
  const base = 'http://127.0.0.1:' + srv.address().port + '/api/live/security';
  const out = {};
  const get = async (q, headers) => {
    const key = q + ' ' + JSON.stringify(headers || {});
    try {
      const r = await fetch(base + q, { headers: headers || {} });
      out[key] = { status: r.status, body: await r.json() };
    } catch (e) { out[key] = { status: -1, error: String(e) }; }
  };
  await get('?view=public');
  await get('?view=operator', { 'x-test-ip': '203.0.113.9' });
  await get('?view=bogus');
  process.stdout.write(JSON.stringify(out));
  srv.close();
  setTimeout(() => process.exit(0), 50);
});
"""


def _probe_available() -> tuple[bool, str]:
    """The functional half needs node AND the gateway's own node_modules.

    A checkout without `npm install` cannot mount an express router — so the
    probe SKIPS there rather than turning the deploy gate red for a missing
    dev dependency (the same contract torch-only tests keep). The source-shape
    pins below still run everywhere; they are the ones that cannot skip."""
    if not shutil.which("node"):
        return False, "node is not on PATH"
    try:
        subprocess.run(
            ["node", "-e", "require.resolve('express')"],
            cwd=str(API), capture_output=True, text=True, timeout=30,
            check=True,
        )
    except Exception as e:  # noqa: BLE001 — any failure means "cannot mount"
        return False, f"express is not installed under api/ ({type(e).__name__})"
    return True, ""


@pytest.fixture(scope="module")
def probe() -> dict:
    ok, why = _probe_available()
    if not ok:
        pytest.skip(f"functional security probe unavailable: {why}")
    proc = subprocess.run(
        ["node", "-e", PROBE],
        cwd=str(API),
        capture_output=True,
        text=True,
        timeout=60,
    )
    if proc.returncode != 0 or not proc.stdout.strip():
        pytest.fail(f"probe failed rc={proc.returncode}: {proc.stderr[-2000:]}")
    return json.loads(proc.stdout)


def _body(probe: dict, key_prefix: str) -> dict:
    for k, v in probe.items():
        if k.startswith(key_prefix):
            return v
    raise AssertionError(f"no probe result for {key_prefix!r}: {list(probe)}")


# ── 1. the door exists, and is public by default ────────────────────────────

def test_the_security_door_exists_and_answers():
    src = _read("api", "routes", "live-routes.js")
    assert "router.get('/security'" in src, "the LIVE section owes a security door"


def test_a_public_caller_gets_the_public_projection_with_a_law(probe):
    """No ?view → the projection you are ALLOWED. Never 401, never 403."""
    got = _body(probe, "?view=public")
    assert got["status"] == 200, got
    b = got["body"]
    assert b["ok"] is True
    assert b["view"] == "public"
    assert b["operator"] is True      # loopback IS an operator…
    assert "counts and closed taxonomies" in b.get("law", ""), "the payload must say what it is"
    for field in ("http", "policy", "errors", "wire", "sources", "unavailable"):
        assert field in b, f"public projection is missing {field}"


def test_the_public_projection_carries_no_identifying_field(probe):
    """The law: counts and closed taxonomies — no ip, no principal, no message."""
    b = _body(probe, "?view=public")["body"]
    banned = {"ip", "ip_address", "ip_address_hash", "principal", "user_agent",
              "message", "prompt", "actor", "visitor", "session"}
    found = []

    def walk(node, path=""):
        if isinstance(node, dict):
            for k, v in node.items():
                if str(k).lower() in banned:
                    found.append(f"{path}.{k}")
                walk(v, f"{path}.{k}")
        elif isinstance(node, list):
            for i, v in enumerate(node[:50]):
                walk(v, path + "[" + str(i) + "]")

    walk(b)
    assert not found, "public security projection leaked: " + ", ".join(found)


def test_the_operator_view_is_refused_loudly_when_not_earned(probe):
    """A guessed ?view=operator gets 403 and NOTHING else — no counts, no
    hint that leaks what the detail would have been."""
    got = _body(probe, "?view=operator")
    assert got["status"] == 403, got
    body = got["body"]
    assert body.get("ok") is False
    assert "http" not in body and "audit" not in body and "guard" not in body


def test_an_unknown_view_is_a_400_not_a_silent_default(probe):
    assert _body(probe, "?view=bogus")["status"] == 400


def test_the_page_never_asks_for_a_view_it_cannot_have():
    """CONSOLE LAW (PR #68): a failing request that serves no purpose is
    noise, not graceful degradation. The page sends NO ?view — the door
    returns the best projection the caller already qualifies for — so it can
    never fire a request that can only 401/403 in a browser."""
    page = _read("public_html", "live", "index.html")
    assert "'/api/live/security'" in page, "the page must fetch the security door"
    assert not re.search(r"/api/live/security\?[^'\"]*view=", page), (
        "the page must not request a specific view — it gets the one it earns")


def test_the_security_panel_is_polled_on_a_cadence_it_declared():
    """One timer per bucket: the strip rides the page's existing 10s tick, it
    must not own a setInterval of its own."""
    page = _read("public_html", "live", "index.html")
    assert "renderSecurity();" in page
    assert "setInterval(" not in page, "the page must own no raw setInterval"
    assert "HIVVcadence.register" in page


# ── 2. per-source degradation ───────────────────────────────────────────────

def test_every_source_degrades_on_its_own_and_never_500s(probe):
    """The observatory law: one dead source is a `sources` entry and a null
    field, never a 500 and never an empty box."""
    b = _body(probe, "?view=public")["body"]
    assert b["ok"] is True
    # guard has no database in this probe → it must say so, not blow up
    assert b["sources"].get("guard") in ("guard", "unavailable")
    if b["sources"]["guard"] == "unavailable":
        assert b["guard"] is None
        assert b["unavailable"].get("guard"), "an unavailable source must carry a reason"
    # in-memory sources must be present with no database at all
    for name in ("http", "policy", "errors", "wire"):
        assert b["sources"].get(name) not in (None, "unavailable"), (
            f"{name} is in-process and must always answer")
    # the audit tail is operator-only, and the payload SAYS so
    assert b["unavailable"].get("audit") == "operator_only"
    assert "audit" not in b


def test_the_wire_block_counts_results_and_failures(probe):
    w = _body(probe, "?view=public")["body"]["wire"]
    assert set(w) >= {"window", "results", "failed", "by_error_class", "ring_max"}
    assert isinstance(w["by_error_class"], dict)
    assert w["window"] <= w["ring_max"]


def test_the_error_block_is_a_closed_taxonomy(probe):
    e = _body(probe, "?view=public")["body"]["errors"]
    assert set(e) >= {"window_ms", "total", "by_class", "buffer_size", "buffer_max"}
    assert isinstance(e["by_class"], dict)


# ── 3. the source shape (the gate cannot boot a gateway) ────────────────────

def test_every_public_block_is_wrapped_in_its_own_try():
    """Six sources, six independent try/catch blocks — one throw must not be
    able to take the whole door down."""
    src = _read("api", "routes", "live-routes.js")
    door = src[src.index("router.get('/security'"):]
    assert door.count("sources.") >= 6, "each source needs its own assignment"
    assert door.count("unavailable.") >= 6, "each source needs its own reason"
    # and the door itself never lets an error escape as a 500
    assert "res.status(500)" not in door, "the security door must degrade, never 500"


def test_the_operator_payload_is_assembled_only_for_an_operator():
    src = _read("api", "routes", "live-routes.js")
    assert "if (view === 'operator')" in src
    # every operator-only field sits behind that gate
    door = src[src.index("router.get('/security'"):]
    for field in ("payload.audit", "payload.recent_errors", "payload.guard.worst",
                  "payload.http.by_endpoint"):
        i = door.index(field)
        assert "if (view === 'operator')" in door[:i], f"{field} is not gated"


# ── 4. the bypassed request is finally recorded ─────────────────────────────

def test_the_dial_report_records_the_request_it_used_to_drop():
    src = _read("api", "routes", "dial-routes.js")
    report = src[src.index("router.post('/report'"):]
    assert "provenance.recordAsync(" in report, (
        "the shim's per-request report is the hub's ONLY signal about traffic "
        "that bypasses the router — without it /live/ shows yesterday")
    assert "hubServed" in report, "a hub-served request is already recorded — no double count"
    # the exclusion must sit BETWEEN the flag and the write
    flag = report.index("const hubServed")
    write = report.index("provenance.recordAsync(")
    gate = report.index("!hubServed")
    assert flag < gate < write, "the write must be gated on !hubServed"


def test_the_dial_report_is_rate_limited_like_the_dial_door():
    """/report was the ONE unauthenticated write on this router: no limiter at
    all, while /dial has had one since day one. It now writes a ledger row, so
    it needs the same 120/min/IP ceiling."""
    src = _read("api", "routes", "dial-routes.js")
    assert src.count("_rateLimited(") >= 2, "both /dial and /report must be limited"
    report = src[src.index("router.post('/report'"):]
    assert "_rateLimited(req.ip" in report
    assert "429" in report


def test_the_report_never_claims_a_request_the_hub_did_not_see():
    """transport 'hub' and 'local-key' must not become a second ledger row —
    the hub already wrote one when it served the request."""
    src = _read("api", "routes", "dial-routes.js")
    report = src[src.index("router.post('/report'"):]
    assert "'hub'" in report and "'local-key'" in report


def test_the_ledger_row_carries_no_prompt_and_no_tokens_we_never_measured():
    src = _read("api", "routes", "dial-routes.js")
    report = src[src.index("provenance.recordAsync("):]
    block = report[:report.index("});")]
    for banned in ("prompt", "messages", "content", "input_tokens", "output_tokens"):
        assert banned not in block, f"the dial report must not invent {banned}"
    assert "ip_address" in block, "the row should still say who called"


# ── 5. the public feed reads the ledger that sees everything ────────────────

def test_the_audit_tail_asks_for_columns_that_exist():
    """THE DEAD FEATURE THAT STILL RETURNED 200.

    The operator audit tail first selected `created_at`. hivv_audit's clock
    column is `ts`. The query threw, per-source degradation swallowed it into
    `unavailable.audit`, and the door stayed 200 — the degradation law held
    perfectly while the feature was simply DEAD, green panel over a broken
    feature. Found by reading the response, which is why the columns are now
    derived from the MIGRATION rather than asserted from memory: any future
    query against any table gets checked against the schema that defines it.
    """
    mig = _read("api", "migrations", "008_hivv_capabilities_policy.sql")
    i = mig.index("CREATE TABLE IF NOT EXISTS hivv_audit (")
    body = mig[i:mig.index(");", i)]
    cols = set()
    for raw in body.splitlines():
        line = raw.strip().rstrip(",")
        if not line or line.startswith(("CREATE TABLE", ")", "--")):
            continue
        first = line.split()[0].strip('"')
        if first.upper() in {"PRIMARY", "FOREIGN", "UNIQUE", "CONSTRAINT", "CHECK"}:
            continue
        cols.add(first)
    assert {"ts", "actor", "action", "verdict", "rule", "risk"} <= cols, (
        f"could not parse hivv_audit from its migration: {sorted(cols)}")

    src = _read("api", "routes", "live-routes.js")
    at = src.index("FROM hivv_audit")
    sel_at = src.rindex("SELECT", 0, at)
    picked = [t.strip() for t in src[sel_at:at].replace("SELECT", "", 1).split(",")]
    picked = [t for t in picked if t]
    assert picked, "the audit SELECT must name its columns explicitly"
    missing = [c for c in picked if c not in cols]
    assert not missing, (
        f"the audit tail selects columns hivv_audit does not have: {missing} "
        f"— the table has {sorted(cols)}")


def test_the_feed_and_the_counters_read_one_ledger():
    """The link between the two halves of this file — the same fix, seen from
    the page: /live/ must count today from the table it lists today from."""
    src = _read("api", "server.js")
    start = src.index("app.get('/api/public/activity'")
    activity = src[start:start + 6000]
    assert "FROM hivv_request_provenance" in activity
    assert "FROM usage_logs" not in activity[:activity.index("LIMIT 20")]
    status_start = src.index("app.get('/api/public/status'")
    status = src[status_start:status_start + 9000]
    assert "FROM hivv_request_provenance" in status
    assert "SUM(input_tokens + output_tokens)" in status
    assert "SUM(total_tokens)" not in status, (
        "provenance's total_tokens carries INPUT only — publishing it would "
        "under-report every token figure by the whole output side")
