"""tests/test_security_feed.py — "who is knocking", made visible.

WHY THIS EXISTS (found 2026-12-17, the same day as tests/test_live_security.py)
────────────────────────────────────────────────────────────────────────────
Everything /live/ could show about security was a SINCE-BOOT TOTAL. A number
like "28,669 requests" cannot tell you that someone is hammering /v1 RIGHT
NOW, and the events that matter most — the loop shield bouncing a peer, an MCP
handshake from an unknown host, an SSRF refusal, a policy DENY — existed only
as `console.log` lines that nobody reads.

Three laws are pinned here, because all three are easy to break silently:

  1. RATES, NOT TOTALS — the feed buckets per minute, so a panel can show a
     shape. A ring alone would still be "since the last restart".
  2. THE PUBLIC PROJECTION CARRIES NO ADDRESS — `/api/live/stream` has NO
     auth, so whatever rides the bus is world-readable. The ip lives behind
     the operator view, and it is dropped by REBUILDING the public row field
     by field, not by hoping a spread forgot it.
  3. THE FRAME MUST BE REGISTERED — a `security` event with no listener in
     `hivv-live-stream.js` is a frame the browser drops on the floor: the wire
     looks silent while the hub refuses things all day.

Everything runs with no database and no network (the feed is memory by
construction), so the whole file is hermetic.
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


def _node_available() -> tuple[bool, str]:
    if not shutil.which("node"):
        return False, "node is not on PATH"
    try:
        subprocess.run(
            ["node", "-e", "require.resolve('./lib/security-feed')"],
            cwd=str(API), capture_output=True, text=True, timeout=30, check=True,
        )
    except Exception as e:  # noqa: BLE001
        return False, f"api/lib is not require-able ({type(e).__name__})"
    return True, ""


# ── the hermetic probe ──────────────────────────────────────────────────────
# One process, real modules, no database, no gateway.
PROBE = r"""
const feed = require('./lib/security-feed');
const bus = require('./lib/live-bus');
const out = {};

// (1) a window of ordinary traffic, then a handful of refusals
for (let i = 0; i < 50; i++) {
  feed.record({ status: 200, endpoint: '/api/ordinary', ip: '203.0.113.4',
                method: 'POST', ms: 12, client: 'curl' });
}
for (let i = 0; i < 5; i++) {
  feed.record({ status: 403, endpoint: '/api/secret', ip: '198.51.100.9',
                method: 'GET', ms: 3, client: 'opencode' });
}

// (2) named notes — the sites that used to only console.log
feed.note('loop', { status: 409, ip: '192.0.2.7',
                    endpoint: '/api/bridge/requests',
                    class: 'loop_detected', detail: 'the origin hive is us' });
feed.note('bogus', { class: 'not-in-the-vocabulary' });   // must be dropped

// (3) everything the bus carries, captured from the real subscriber path
const seen = [];
bus.subscribe((e) => seen.push(e));
feed.record({ status: 429, endpoint: '/api/over', ip: '192.0.2.8' });
feed.note('ssrf', { class: 'ssrf_refused', detail: 'address is inside a private network' });

// (4) a smuggling attempt straight at the bus
bus.emitSecurity({ category: 'http', status: 401, endpoint: '/v1',
                   ip: '10.0.0.1', principal: 'user:1',
                   detail: 'because reasons',
                   class: 'A SENTENCE THAT IS DEFINITELY NOT A SLUG' });

out.series = feed.series(60);
out.series_len = out.series.length;
out.minute_is_whole = feed._minute(Date.now()) % feed.BUCKET_MS === 0;
out.pub = feed.snapshot({ view: 'public', windowMinutes: 60, limit: 40 });
out.op = feed.snapshot({ view: 'operator', windowMinutes: 60, limit: 40 });
out.stats = feed.stats();
out.seen = seen.slice(0, 20);   // captured BEFORE the flood, which emits 6000 more

// (5) the ring and the client map are BOUNDED under a flood — 6000 DISTINCT
// ips, so the ceiling and its eviction actually get exercised
for (let i = 0; i < 6000; i++) {
  feed.record({ status: 500, endpoint: '/api/flood',
                ip: '10.2.' + Math.floor(i / 250) + '.' + (i % 250) });
}
out.flood = feed.stats();
out.flood_pub = feed.snapshot({ view: 'public', limit: 5 });

process.stdout.write(JSON.stringify(out));
"""


@pytest.fixture(scope="module")
def probe() -> dict:
    ok, why = _node_available()
    if not ok:
        pytest.skip(f"security-feed probe unavailable: {why}")
    proc = subprocess.run(
        ["node", "-e", PROBE], cwd=str(API),
        capture_output=True, text=True, timeout=60,
    )
    if proc.returncode != 0 or not proc.stdout.strip():
        pytest.fail(f"probe failed rc={proc.returncode}: {proc.stderr[-2000:]}")
    return json.loads(proc.stdout)


def _walk_keys(node, path=""):
    if isinstance(node, dict):
        for k, v in node.items():
            yield path + "." + str(k)
            yield from _walk_keys(v, path + "." + str(k))
    elif isinstance(node, list):
        for i, v in enumerate(node[:80]):
            yield from _walk_keys(v, f"{path}[{i}]")


# ── 1. rates, not totals ───────────────────────────────────────────────────

def test_the_feed_buckets_by_whole_minutes(probe):
    assert probe["minute_is_whole"], "a bucket key must be a whole minute"
    assert probe["series_len"] == 60, "a 60-minute window must return 60 buckets"


def test_the_window_counts_requests_and_refusals_separately(probe):
    """A panel that shows ONE number cannot distinguish busy from attacked."""
    win = probe["pub"]
    total = sum(b["n"] for b in win["buckets"])
    notable = sum(b["notable"] for b in win["buckets"])
    assert total >= 55, f"expected the ordinary traffic in the window, got {total}"
    assert notable >= 5, f"the refusals must be visible, got {notable}"
    assert win["rate_per_min"] > 0
    assert win["notable_per_min"] > 0
    assert win["by_status"].get("403", 0) >= 5


def test_a_refusal_is_ringed_but_an_ordinary_request_is_not(probe):
    """6000 floods later the ring must still be bounded, and only the
    notable rows are in it."""
    st = probe["flood"]
    assert st["ring"] <= st["ring_max"], "the ring must be bounded"
    assert st["ring"] < 6000, "an OK response must not fill the ring"


def test_the_client_map_is_bounded_under_a_flood(probe):
    st = probe["flood"]
    assert st["clients"] <= 2000, "the per-ip map must have a ceiling"


def test_the_flood_still_counts_in_the_window(probe):
    """Bounding the RING must not lose the COUNT — that is the whole point of
    having buckets beside it."""
    win = probe["flood_pub"]
    assert sum(b["n"] for b in win["buckets"]) > 6000 - 100


# ── 2. the public projection carries no address ────────────────────────────

def test_the_public_window_has_no_ip_client_or_detail(probe):
    banned = {"ip", "client", "detail", "principal", "user_agent", "method"}
    found = [k for k in _walk_keys(probe["pub"])
             if k.rsplit(".", 1)[-1].lower() in banned]
    assert not found, "public window leaked: " + ", ".join(found)


def test_the_operator_window_has_them(probe):
    op = probe["op"]
    assert any(c.get("ip") for c in op.get("top_clients", [])), (
        "an operator must be able to see WHO is knocking")
    assert any(r.get("ip") for r in op.get("recent", []))
    assert any(n.get("ip") for n in op.get("notes", [])), (
        "named events (loop/mcp/ssrf/policy) must carry their ip for an operator")


def test_the_same_row_is_redacted_not_dropped(probe):
    """Public and operator describe the SAME events; only the fields differ."""
    pub_ids = [(r["at"], r.get("status"), r.get("endpoint")) for r in probe["pub"]["recent"]]
    op_ids = [(r["at"], r.get("status"), r.get("endpoint")) for r in probe["op"]["recent"]]
    assert pub_ids == op_ids, "the two projections must describe the same events"


# ── 3. the bus is public by construction ───────────────────────────────────

def test_the_security_frame_is_registered_with_the_client(probe=None):
    """A frame nobody subscribed to is a frame the browser drops: the wire
    would look silent while the hub refused things all day."""
    client = _read("public_html", "js", "hivv-live-stream.js")
    m = re.search(r"var KINDS = \[([^\]]*)\]", client)
    assert m, "the client must declare its subscribed kinds"
    kinds = {k.strip().strip("'\"") for k in m.group(1).split(",")}
    assert "security" in kinds, "the client must SUBSCRIBE to the security kind"


def test_the_wire_renders_a_security_line():
    page = _read("public_html", "live", "index.html")
    assert "ev.kind === 'security'" in page, "the wire must render the refusal"
    assert "ev.category" in page, "the payload field is category, not kind"


def test_the_bus_event_never_carries_an_address(probe):
    smuggled = [e for e in probe["seen"]
                if e.get("status") == 401 and e.get("endpoint") == "/v1"]
    assert smuggled, "the smuggling attempt must still reach the wire as a frame"
    ev = smuggled[0]
    for banned in ("ip", "principal", "detail", "user_agent", "message"):
        assert banned not in ev, f"the bus leaked {banned}"
    # a sentence is not a slug — `class` must have been dropped, not passed
    assert "class" not in ev or re.fullmatch(r"[a-z0-9_]{1,32}", ev["class"])


def test_the_frame_that_arrives_is_kind_security(probe):
    """THE COLLISION: `pub()` stamps the envelope with the event kind, so a
    payload key called `kind` overwrites it and the frame goes out as
    `event: policy` — where no listener is waiting."""
    kinds = {e.get("kind") for e in probe["seen"]}
    assert "security" in kinds, f"frames arrived as {kinds}, not as 'security'"
    cats = {e.get("category") for e in probe["seen"] if e.get("kind") == "security"}
    assert cats >= {"http", "ssrf"}, f"category must carry WHAT was refused: {cats}"


def test_the_client_only_publishes_allowlisted_primitives():
    """emitSecurity must take named fields — a caller that passes a whole
    object would put an ip on a public socket."""
    src = _read("api", "lib", "live-bus.js")
    body = src[src.index("function emitSecurity"):]
    body = body[:body.index("\n}")]
    for field in ("f.category", "f.status", "f.endpoint", "f.class", "f.verdict"):
        assert field in body, f"emitSecurity must read {field} by name"
    assert "Object.assign" not in body and "...f" not in body, (
        "the security event must never spread a caller's object onto the bus")


# ── 4. the named vocabulary ────────────────────────────────────────────────

def test_a_note_outside_the_vocabulary_is_dropped(probe):
    cats = {e.get("category") for e in probe["seen"]}
    assert "bogus" not in cats, "an unknown note kind must never reach the bus"
    notes = {n["kind"] for n in probe["op"].get("notes", [])}
    assert "bogus" not in notes, "an unknown note kind must never be stored"


def test_the_note_vocabulary_is_pinned():
    src = _read("api", "lib", "security-feed.js")
    m = re.search(r"const NOTE_KINDS = new Set\(\[([^\]]*)\]\)", src)
    assert m, "the note vocabulary must exist"
    kinds = {k.strip().strip("'\"") for k in m.group(1).split(",") if k.strip()}
    assert {"loop", "mcp", "ssrf", "policy", "rate_limit"} <= kinds, (
        "the sites that used to only log must be in the vocabulary")


def test_a_class_is_a_slug_never_a_sentence():
    """A free-form `class` on a PUBLIC socket is a pipe for text."""
    src = _read("api", "lib", "security-feed.js")
    assert re.search(r"\^\[a-z0-9_\]\{1,32\}\$", src), (
        "the slug pattern must be pinned — it is what stops prose crossing")


# ── 5. the sites that used to only log ─────────────────────────────────────

@pytest.mark.parametrize(
    "path, why",
    [
        ("api/routes/bridge-routes.js", "the loop shield"),
        ("api/routes/mcp-routes.js", "MCP handshakes"),
        ("api/lib/ssrf.js", "SSRF refusals"),
        ("api/lib/policy.js", "policy DENY"),
    ],
)
def test_the_site_that_used_to_only_log_now_notes(path, why):
    src = _read(*path.split("/"))
    assert "security-feed" in src and ".note(" in src, (
        f"{why} ({path}) must report to the feed, not only to the console")


def test_the_edge_is_the_only_http_write_path():
    """One hook, on the handler that already runs for every API response —
    a second middleware would be a second thing to forget."""
    edge = _read("api", "lib", "edge.js")
    assert "securityFeed.record(" in edge, "the edge must feed the window"
    others = []
    for p in (REPO / "api").rglob("*.js"):
        if p.name in ("edge.js", "security-feed.js") or "node_modules" in p.parts:
            continue
        if "securityFeed.record(" in p.read_text(encoding="utf-8", errors="ignore"):
            others.append(str(p.relative_to(REPO)))
    assert not others, "HTTP rows must only be written from the edge: " + ", ".join(others)


def test_the_edge_passes_the_address_only_to_the_feed():
    edge = _read("api", "lib", "edge.js")
    call = edge[edge.index("securityFeed.record("):]
    call = call[:call.index("});")]
    assert "ip: req.ip" in call, "the feed needs the caller to be useful"
    assert "errorLog.classifyClient" in call, "the client class is operator detail"


# ── 6. the door and the page ───────────────────────────────────────────────

def test_the_security_door_assembles_the_window_with_its_own_try():
    src = _read("api", "routes", "live-routes.js")
    door = src[src.index("router.get('/security'"):]
    i = door.index("securityFeed.snapshot(")
    before = door[:i]
    assert before.rfind("try {") > before.rfind("} catch"), (
        "the window must be wrapped like every other source — one dead source "
        "must not 500 the door")
    assert "view," in door[i:i + 160], "the projection must be passed through"
    assert "sources.window" in door


def test_the_page_never_asks_for_a_view_it_cannot_have():
    page = _read("public_html", "live", "index.html")
    assert "'/api/live/security'" in page
    assert not re.search(r"/api/live/security\?[^'\"]*view=", page), (
        "the page must get the projection it earns, never request one")


def test_the_sparkline_is_dom_built_and_never_random():
    """The CSP forbids a CDN chart library (that is why d3 and Chart.js live
    in public_html/lib/), and a measurement must not jitter."""
    page = _read("public_html", "live", "index.html")
    i = page.index("function _sparkline")
    body = page[i:i + 3000]
    assert "createElementNS" in body, "the sparkline must be built with the DOM"
    assert "Math.random" not in body, "a real bucket count must not be randomised"
    assert "buckets" in body, "it must plot the real buckets"
    assert "cdn." not in body.lower() and "http://" not in body, (
        "no external resource — the CSP would block it anyway")


def test_the_page_draws_from_the_window_not_from_a_total():
    page = _read("public_html", "live", "index.html")
    assert "s.window" in page, "the panel must read the windowed feed"
    assert "notable_per_min" in page, "a rate, not a cumulative count"
