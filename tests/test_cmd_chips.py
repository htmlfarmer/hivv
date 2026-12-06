"""The site-wide "suggest command" chips, and the WHEN law on /live/ and /nodes.

Three things are guarded here, all of them cross-file — which is exactly the
kind of thing no single unit test can see:

1. COMMAND DRIFT.  Every `data-hivv-cmd="hivv <verb> …"` written into any page
   must name a verb that exists in `hivv-cli.py`'s COMMANDS table. The chip's
   whole promise is "type this and you will see the same data"; a chip that
   suggests a command the CLI does not have is worse than no chip, because
   the reader tries it, it fails, and every other chip is now suspect.
   `api/tests/cmd-chip.test.js` pins the built-in ENDPOINTS table the same
   way — this file pins what the PAGES actually wrote.

2. DOOR RESOLUTION.  `data-hivv-cmd-for="/api/…"` must resolve through that
   same table. A chip that silently resolves to nothing hides itself (the
   component's law), but a page that *thinks* it is offering a command and
   is not is a page-level bug worth failing on loudly.

3. THE WHEN LAW.  `/live/` used to slice an ISO string to `HH:MM:SS`, so a
   request from three days ago wore a bare `03:12:44` and the whole feed read
   as "just now" — which is precisely the bug behind "the data looks old".
   The page must now carry a clock, stamp every panel with when it was
   measured, and date-and-age every row. `/nodes.html` must date its cards
   too, and must reach node details through a delegated listener rather than
   an inline handler (the database.html lesson).
"""

import re
from pathlib import Path

REPO = Path(__file__).resolve().parents[1]
PUBLIC = REPO / "public_html"

CHIP_RE = re.compile(r'data-hivv-cmd="([^"]*)"')
DOOR_RE = re.compile(r'data-hivv-cmd-for="([^"]*)"')
SCRIPT_OPEN = re.compile(r"<script\b", re.I)
SCRIPT_CLOSE = re.compile(r"</script\s*>", re.I)


def pages():
    return sorted(PUBLIC.rglob("*.html"))


def cli_commands() -> set:
    """The CLI's own vocabulary, read from its COMMANDS table."""
    src = (PUBLIC / "hivv-cli.py").read_text(encoding="utf-8", errors="replace")
    m = re.search(r"COMMANDS = _resolve_cmds\(\{(.*?)\n\}\)", src, re.S)
    assert m, "hivv-cli.py must expose a COMMANDS table"
    return set(re.findall(r'"([A-Za-z0-9 _-]+)"\s*:', m.group(1)))


def endpoints() -> list:
    """The chip component's door → command table, as (prefix, command)."""
    src = (PUBLIC / "js" / "hivv-cmd.js").read_text(encoding="utf-8", errors="replace")
    m = re.search(r"var ENDPOINTS = \[(.*?)\n  \];", src, re.S)
    assert m, "hivv-cmd.js must expose its ENDPOINTS table"
    return re.findall(r"\['([^']*)',\s*'([^']*)'", m.group(1))


def resolve(door: str):
    """Longest-prefix match, exactly as hivv-cmd.js does it."""
    best = None
    for prefix, cmd in endpoints():
        if door == prefix or door.startswith(prefix):
            if best is None or len(prefix) > len(best[0]):
                best = (prefix, cmd)
    return best[1] if best else None


def chips():
    for page in pages():
        text = page.read_text(encoding="utf-8", errors="replace")
        for m in CHIP_RE.finditer(text):
            yield page, m.group(1), m.start()


def test_every_suggested_command_exists_in_the_cli():
    have = cli_commands()
    bad = []
    for page, cmd, _pos in chips():
        words = cmd.split()
        if not words or words[0] != "hivv":
            bad.append((page, cmd, "does not start with `hivv`"))
            continue
        if len(words) < 2:
            bad.append((page, cmd, "no verb"))
            continue
        verb = " ".join(words[1:3]) if " ".join(words[1:3]) in have else words[1]
        if verb not in have:
            bad.append((page, cmd, f"verb `{verb}` is not a command"))
    assert not bad, "pages suggest commands the CLI does not have: " + "; ".join(
        f"{p.name}: {c} ({why})" for p, c, why in bad
    )


def test_a_chip_never_carries_a_double_quote():
    # an attribute value that ends early is the database.html bug
    for page, cmd, _pos in chips():
        assert '"' not in cmd, f"{page.name}: {cmd!r} would truncate the attribute"


def test_every_chip_parses_as_a_real_button():
    """A chip whose attribute is cut short still MATCHES the regex above —
    the parser is what notices. The database.html failure was exactly this:
    the value stopped at the second quote, and every tile after it was inert.
    """
    from html.parser import HTMLParser

    class Chips(HTMLParser):
        def __init__(self):
            super().__init__(convert_charrefs=True)
            self.found = []

        def handle_starttag(self, tag, attrs):
            a = dict(attrs)
            if "hivv-cmd-chip" in (a.get("class") or ""):
                self.found.append(a)

    bad = []
    for page in pages():
        text = page.read_text(encoding="utf-8", errors="replace")
        if "hivv-cmd-chip" not in text:
            continue
        p = Chips()
        p.feed(text)
        if not p.found:
            bad.append(f"{page.name}: the parser saw no chip at all")
            continue
        for a in p.found:
            if not (a.get("data-hivv-cmd") or a.get("data-hivv-cmd-for")):
                bad.append(f"{page.name}: a chip lost its command attribute")
            why = a.get("data-hivv-cmd-why")
            if why is not None and not why.strip():
                bad.append(f"{page.name}: an empty why")
    assert not bad, "; ".join(bad)


def test_every_door_the_pages_name_actually_resolves():
    bad = []
    for page in pages():
        text = page.read_text(encoding="utf-8", errors="replace")
        for m in DOOR_RE.finditer(text):
            door = m.group(1)
            if resolve(door) is None:
                # a bare chip element with no explicit command would hide
                # itself — that is the component's law, not a page bug —
                # but a door we claimed and cannot answer IS a page bug.
                tail = text[m.end():m.end() + 400]
                if 'data-hivv-cmd="' not in tail.split(">")[0]:
                    bad.append((page, door))
    assert not bad, "doors that resolve to no command: " + "; ".join(
        f"{p.name}: {d}" for p, d in bad
    )


def test_the_chip_component_makes_no_request():
    # the console law: a component on every page must never be able to 401
    for name in ("hivv-cmd.js", "hivv-drawer.js", "hivv-time.js"):
        src = (PUBLIC / "js" / name).read_text(encoding="utf-8", errors="replace")
        assert not re.search(r"\bfetch\s*\(", src), f"{name} must not fetch"
        assert "XMLHttpRequest" not in src, f"{name} must not XHR"


def test_a_page_that_uses_the_clock_loads_the_clock():
    for page in pages():
        text = page.read_text(encoding="utf-8", errors="replace")
        if "HIVVtime" in text:
            assert "/js/hivv-time.js" in text, f"{page.name} uses HIVVtime but never loads it"
        if "HIVVdrawer" in text:
            assert "/js/hivv-drawer.js" in text, f"{page.name} uses HIVVdrawer but never loads it"
        if "HIVVnodeDetail" in text:
            assert "/js/hivv-node-detail.js" in text, f"{page.name} uses HIVVnodeDetail but never loads it"
        if "hivv-cmd-chip" in text:
            assert "/js/hivv-cmd.js" in text, f"{page.name} renders chips but never loads the component"


def test_script_tags_stay_balanced_wherever_a_component_landed():
    for page in pages():
        text = page.read_text(encoding="utf-8", errors="replace")
        if "/js/hivv-cmd.js" not in text:
            continue
        assert len(SCRIPT_OPEN.findall(text)) == len(SCRIPT_CLOSE.findall(text)), (
            f"{page.name}: unbalanced <script> tags after adding hivv-cmd.js"
        )


# ── the WHEN law ──────────────────────────────────────────────────────────

def _live() -> str:
    return (PUBLIC / "live" / "index.html").read_text(encoding="utf-8", errors="replace")


def _nodes() -> str:
    return (PUBLIC / "nodes.html").read_text(encoding="utf-8", errors="replace")


def test_live_carries_a_clock():
    src = _live()
    assert 'id="clock-now"' in src, "the page must show what time it is now"
    assert 'id="clock-utc"' in src, "…and the UTC twin, so a reader can compare"
    assert "name: 'live-clock'" in src, "the clock rides the cadence, not a raw timer"
    assert "setInterval(tick" not in src, "the page owns no raw timer for tick"


def test_live_stamps_every_panel_with_when_it_was_measured():
    src = _live()
    for panel in ("asof-mood", "asof-req", "asof-bees", "asof-bridge",
                  "asof-wire", "asof-activity"):
        assert f'id="{panel}"' in src, f"panel {panel} has no measured-at stamp"
    assert "function setAsof" in src
    # an age that is never refreshed is an age that starts lying
    assert "function refreshAges" in src


def test_live_dates_and_ages_every_row():
    src = _live()
    # the old code: (x.ts||'').slice(11,19) — a bare clock, no date, no age
    assert ".slice(11,19)" not in src, "a bare HH:MM:SS is exactly the bug"
    assert "toISOString().slice(11, 19)" not in src, "same bug on the wire"
    assert "T.stampAgo(" in src, "rows must carry date + time + age"
    assert "div.textContent = t +" in src, "wire lines stay text, never markup"
    assert "wire.innerHTML" not in src, "the wire must never set innerHTML"


def test_live_rows_are_clickable_and_open_the_drawer():
    src = _live()
    assert "openEvent(" in src, "a wire line must open its own record"
    assert "openActivity(" in src, "an activity row must open its own record"
    assert "HIVVdrawer.open(" in src, "…through the shared drawer"
    assert "addEventListener('click'" in src, "one delegated listener, never an inline one"


def test_nodes_reaches_a_detail_view_without_an_inline_handler():
    src = _nodes()
    assert 'data-node-id=' in src, "a card must carry the bee it describes"
    assert "HIVVnodeDetail.open(" in src, "clicking must open the detail drawer"
    assert "nodes-grid').addEventListener('click'" in src, "one delegated listener"
    assert 'onclick="' not in src, "inline handlers are the database.html bug"
    assert "setInterval(loadNodes" not in src, "the roster rides the cadence"
    assert "name: 'nodes-roster'" in src
    assert 'id="asof-nodes"' in src, "the roster says when it was measured"
    assert "data-hb=" in src, "each card carries its own heartbeat to date against"


def test_both_pages_load_the_shared_components():
    for text in (_live(), _nodes()):
        for script in ("/js/hivv-time.js", "/js/hivv-cmd.js",
                       "/js/hivv-drawer.js", "/js/hivv-node-detail.js"):
            assert script in text, f"missing {script}"
