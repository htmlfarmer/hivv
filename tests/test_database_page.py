"""Database page — the click law, pinned.

Live report (2026-11-30), four times over in the console:

    database.html:1 Uncaught SyntaxError: Unexpected end of input

The page rendered its table tiles as HTML strings and concatenated the
handler into the attribute:

    '<div ... onclick="' + (isProtected
        ? 'alert(\\"...\\")'
        : 'selectTable(\\"' + t.name + '\\")') + '">'

which reaches the browser as:

    <div ... onclick="selectTable("problems")">

The attribute value stops at the SECOND quote, so the code V8 actually
compiles is "selectTable(" with no closing paren — an unterminated call,
which is exactly "Unexpected end of input". Inline event handlers are
compiled with the PAGE as their source, which is why the console blames
database.html line 1 rather than the tile. The compile fails, so the tile
is inert: clicking a table did nothing. The browse-a-table feature was
dead, not merely noisy.

THE LAW: markup this page generates must hand the browser a handler it can
compile — or no inline handler at all, in which case one delegated listener
on the grid must still make the tiles click. Both halves are asserted below,
because "no onclick" alone would pass while the tiles did nothing again.
"""
import json
import re
import subprocess
import tempfile
from pathlib import Path

REPO = Path(__file__).resolve().parents[1]


def read(rel):
    return (REPO / rel).read_text(encoding="utf-8")


def inline_script():
    src = read("public_html/database.html")
    m = re.search(r"<script(?![^>]*src=)[^>]*>(.*?)</script>", src, re.S)
    assert m, "database.html lost its inline script"
    return m.group(1)


# The harness runs the PAGE'S OWN script against a stubbed DOM and reports
# what the browser would see: the markup it produced, whether every inline
# handler compiles, and whether a click on a tile still reaches selectTable.
HARNESS = r'''
const fs = require('fs');

let gridHTML = '';
const listeners = {};
const alerts = [];
const nameEl = { textContent: '' };
const limitEl = { value: '50' };
const tableData = { innerHTML: '' };
const grid = {
  set innerHTML(v) { gridHTML = v; },
  get innerHTML() { return gridHTML; },
  addEventListener(type, fn) { listeners[type] = fn; },
};
const byId = {
  'tables-grid': grid,
  'table-data': tableData,
  'current-table-name': nameEl,
  'limit-select': limitEl,
};
const document = { getElementById: id => byId[id] || null };
const fetch = async () => ({ json: async () => ({ tables: [
  { name: 'problems', row_count: 0 },
  { name: 'api_keys', row_count: 3 },
] }) });
const alert = msg => alerts.push(msg);
var __p;
'''


POSTAMBLE = r'''
__p = loadTables();

(async () => {
  await __p;
  await new Promise(r => setImmediate(r));

  // 1. every inline handler the page generated must compile
  const handlers = [];
  const re = /onclick="([^"]*)"/g;
  let m;
  while ((m = re.exec(gridHTML)) !== null) handlers.push(m[1]);
  const handlerErrors = [];
  for (const h of handlers) {
    try { new Function('event', h); }
    catch (e) { handlerErrors.push(h + '  ->  ' + e.message); }
  }

  // 2. the tiles must expose their data to a delegated listener
  const hasDataTable = /data-table="problems"/.test(gridHTML);

  // 3. and the listener must actually be wired
  const click = typeof listeners.click === 'function' ? listeners.click : null;

  const tiles = [];
  const tre = /data-table="([^"]*)"[^>]*data-protected="([^"]*)"/g;
  while ((m = tre.exec(gridHTML)) !== null) tiles.push({ name: m[1], prot: m[2] });

  let clickSetsName = null, clickAlerts = null;
  if (click && tiles.length) {
    const fire = tile => {
      nameEl.textContent = '';
      alerts.length = 0;
      click({
        target: {
          closest: () => ({
            hasAttribute: k => k === 'data-table',
            getAttribute: k => k === 'data-table' ? tile.name
              : (k === 'data-protected' ? tile.prot : null),
          }),
        },
      });
      return { name: nameEl.textContent, alerts: alerts.slice() };
    };
    const first = tiles.find(t => t.prot !== '1') || tiles[0];
    clickSetsName = fire(first).name;
    const prot = tiles.find(t => t.prot === '1');
    if (prot) clickAlerts = fire(prot).alerts;
  }

  console.log(JSON.stringify({
    handlers, handlerErrors, hasDataTable,
    hasClick: !!click, tiles, clickSetsName, clickAlerts,
  }));
})();
'''


def run_page():
    """Execute database.html's own script against a stub DOM; return its report."""
    js = HARNESS + inline_script() + POSTAMBLE
    # the SYSTEM temp dir, not a harness-private one: this file also runs on
    # the GitHub runners, where /tmp/opencode does not exist.
    with tempfile.NamedTemporaryFile("w", suffix=".js", delete=False) as fh:
        fh.write(js)
        path = fh.name
    out = subprocess.run(["node", path], cwd=REPO, capture_output=True,
                         text=True, timeout=60)
    Path(path).unlink(missing_ok=True)
    assert out.returncode == 0, "harness failed:\n%s\n%s" % (out.stdout, out.stderr)
    return json.loads(out.stdout.strip().splitlines()[-1])


# ── 1. THE HANDLER THE BROWSER COMPILES MUST COMPILE ───────────────────────

def test_generated_tiles_hand_the_browser_a_compilable_handler():
    """The reported bug: onclick="selectTable("problems")" leaves V8 with
    an unterminated call -> Unexpected end of input, database.html:1."""
    report = run_page()
    assert report["handlers"] or report["hasDataTable"], \
        "the page generated neither an inline handler nor data-table markup"
    assert report["handlerErrors"] == [], (
        "tiles whose handler the browser cannot compile (click does nothing):\n"
        + "\n".join(report["handlerErrors"])
    )


def test_no_handler_is_built_by_concatenating_quotes_into_an_attribute():
    """Static twin of the runtime law — the exact concat that broke it."""
    src = read("public_html/database.html")
    assert 'selectTable(\\"' not in src, \
        "database.html must not build a handler with escaped quotes inside a double-quoted attribute"
    assert 'alert(\\"' not in src, \
        "same pattern on the protected-tile branch"


# ── 2. REMOVING THE HANDLER MUST NOT REMOVE THE CLICK ──────────────────────

def test_grid_carries_one_delegated_click_listener():
    report = run_page()
    assert report["hasClick"], \
        "no click listener on #tables-grid — 'no onclick' with nothing behind it is the dead page again"
    assert report["hasDataTable"], "tiles no longer publish data-table"


def test_clicking_a_tile_still_selects_that_table():
    report = run_page()
    assert report["clickSetsName"] == "problems", (
        "clicking the problems tile did not select it: %r (tiles: %s)"
        % (report["clickSetsName"], report["tiles"])
    )


def test_protected_tile_still_explains_itself_instead_of_selecting():
    report = run_page()
    if report["clickAlerts"] is None:
        return  # no protected tile in the fixture — nothing to assert
    assert report["clickAlerts"], "the protected tile swallowed the click silently"
    assert "api_keys" in report["clickAlerts"][0]
    assert "blocked" in report["clickAlerts"][0]
