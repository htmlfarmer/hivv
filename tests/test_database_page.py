"""Database page — the click law, and the zero law, pinned.

Live report (2026-11-30), four times over in the console:

    database.html:1 Uncaught SyntaxError: Unexpected end of input

The page rendered its table tiles as HTML strings and concatenated the
handler into the attribute, which reached the browser as:

    <div ... onclick="selectTable("problems")">

The attribute value stops at the SECOND quote, so the code V8 actually
compiles is an unterminated "selectTable(" — "Unexpected end of input".
Inline event handlers are compiled with the PAGE as their source, which is
why the console blames database.html line 1 rather than the tile. The
compile fails, so the tile is inert: clicking a table did nothing. The
browse-a-table feature was dead, not merely noisy.

THE CLICK LAW: markup this page generates must hand the browser a handler
it can compile — or no inline handler at all, in which case one delegated
listener on the grid must still make the tiles click. Both halves are
asserted, because "no onclick" alone would pass while the tiles did nothing
again.

THE ZERO LAW (found the same day, by a human reading the page): five public
tables holding 8, 7, 10, 2 and 8 rows all displayed **0**, because the page
rendered pg_stat_user_tables.n_live_tup — a VACUUM/ANALYZE estimate that had
never been refreshed for those never-maintained tables — as if it were a
count. A measurement we did not take must render as an em dash, never as 0.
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

function mkEl(init) {
  const o = {
    style: {}, textContent: '', innerHTML: '', value: '',
    addEventListener(type, fn) { listeners[this._id + ':' + type] = fn; },
    querySelector() { return null; },
    _id: 'el',
  };
  if (init) Object.assign(o, init);
  return o;
}

const nameEl = mkEl();
const limitEl = mkEl({ value: '50' });
const tableData = mkEl();
// starts hidden exactly like the real markup, so cardShown proves renderAnalysis ran
const analysisCard = mkEl({ _id: 'analysis-card', style: { display: 'none' } });
const analysisMeasured = mkEl({ _id: 'analysis-measured' });
const analysisSummary = mkEl({ _id: 'analysis-summary' });
const analysisTables = mkEl({ _id: 'analysis-tables' });

const grid = {
  style: {},
  set innerHTML(v) { gridHTML = v; },
  get innerHTML() { return gridHTML; },
  addEventListener(type, fn) { listeners['grid:' + type] = fn; },
  querySelector() { return null; },
};

const byId = {
  'tables-grid': grid,
  'table-data': tableData,
  'current-table-name': nameEl,
  'limit-select': limitEl,
  'analysis-card': analysisCard,
  'analysis-measured': analysisMeasured,
  'analysis-summary': analysisSummary,
  'analysis-tables': analysisTables,
};
const document = { getElementById: id => byId[id] || null };

// The shape /api/database/analysis really returns, including a table whose
// row count was NEVER measured — the zero law's fixture.
const FIXTURE = {
  ok: true,
  measured_at: '2026-11-30T23:00:00.000Z',
  database: {
    name: 'hivv', version: 'PostgreSQL 15.18', size_bytes: 138412032,
    tables_public: 3, tables_all: 94,
  },
  hidden: { tables: 91, note: 'never listed' },
  tables: [
    {
      name: 'problems', description: 'Community problem board',
      rows: { value: 8, kind: 'exact', stats_stale: false,
              reason: 'measured with count(*)' },
      sizes: { heap_bytes: 32768, index_bytes: 8192, total_bytes: 40960 },
      stats: { n_live_tup: 0, n_dead_tup: 0, seq_scan: 4, idx_scan: 9,
               n_tup_ins: 8, n_tup_upd: 0, n_tup_del: 0,
               last_analyze: null, last_autoanalyze: null,
               last_vacuum: null, last_autovacuum: null },
      columns: [
        { name: 'id', type: 'integer', nullable: false,
          default: "nextval('problems_id_seq'::regclass)", pk: true },
        { name: 'title', type: 'text', nullable: false, default: null, pk: false },
      ],
      primary_key: ['id'],
      indexes: [{ name: 'problems_pkey', bytes: 8192,
                  definition: 'CREATE UNIQUE INDEX problems_pkey ON public.problems USING btree (id)' }],
      freshness: { column: 'created_at', min_at: '2026-07-22 11:29:24',
                   max_at: '2026-08-23 21:36:00', max_age_days: 99 },
      health: [{ code: 'never_analyzed', level: 'warn',
                 message: 'never analyzed' }],
    },
    {
      name: 'api_keys', description: 'kept private',
      rows: { value: 3, kind: 'exact', stats_stale: false, reason: 'measured with count(*)' },
      sizes: { heap_bytes: 8192, index_bytes: 0, total_bytes: 8192 },
      stats: { n_live_tup: 3, n_dead_tup: 0, seq_scan: 0, idx_scan: 0,
               n_tup_ins: 3, n_tup_upd: 0, n_tup_del: 0,
               last_analyze: null, last_autoanalyze: '2026-11-01 00:00:00',
               last_vacuum: null, last_autovacuum: null },
      columns: [{ name: 'id', type: 'integer', nullable: false, default: null, pk: true }],
      primary_key: ['id'],
      indexes: [],
      freshness: null,
      health: [{ code: 'healthy', level: 'ok', message: 'no problems detected' }],
    },
    {
      name: 'ghost', description: 'never measured',
      rows: { value: null, kind: null, stats_stale: true,
              reason: 'never analyzed - unknown, NOT zero' },
      sizes: { heap_bytes: null, index_bytes: null, total_bytes: null },
      stats: { n_live_tup: null, n_dead_tup: null, seq_scan: null, idx_scan: null,
               n_tup_ins: null, n_tup_upd: null, n_tup_del: null,
               last_analyze: null, last_autoanalyze: null,
               last_vacuum: null, last_autovacuum: null },
      columns: [],
      primary_key: [],
      indexes: [],
      freshness: null,
      health: [{ code: 'rows_unknown', level: 'warn', message: 'not measured' }],
    },
  ],
};

const fetch = async () => ({ json: async () => FIXTURE });
const alert = msg => alerts.push(msg);
var __p;
'''


POSTAMBLE = r'''
__p = loadAnalysis();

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

  // 3. and the listener must actually be wired (grid AND analysis)
  const click = typeof listeners['grid:click'] === 'function' ? listeners['grid:click'] : null;
  const analysisClick =
    typeof listeners['analysis-tables:click'] === 'function'
      ? listeners['analysis-tables:click'] : null;

  const tiles = [];
  const tre = /data-table="([^"]*)"[^>]*data-protected="([^"]*)"/g;
  while ((m = tre.exec(gridHTML)) !== null) tiles.push({ name: m[1], prot: m[2] });

  // 4. THE ZERO LAW: what did the never-measured table actually print?
  let ghostValue = null;
  const gh = gridHTML.match(
    /data-table="ghost"[\s\S]*?<div class="stat-value"[^>]*>([\s\S]*?)<\/div>/);
  if (gh) ghostValue = gh[1].trim();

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

  // 5. did the analysis section render at all?
  const analysisHTML = analysisTables.innerHTML;
  const summaryHTML = analysisSummary.innerHTML;

  console.log(JSON.stringify({
    handlers, handlerErrors, hasDataTable,
    hasClick: !!click, hasAnalysisClick: !!analysisClick,
    tiles, ghostValue, clickSetsName, clickAlerts,
    analysisRendered: analysisHTML.indexOf('problems') !== -1,
    summaryRendered: summaryHTML.indexOf('public tables') !== -1,
    measuredShown: analysisMeasured.textContent,
    cardShown: analysisCard.style.display !== 'none',
    analysisHasDash: analysisHTML.indexOf('—') !== -1,
    analysisHasIndex: analysisHTML.indexOf('problems_pkey') !== -1,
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


def test_analysis_section_carries_its_own_delegated_listener():
    """The analysis rows expand on click — same law, second surface."""
    report = run_page()
    assert report["hasAnalysisClick"], \
        "no click listener on #analysis-tables — the expandable rows would be dead buttons"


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


# ── 3. THE ZERO LAW — the reason this file exists twice over ───────────────

def test_a_row_count_that_was_never_measured_renders_an_em_dash_not_zero():
    """The live bug: problems/tasks/contributions/votes/problem_activity held
    8, 7, 10, 2 and 8 rows and the page showed 0 on all five, because it
    printed the planner estimate for tables that had never been analyzed."""
    report = run_page()
    assert report["ghostValue"] is not None, \
        "the never-measured fixture table did not render at all"
    assert report["ghostValue"] == "—", (
        "an unmeasured row count printed %r — it must be an em dash, never 0"
        % report["ghostValue"]
    )


def test_the_analysis_section_actually_renders():
    report = run_page()
    assert report["analysisRendered"], "the analysis table list is empty"
    assert report["summaryRendered"], "the analysis summary boxes are missing"
    assert report["cardShown"], "the analysis card stayed hidden"
    assert "UTC" in report["measuredShown"], \
        "the page must say WHEN it was measured"
    assert report["analysisHasDash"], \
        "missing statistics must print an em dash in the detail panel"
    assert report["analysisHasIndex"], \
        "the index list did not render"
