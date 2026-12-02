// js/hivv-tools-panel.js — the Command Center's 🧰 TOOLKIT view.
// Door: GET /api/tools/usage · catalog source: api/lib/toolkit.js.
//
// WHAT THIS PANEL IS FOR: one place that answers "what tools can the hive
// actually use, and how much are they being used?" — the catalog alone is
// a wish list; the usage alone is a mystery. Both, side by side.
//
// THE LAWS:
//   * TWO TRUTHS, NEVER MERGED. calls (telemetry, since gateway start)
//     and requests (provenance, over N days) are different windows and are
//     always labelled as such. A number without its window is a rumour.
//   * NULL IS NOT 0. No database -> requests is null and renders as "no
//     durable history", not as zero calls.
//   * CONSOLE LAW: /api/tools/usage is public and answers an anonymous
//     caller. Nothing here can 401.
//   * Escaped before the DOM: descriptions and capability keys come from
//     the codebase, but escape anyway — one unescaped quote in an attribute
//     is the database.html lesson.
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
  function setText(id, v) {
    var el = $(id);
    if (el) el.textContent = (v === null || v === undefined) ? '\u2014' : String(v);
  }

  // Verdict colour: allow green · ask amber · deny red. Same language the
  // policy gate speaks, so a row here matches what 'hivv cap list' prints.
  var VERDICT = { allow: '#00ff88', ask: '#ffd93d', deny: '#ff6b6b' };

  function verdictChip(v) {
    var colour = VERDICT[String(v || '').toLowerCase()] || 'var(--text-dim)';
    return '<span style="color:' + colour + ';font-weight:700;font-size:.74rem">'
      + esc((v || 'unknown').toUpperCase()) + '</span>';
  }

  // Usage cell: the two windows, each labelled, each honest about absence.
  function usageCell(t) {
    var parts = [];
    if (t.calls) {
      var total = (t.calls.ok || 0) + (t.calls.error || 0);
      var err = t.calls.error || 0;
      parts.push('<b style="color:var(--accent)">' + total + '</b> call'
        + (total === 1 ? '' : 's')
        + (err ? ' <span style="color:#ff6b6b">(' + err + ' err)</span>' : '')
        + '<span style="display:block;color:var(--text-dim);font-size:.68rem">'
        + 'this boot</span>');
    } else {
      parts.push('<span style="color:var(--text-dim)">no counter</span>');
    }
    if (t.requests) {
      var rt = t.requests.requests, rok = t.requests.ok || 0;
      parts.push('<b style="color:var(--accent-2)">' + rt + '</b> req'
        + '<span style="display:block;color:var(--text-dim);font-size:.68rem">'
        + rok + ' ok \u00b7 30d</span>');
    } else {
      // null is NO DATA — a database-free gateway must not print 0 here.
      // When the hub knows WHY it is absent it says so; a bare "no history"
      // over a broken query would be a bug dressed as missing infrastructure.
      parts.push('<span style="color:var(--text-dim)">'
        + esc((window.__tlNote) || 'no durable history') + '</span>');
    }
    return '<span style="display:flex;flex-direction:column;gap:3px">'
      + parts.join('') + '</span>';
  }

  function rowHtml(t) {
    var runs = (t.runs_on || []).join(' \u00b7 ');
    return '<tr style="border-top:1px solid var(--line)">'
      + '<td style="padding:8px 6px;vertical-align:top">'
      +   '<b style="font-size:.86rem">' + esc(t.name) + '</b>'
      +   (t.aliases && t.aliases.length
            ? '<span style="display:block;color:var(--text-dim);font-size:.69rem">'
              + esc(t.aliases.join(', ')) + '</span>' : '')
      +   '<span style="display:block;color:var(--text-dim);font-size:.73rem;'
      +   'line-height:1.45;margin-top:3px;max-width:52ch">'
      +   esc(t.description) + '</span>'
      + '</td>'
      + '<td style="padding:8px 6px;vertical-align:top;white-space:nowrap">'
      +   '<span style="font-size:.76rem;color:var(--accent-3)">'
      +   esc(t.capability) + '</span>'
      +   '<span style="display:block;color:var(--text-dim);font-size:.69rem">'
      +   esc(t.tier) + ' \u00b7 ' + esc(runs) + '</span>'
      + '</td>'
      + '<td style="padding:8px 6px;vertical-align:top;white-space:nowrap">'
      +   verdictChip(t.default_verdict)
      +   (t.advertised === false
            ? '<span style="display:block;color:var(--text-dim);font-size:.68rem">not advertised</span>'
            : '')
      + '</td>'
      + '<td style="padding:8px 6px;vertical-align:top">' + usageCell(t) + '</td>'
      + '</tr>';
  }

  function render(data) {
    var el = $('tl-list');
    if (!el) return;
    if (!data || data.__err || !data.tools) {
      el.innerHTML = '<div style="color:#ff6b6b;font-size:.82rem">the toolkit '
        + 'could not be loaded (' + esc((data && data.__err) || 'no data')
        + ') \u2014 refresh to retry</div>';
      return;
    }

    // Why the durable window is absent, if the hub knows. Stored for the
    // per-row fallback so a broken query never masquerades as "no history".
    window.__tlNote = (data.window && data.window.requests_note)
      || 'no durable history';

    setText('tl-total', data.total);
    var adv = data.tools.filter(function (t) { return t.advertised !== false; });
    setText('tl-advertised', adv.length);
    var allow = data.tools.filter(function (t) {
      return String(t.default_verdict).toLowerCase() === 'allow'; });
    setText('tl-allow', allow.length);

    var bootCalls = 0, anyCalls = false;
    data.tools.forEach(function (t) {
      if (t.calls) {
        anyCalls = true;
        bootCalls += (t.calls.ok || 0) + (t.calls.error || 0);
      }
    });
    setText('tl-calls', anyCalls ? bootCalls : '\u2014');
    var sub = $('tl-calls-sub');
    if (sub) {
      sub.textContent = data.window && data.window.calls
        ? data.window.calls
        : 'telemetry unavailable on this gateway';
    }

    el.innerHTML = '<table style="width:100%;border-collapse:collapse">'
      + '<thead><tr style="text-align:left;color:var(--text-dim);font-size:.7rem;'
      +   'text-transform:uppercase;letter-spacing:.06em">'
      + '<th style="padding:4px 6px">Tool</th>'
      + '<th style="padding:4px 6px">Capability</th>'
      + '<th style="padding:4px 6px">Verdict</th>'
      + '<th style="padding:4px 6px">Usage</th>'
      + '</tr></thead><tbody>'
      + data.tools.map(rowHtml).join('')
      + '</tbody></table>'
      + '<div style="color:var(--text-dim);font-size:.72rem;margin-top:9px;'
      +   'line-height:1.5">Usage windows: <b>calls</b> = '
      +   esc((data.window && data.window.calls) || 'unavailable')
      +   ' \u00b7 <b>req</b> = '
      +   esc((data.window && data.window.requests) || window.__tlNote)
      +   '. Sources: ' + esc((data.sources && data.sources.catalog) || '')
      +   ' \u00b7 ' + esc((data.sources && data.sources.calls) || '—')
      +   ' \u00b7 ' + esc((data.sources && data.sources.requests) || '—')
      +   '</div>';
  }

  async function refreshTools() {
    var url = _api + '/api/tools/usage?days=30';
    var data;
    try {
      var r = await fetch(url, { headers: { 'accept': 'application/json' } });
      if (!r.ok) throw new Error('HTTP ' + r.status);
      data = await r.json();
    } catch (e) {
      data = { __err: String(e && e.message || e) };
    }
    render(data);
  }

  function wire() {
    var rf = $('tl-refresh');
    if (rf) rf.addEventListener('click', refreshTools);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', wire);
  } else {
    wire();
  }

  window.refreshTools = refreshTools;
  window.HIVVTools = { refresh: refreshTools, wire: wire };
})();
