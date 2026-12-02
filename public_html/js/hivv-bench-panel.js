// js/hivv-bench-panel.js — the Command Center's 🧪 BENCHMARKS view.
// Routes: api/routes/eval-routes.js · board: api/lib/model-board.js.
//
// WHAT THIS PANEL IS FOR: let a human pick a SUITE and a MODEL, run the
// cases, and see every verdict — the live half of the model quality
// benchmark. The other half is the ledger: a run recorded here becomes a
// row in hivv_eval_runs and therefore a number on /leaderboard/.
//
// THE LAWS this panel keeps:
//   * GRADING HAPPENS ON THE HUB. This page never scores anything — a
//     third copy of the graders (Python CLI, JS hub, JS page) would be a
//     spec nobody could keep honest. It renders what the hub returns.
//   * NULL IS NOT 0. A skipped case and an empty board render as an em
//     dash or a note, never a zero.
//   * CONSOLE LAW (PR #68): every door it fetches is public and answers an
//     anonymous caller. Nothing here can 401.
//   * Escaped before the DOM: suite names, model ids and detail strings
//     come from other people's machines.
//
// Loaded only by command-center.html; reuses that page's API and _hEsc.

(function () {
  'use strict';

  var _api = (typeof API !== 'undefined') ? API : '';

  function esc(s) {
    if (typeof _hEsc === 'function') return _hEsc(s);
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  function $(id) { return document.getElementById(id); }

  // em dash for "no data" — never a zero (the whole board's law).
  function dash(v) {
    return (v === null || v === undefined || v === '') ? '\u2014' : String(v);
  }
  function pct1(x) {
    if (x === null || x === undefined || !isFinite(x)) return '\u2014';
    return (Math.round(x * 1000) / 10) + '%';
  }

  var state = { suites: [], models: [], running: false };

  async function getJson(url) {
    try {
      var r = await fetch(url, { headers: { 'accept': 'application/json' } });
      if (!r.ok) return { __err: 'HTTP ' + r.status };
      return await r.json();
    } catch (e) {
      return { __err: String(e && e.message || e) };
    }
  }

  // ── dropdowns ────────────────────────────────────────────────────────────
  function fillSuites(list) {
    var sel = $('bn-suite');
    if (!sel) return;
    var cur = sel.value;
    sel.innerHTML = (list || []).map(function (s) {
      var tag = s.vision ? ' \u00b7 ' + s.vision + ' vision' : '';
      return '<option value="' + esc(s.name) + '" title="'
        + esc(s.description || '') + '">' + esc(s.name) + ' ('
        + esc(s.cases) + ' cases)' + esc(tag) + '</option>';
    }).join('');
    if (cur) sel.value = cur;
    var hint = $('bn-hint');
    if (hint) {
      hint.textContent = list && list.length
        ? 'the hub reads the committed spec from eval-suites/ — the page never invents cases'
        : 'no suites available on this gateway';
    }
  }

  function fillModels(models) {
    var sel = $('bn-model');
    if (!sel) return;
    var opts = ['<option value="">Auto \u2014 let the hive choose</option>'];
    (models || []).forEach(function (m) {
      var v = m.vision ? ' \ud83d\udd0d' : '';
      opts.push('<option value="' + esc(m.id) + '">' + esc(m.name || m.id)
        + v + '</option>');
    });
    sel.innerHTML = opts.join('');
  }

  // ── results ──────────────────────────────────────────────────────────────
  function renderResults(run) {
    var sum = $('bn-summary');
    var list = $('bn-results');
    if (!sum || !list) return;
    if (!run) { sum.style.display = 'none'; list.innerHTML = ''; return; }

    var s = run.summary || {};
    var rate = s.pass_rate === null || s.pass_rate === undefined
      ? '\u2014' : pct1(s.pass_rate);
    var skipped = s.skipped
      ? ' <span style="color:var(--warn)">\u00b7 ' + s.skipped
        + ' skipped (not asked, not failed)</span>'
      : '';
    sum.style.display = '';
    sum.innerHTML = '<div style="padding:9px 12px;border:1px solid var(--line);'
      + 'border-radius:9px;background:rgba(18,24,36,.6);font-size:.86rem">'
      + '<b>' + esc(run.suite) + '</b> \u00b7 '
      + '<b style="color:var(--accent)">' + esc(s.pass) + '/' + esc(s.total)
      + '</b> (' + esc(rate) + ')' + skipped
      + ' \u00b7 ' + esc(dash(s.avg_ms)) + ' ms avg'
      + (run.model ? ' \u00b7 pinned <b>' + esc(run.model) + '</b>'
                   : ' \u00b7 Auto route')
      + (run.recorded === false
          ? ' <span style="color:var(--warn)">\u00b7 not recorded</span>' : '')
      + (run.note ? '<div style="color:var(--text-dim);font-size:.75rem;margin-top:4px">'
        + esc(run.note) + '</div>' : '')
      + '</div>';

    list.innerHTML = (run.results || []).map(function (r) {
      var mark, colour;
      if (r.pass === null) { mark = '\u2298'; colour = 'var(--warn)'; }
      else if (r.pass) { mark = '\u2713'; colour = 'var(--accent)'; }
      else { mark = '\u2717'; colour = '#ff6b6b'; }
      return '<li style="display:grid;grid-template-columns:22px 1fr auto;'
        + 'gap:4px 10px;padding:6px 0;border-top:1px solid var(--line)">'
        + '<span style="color:' + colour + ';font-weight:800">' + mark + '</span>'
        + '<span style="font-size:.84rem;word-break:break-word">'
        +   esc(r.id)
        +   '<span style="display:block;color:var(--text-dim);font-size:.72rem">'
        +     esc(r.detail) + (r.answered_by ? ' \u00b7 ' + esc(r.answered_by) : '')
        +   '</span></span>'
        + '<span style="color:var(--text-dim);font-size:.75rem;white-space:nowrap">'
        +   esc(r.ms) + ' ms</span>'
        + '</li>';
    }).join('');
  }

  // ── the model board (the same nine cards /leaderboard/ shows) ───────────
  function cardHtml(c) {
    var body;
    if (c.rows && c.rows.length) {
      body = '<ul style="list-style:none;margin:0;padding:0">' + c.rows.map(function (r) {
        return '<li style="display:grid;grid-template-columns:22px 1fr auto;'
          + 'gap:2px 8px;padding:5px 0;border-top:1px solid var(--line)">'
          + '<span style="color:var(--text-dim);font-weight:800;text-align:center">'
          +   esc(r.rank) + '</span>'
          + '<span style="font-size:.83rem;word-break:break-word"><b>'
          +   esc(r.subject) + '</b>'
          +   '<span style="display:block;color:var(--text-dim);font-size:.71rem">'
          +     esc(r.detail) + '</span></span>'
          + '<span style="color:var(--accent);font-weight:700;font-size:.82rem">'
          +   esc(r.display) + '</span>'
          + '<span style="grid-column:2/4;color:var(--text-dim);font-size:.71rem">'
          +   esc(r.why) + '</span>'
          + '</li>';
      }).join('') + '</ul>';
    } else {
      body = '<div style="color:var(--warn);font-size:.78rem;background:rgba(255,159,67,.07);'
        + 'border:1px dashed rgba(255,159,67,.35);border-radius:8px;padding:7px 9px">'
        + esc(c.note || 'no data yet') + '</div>';
    }
    return '<section style="border:1px solid var(--line);border-radius:11px;'
      + 'padding:12px 13px 9px;background:rgba(18,24,36,.55);margin-bottom:10px"'
      + ' title="source: ' + esc(c.source) + '">'
      + '<h4 style="margin:0 0 2px;font-size:.92rem">' + esc(c.icon) + ' '
      +   esc(c.title) + '</h4>'
      + '<div style="color:var(--accent-2);font-size:.75rem;font-style:italic;margin-bottom:6px">'
      +   esc(c.question) + '</div>'
      + '<div style="color:var(--text-dim);font-size:.69rem;line-height:1.45;'
      + 'border-left:2px solid var(--line);padding-left:7px;margin-bottom:8px">'
      +   esc(c.method) + ' <span style="color:var(--accent-3)">\u00b7 '
      +   esc(c.source) + '</span></div>'
      + body + '</section>';
  }

  function renderBoard(data) {
    var el = $('bn-board');
    if (!el) return;
    var cats = (data && data.model_categories) || [];
    if (data && data.model_error) {
      el.innerHTML = '<div style="color:#ff6b6b;font-size:.82rem">the model board '
        + 'could not be assembled (' + esc(data.model_error) + ')</div>';
      return;
    }
    if (!cats.length) {
      el.innerHTML = '<div style="color:var(--text-dim);font-size:.82rem">'
        + 'this gateway does not publish a model board</div>';
      return;
    }
    el.innerHTML = cats.map(cardHtml).join('');
  }

  function renderRecent(runs) {
    var el = $('bn-recent');
    if (!el) return;
    if (!runs || !runs.length) {
      el.innerHTML = '<div style="color:var(--text-dim);font-size:.82rem">'
        + 'no runs recorded yet \u2014 run one above, or on a bee: '
        + '<code>hivv eval run --report</code></div>';
      return;
    }
    el.innerHTML = '<ul style="list-style:none;margin:0;padding:0">'
      + runs.slice(0, 12).map(function (r) {
        return '<li style="display:grid;grid-template-columns:1fr auto auto;'
          + 'gap:10px;padding:6px 0;border-top:1px solid var(--line);'
          + 'font-size:.8rem;align-items:baseline">'
          + '<span><b>' + esc(r.suite) + '</b>'
          +   (r.model ? ' \u00b7 ' + esc(r.model) : ' \u00b7 Auto')
          +   '<span style="display:block;color:var(--text-dim);font-size:.71rem">'
          +   esc(r.answered_by || r.route_mode || '') + '</span></span>'
          + '<span style="color:var(--accent);font-weight:700">'
          +   esc(r.pass_count) + '/' + esc(r.total_count)
          +   (r.skipped_count ? ' <span style="color:var(--warn)">\u00b7 '
                + esc(r.skipped_count) + ' skipped</span>' : '')
          + '</span>'
          + '<span style="color:var(--text-dim);font-size:.74rem;white-space:nowrap">'
          +   esc(r.created_at ? String(r.created_at).slice(0, 16).replace('T', ' ')
                : '') + '</span>'
          + '</li>';
      }).join('') + '</ul>';
  }

  // ── refresh ──────────────────────────────────────────────────────────────
  async function refreshBench() {
    var suites = await getJson(_api + '/api/eval/suites');
    var board = await getJson(_api + '/api/hive/ai-leaderboard');
    var runs = await getJson(_api + '/api/eval/runs?limit=12');
    var models = await getJson(_api + '/api/models');

    if (!suites.__err) {
      state.suites = suites.available || [];
      fillSuites(state.suites);
      var measured = suites.suites || [];
      setText('bn-runs', measured.reduce(function (n, s) {
        return n + (s.runs || 0); }, 0));
    } else {
      setText('bn-runs', '\u2014');
      setText('bn-models', '\u2014');
    }

    if (!models.__err) {
      state.models = (models.models || []).filter(function (m) { return m && m.id; });
      fillModels(state.models);
      setText('bn-suites', state.suites.length);
    } else {
      setText('bn-suites', state.suites.length || '\u2014');
    }

    renderBoard(board);
    renderRecent(runs.__err ? [] : runs.runs);
    // distinct MODELS the board actually ranks — read from the board's own
    // rows, because the suites door reports suites, not subjects (a count
    // taken from the wrong door reads 0 forever).
    setText('bn-models', uniqueSubjects((board.model_categories) || []));

    // TOP MODEL — read straight off the board's own m_overall row, which
    // is ranked by the hub (Wilson lower bound). This page never recomputes
    // a ranking and never regexes a display string: the row's subject and
    // display ARE the measurement.
    var overall = null;
    ((board && board.model_categories) || []).forEach(function (c) {
      if (c.key === 'm_overall' && c.rows && c.rows.length) overall = c.rows[0];
    });
    setText('bn-best', overall ? overall.subject : '\u2014');
    var sub = $('bn-best-sub');
    if (sub) {
      sub.textContent = overall
        ? overall.display + ' \u00b7 ' + overall.why
        : 'no benchmark run recorded yet';
    }
  }

  // Distinct subjects across every category of the model board. Reading
  // this off the BOARD (not the suites door) is the whole point: the suites
  // door reports suites, so a count taken from it is always 0.
  function uniqueSubjects(cats) {
    var seen = {};
    cats.forEach(function (c) {
      (c.rows || []).forEach(function (r) {
        if (r && r.subject) seen[r.subject] = 1;
      });
    });
    return Object.keys(seen).length;
  }

  function setText(id, v) {
    var el = $(id);
    if (el) el.textContent = v == null ? '\u2014' : String(v);
  }

  // ── run ──────────────────────────────────────────────────────────────────
  async function runBench() {
    if (state.running) return;
    var suiteSel = $('bn-suite');
    if (!suiteSel || !suiteSel.value) {
      renderResults({ error: 'pick a suite first' });
      return;
    }
    state.running = true;
    var btn = $('bn-go');
    if (btn) { btn.disabled = true; btn.textContent = '\u23f3 running\u2026'; }
    var list = $('bn-results');
    if (list) {
      list.innerHTML = '<li style="color:var(--text-dim);font-size:.82rem">'
        + 'running \u2026 the hub executes each case and grades it</li>';
    }
    try {
      var body = {
        suite: suiteSel.value,
        limit: Number(($('bn-limit') || {}).value) || 10,
        record: $('bn-record') ? $('bn-record').checked : false,
      };
      var m = $('bn-model');
      if (m && m.value) body.model = m.value;
      var r = await fetch(_api + '/api/eval/run', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      var j = await r.json().catch(function () { return null; });
      if (!r.ok) {
        renderResults({ error: (j && j.error) || ('HTTP ' + r.status) });
        if (list) {
          list.innerHTML = '<li style="color:#ff6b6b;font-size:.82rem">run failed: '
            + esc((j && j.error) || ('HTTP ' + r.status)) + '</li>';
        }
        return;
      }
      renderResults(j);
      // a recorded run changes the ledger — refresh the board with it
      if (j.recorded) refreshBench();
    } catch (e) {
      if (list) {
        list.innerHTML = '<li style="color:#ff6b6b;font-size:.82rem">run failed: '
          + esc(String(e && e.message || e)) + '</li>';
      }
    } finally {
      state.running = false;
      if (btn) { btn.disabled = false; btn.textContent = '\u25b6 Run'; }
    }
  }

  function wire() {
    var go = $('bn-go');
    if (go) go.addEventListener('click', runBench);
    var rf = $('bn-refresh');
    if (rf) rf.addEventListener('click', refreshBench);
  }

  // The view is in the DOM from page load, so wiring can happen now; the
  // data waits for refreshBench (the switcher calls it when the tab opens).
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', wire);
  } else {
    wire();
  }

  window.refreshBench = refreshBench;
  window.HIVVBench = { refresh: refreshBench, run: runBench, wire: wire };
})();
