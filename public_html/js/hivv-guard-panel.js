// js/hivv-guard-panel.js — the Command Center's 🛡️ HIVV-GUARD view.
// Plan: HIVV_GUARD_PLAN.md · routes: api/routes/guard-routes.js.
//
// THE LAW rides in the footer from the API's own `law` string: trust is
// intelligence, never authorization — the policy gate is the only door.
// Nothing in this panel grants, approves or consumes a permission, and a
// null trust always renders as "unproven" (no data is NOT zero).
//
// AUTH — the exact idiom every other view on the page uses: a plain
// same-origin fetch, so the admin session cookie rides along (and localhost
// counts as operator). There is no control-token handling anywhere in
// command-center.html, so none is invented here. The refresh asks
// /overview?view=public FIRST (it answers every caller and carries an
// `operator` flag), and only fires the gated overview when that flag says
// it will open — a request that can only 401 is console noise, never
// graceful degradation (console law, PR #68). Non-operators get PUBLIC
// mode: bands + counts, no node ids, the per-signal log and dismiss
// buttons hidden, and a quiet sticky note "operator view — run from the
// hub host for detail".
//
// Loaded only by command-center.html; reuses that page's `API` and `_hEsc`.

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

  // Severity colours — hex so they can carry an alpha suffix. Same palette
  // the CLI paints guard signals with: critical red · high yellow ·
  // medium blue · low green (hivv-cli.py _sev_color).
  var SEV = { critical: '#ff4757', high: '#ffd93d', medium: '#00f0ff', low: '#00ff88' };
  var SEV_RANK = { critical: 4, high: 3, medium: 2, low: 1 };
  // Bands mirror guard.js's SQL: ≥90 excellent · ≥70 good · ≥40 shaky ·
  // else suspect · NULL unproven.
  var BANDS = [
    { key: 'excellent', label: 'excellent ≥90', color: '#00ff88' },
    { key: 'good',      label: 'good 70–89',    color: '#00f0ff' },
    { key: 'shaky',     label: 'shaky 40–69',   color: '#ffd93d' },
    { key: 'suspect',   label: 'suspect <40',   color: '#ff4757' },
    { key: 'unproven',  label: 'unproven',      color: '#64748b' }
  ];

  var _mode = 'operator';   // 'public' after a 401 — aggregates only
  var _noteTimer = null;

  // ── fetch with 401 awareness (fetchJSON swallows the status; this must not) ──
  async function gFetch(url) {
    try {
      var r = await fetch(_api + url);
      if (r.status === 401) return { _unauthorized: true };
      return await r.json();
    } catch (e) { return null; }
  }

  // ── the quiet status line: sticky = the mode note; transient messages
  //    (dismiss confirmations/errors) fade back to it ──
  function _modeNote() {
    return _mode === 'public' ? 'operator view — run from the hub host for detail' : '';
  }
  function _setNote(msg, color, sticky) {
    var el = $('gd-note');
    if (!el) return;
    if (_noteTimer) { clearTimeout(_noteTimer); _noteTimer = null; }
    el.textContent = msg || '';
    el.style.color = color || 'var(--text-dim)';
    if (msg && !sticky) {
      _noteTimer = setTimeout(function () { _setNote(_modeNote(), null, true); }, 9000);
    }
  }

  // ── trust bands bar + legend + band metrics ──
  function _renderBands(bands) {
    bands = bands || {};
    var total = 0;
    BANDS.forEach(function (b) { total += Number(bands[b.key]) || 0; });

    var bar = $('gd-bar');
    if (bar) {
      if (!total) {
        bar.innerHTML = '<span style="padding:0 10px;font-size:.72rem;color:var(--text-dim);line-height:26px">no trust rows yet — the sweep mints them from hub-observed truth</span>';
      } else {
        bar.innerHTML = BANDS.map(function (b) {
          var n = Number(bands[b.key]) || 0;
          if (!n) return '';
          var pct = (n / total * 100).toFixed(2);
          var fg = b.key === 'unproven' ? '#e2e8f0' : '#0a0a0f';
          return '<div class="gd-seg" style="width:' + pct + '%;background:' + b.color + ';color:' + fg +
            '" title="' + esc(b.label) + ': ' + n + '">' + n + '</div>';
        }).join('');
      }
    }

    var legend = $('gd-legend');
    if (legend) {
      legend.innerHTML = BANDS.map(function (b) {
        var n = Number(bands[b.key]) || 0;
        return '<span><span class="gd-dot" style="background:' + b.color + '"></span>' +
          esc(b.label) + ' <b style="color:' + b.color + '">' + n + '</b></span>';
      }).join('');
    }

    var tot = $('gd-band-total');
    if (tot) tot.textContent = total + ' bee' + (total === 1 ? '' : 's');
    var bc = $('gd-bees-count');
    if (bc) bc.textContent = total;
  }

  // ── active-signal chips: one per kind, coloured by its worst severity ──
  function _renderChips(rows) {
    var el = $('gd-chips');
    if (!el) return;
    rows = rows || [];
    if (!rows.length) {
      el.innerHTML = '<span class="gd-note">no active signals — the hive is behaving 🐝</span>';
    } else {
      var byKind = {};
      rows.forEach(function (r) {
        var k = String(r.kind || '?');
        if (!byKind[k]) byKind[k] = { n: 0, sev: 'low' };
        byKind[k].n += Number(r.n) || 0;
        var s = String(r.severity || 'low').toLowerCase();
        if ((SEV_RANK[s] || 0) > (SEV_RANK[byKind[k].sev] || 0)) byKind[k].sev = s;
      });
      var chips = Object.keys(byKind).map(function (k) {
        return { kind: k, n: byKind[k].n, sev: byKind[k].sev };
      }).sort(function (a, b) {
        return (SEV_RANK[b.sev] || 0) - (SEV_RANK[a.sev] || 0) || b.n - a.n;
      });
      el.innerHTML = chips.map(function (c) {
        var col = SEV[c.sev] || '#00f0ff';
        return '<span class="tag" style="background:' + col + '26;color:' + col +
          '" title="' + esc(c.sev) + '">' + esc(c.kind) + ' ×' + c.n + '</span>';
      }).join('');
    }
    var sc = $('gd-sig-count');
    if (sc) {
      var sum = 0;
      rows.forEach(function (r) { sum += Number(r.n) || 0; });
      sc.textContent = sum;
    }
  }

  function _renderLaw(law) {
    var el = $('gd-law');
    if (el && law) el.textContent = '⚖️ ' + law;
  }

  // ── the per-signal log (operator only) ──
  function _sigRow(s) {
    var col = SEV[String(s.severity || '').toLowerCase()] || '#00f0ff';
    var prov = String(s.provenance || '');
    var provTag = prov === 'hub-observed' ? 'tag-green' : 'tag-orange';
    var provTitle = prov === 'hub-observed'
      ? 'the hub measured it — receipts, perf rows, counter diffs'
      : 'the node reported it — weaker evidence';
    var when = s.detected_at ? new Date(s.detected_at) : null;
    var whenTxt = (when && !isNaN(when))
      ? esc(when.toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }))
      : esc(String(s.detected_at || '?'));
    var score = (typeof s.score === 'number') ? s.score.toFixed(2) : '–';
    var sid = Number(s.id);
    var dismissBtn = isFinite(sid)
      ? '<button class="btn btn-outline" style="padding:3px 10px;color:var(--red);border-color:var(--red)" onclick="HIVVGuard.dismiss(' + sid + ', this)">✓ dismiss</button>'
      : '';
    return '<tr id="gd-sig-' + (isFinite(sid) ? sid : 'x') + '">' +
      '<td><span class="tag" style="background:' + col + '26;color:' + col + '">' + esc(s.severity || '?') + '</span>' +
        '<div style="font-size:.62rem;color:var(--text-dim);font-family:var(--mono)">score ' + score + '</div></td>' +
      '<td style="font-family:var(--mono);font-size:.72rem">' + esc(s.kind || '?') + '</td>' +
      '<td style="font-weight:600">' + esc(s.node_id || '?') + '</td>' +
      '<td><span class="tag ' + provTag + '" title="' + esc(provTitle) + '">' + esc(prov || '?') + '</span></td>' +
      '<td style="font-size:.74rem" title="' + esc(JSON.stringify(s.evidence || {})) + '">' + esc(s.summary || '') + '</td>' +
      '<td style="font-size:.7rem;color:var(--text-dim);white-space:nowrap" title="' + esc(s.detected_at || '') + '">' + whenTxt + '</td>' +
      '<td style="white-space:nowrap">' + dismissBtn + '</td>' +
      '</tr>';
  }

  function _renderSignals(signals) {
    var el = $('gd-signals');
    if (!el) return;
    signals = signals || [];
    if (!signals.length) {
      el.innerHTML = '<div style="padding:20px;text-align:center;color:var(--text-dim)">no active signals — the hive is behaving 🐝</div>';
      return;
    }
    signals.sort(function (a, b) {
      return (SEV_RANK[String(b.severity || '').toLowerCase()] || 0) -
             (SEV_RANK[String(a.severity || '').toLowerCase()] || 0) ||
             String(b.detected_at || '').localeCompare(String(a.detected_at || ''));
    });
    el.innerHTML = '<table class="data-table"><thead><tr><th>Severity</th><th>Kind</th><th>Bee</th>' +
      '<th>Evidence</th><th>Summary</th><th>Detected</th><th></th></tr></thead><tbody>' +
      signals.map(_sigRow).join('') + '</tbody></table>';
  }

  // ── worst bees (operator only) — null trust is "unproven", never 0 ──
  function _renderWorst(worst) {
    var panel = $('gd-worst-panel'), el = $('gd-worst');
    if (!el || !panel) return;
    worst = worst || [];
    panel.style.display = '';
    if (!worst.length) {
      el.innerHTML = '<div style="padding:16px;text-align:center;color:var(--text-dim)">no trust rows yet — the sweep mints them from hub-observed truth</div>';
      return;
    }
    el.innerHTML = '<table class="data-table"><thead><tr><th>Bee</th><th>Trust</th><th>Worst kind</th>' +
      '<th>Active signals</th><th>Swept</th></tr></thead><tbody>' +
      worst.map(function (w) {
        var trust;
        if (w.trust == null) {
          trust = '<span class="gd-unproven">unproven</span>';
        } else {
          var t = Math.round(Number(w.trust));
          var tc = t >= 90 ? '#00ff88' : t >= 70 ? '#00f0ff' : t >= 40 ? '#ffd93d' : '#ff4757';
          trust = '<b style="color:' + tc + ';font-family:var(--mono)">' + t + '</b>';
        }
        return '<tr><td style="font-weight:600">' + esc(w.node_id || '?') + '</td>' +
          '<td>' + trust + '</td>' +
          '<td style="font-family:var(--mono);font-size:.72rem">' +
            (w.worst_kind ? esc(w.worst_kind) : '<span style="color:var(--text-dim)">—</span>') + '</td>' +
          '<td>' + (Number(w.active_signals) || 0) + '</td>' +
          '<td style="font-size:.7rem;color:var(--text-dim)">' + esc(String(w.updated_at || '').slice(5, 16)) + '</td>' +
          '</tr>';
      }).join('') + '</tbody></table>';
  }

  // ── operator-only metrics from the overview's worst[] ──
  function _renderOperatorMetrics(worst) {
    worst = worst || [];
    var weakest = null;
    worst.forEach(function (w) {
      if (w.trust != null && (weakest === null || Number(w.trust) < Number(weakest.trust))) weakest = w;
    });
    var wt = $('gd-worst-trust'), ws = $('gd-worst-sub');
    if (wt) {
      if (weakest) {
        var t = Math.round(Number(weakest.trust));
        wt.textContent = t;
        wt.style.color = t >= 90 ? 'var(--green)' : t >= 70 ? 'var(--blue)' : t >= 40 ? 'var(--yellow)' : 'var(--red)';
        if (ws) ws.textContent = (weakest.node_id || '') + (weakest.worst_kind ? ' · ' + weakest.worst_kind : '');
      } else {
        wt.textContent = worst.length ? 'unproven' : '—';
        wt.style.color = 'var(--text-dim)';
        if (ws) ws.textContent = worst.length ? 'no trusted row yet' : 'no trust rows yet';
      }
    }
  }

  function _renderHubObserved(signals) {
    var ho = $('gd-hub-obs');
    if (!ho) return;
    var hubN = 0;
    (signals || []).forEach(function (s) { if (String(s.provenance) === 'hub-observed') hubN++; });
    ho.textContent = hubN;
  }

  // ── PUBLIC mode: aggregates only — no node ids, no dismiss ──
  function _publicDetail() {
    var panel = $('gd-worst-panel');
    if (panel) panel.style.display = 'none';
    var sig = $('gd-signals');
    if (sig) sig.innerHTML = '<div style="padding:20px;text-align:center;color:var(--text-dim)">per-signal detail (bee names · dismiss) needs the operator view</div>';
    var wt = $('gd-worst-trust');
    if (wt) { wt.textContent = '—'; wt.style.color = 'var(--text-dim)'; }
    var ws = $('gd-worst-sub');
    if (ws) ws.textContent = 'operator view only';
    var ho = $('gd-hub-obs');
    if (ho) ho.textContent = '—';
  }

  // ── dismiss a false positive (operator only): POST, then re-render ──
  async function dismiss(id, btn) {
    if (btn) { btn.disabled = true; btn.textContent = '…'; }
    var d = null, status = 0;
    try {
      var r = await fetch(_api + '/api/guard/signals/' + encodeURIComponent(id) + '/dismiss', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}'
      });
      status = r.status;
      d = await r.json().catch(function () { return null; });
    } catch (e) {
      d = { error: e.message };
    }
    if (status === 200 && d && d.ok) {
      try { await refreshGuard(); } catch (e) { /* the row is gone either way */ }
      _setNote('✓ signal #' + id + ' dismissed — trust recovers on the next sweep', 'var(--green)', false);
      return;
    }
    if (status === 401) {
      _setNote('dismiss needs the operator view — run from the hub host for detail', null, true);
    } else {
      _setNote('dismiss failed' + (status ? ' (' + status + ')' : '') +
        (d && d.error ? ': ' + d.error : ''), 'var(--red)', false);
    }
    if (btn) { btn.disabled = false; btn.textContent = '✓ dismiss'; }
  }

  // ── the refresh: PUBLIC door first (it answers everyone and carries
  //    `operator`), the gated door only when it will actually open ──
  //    The old probe-operator-first order fired a 401 on every refresh in
  //    every non-operator browser: a failing request that serves no purpose
  //    is noise, not graceful degradation (console law, PR #68).
  async function refreshGuard() {
    var pub = await gFetch('/api/guard/overview?view=public');

    if (pub && pub.ok && pub.operator) {
      // The public door just proved we ARE an operator — ask for the picture.
      var ov = await gFetch('/api/guard/overview');
      if (ov && ov.ok && !ov._unauthorized) {
        _mode = 'operator';
        _renderBands(ov.bands);
        _renderChips(ov.active_signals);
        _renderLaw(ov.law);
        _renderOperatorMetrics(ov.worst);

        var sg = await gFetch('/api/guard/signals?state=active&limit=50');
        if (sg && sg.ok && !sg._unauthorized) {
          _renderSignals(sg.signals || []);
          _renderHubObserved(sg.signals);
          _renderWorst(ov.worst || []);
          _setNote('', null, true);
        } else if (sg && sg._unauthorized) {
          // session expired between the two calls — degrade like a 401
          _publicDetail();
          _setNote('operator view — run from the hub host for detail', null, true);
        } else {
          _renderWorst(ov.worst || []);
          _setNote('signal log unreachable — worst bees still shown', 'var(--orange)', true);
        }
        return;
      }
      // Flag said yes but the gated door still refused (session expired
      // between the calls) — render the public data we already hold.
      _mode = 'public';
      _renderBands(pub.bands);
      _renderChips(pub.active_signals);
      _renderLaw(pub.law);
      _publicDetail();
      _setNote('operator view — run from the hub host for detail', null, true);
      return;
    }

    // Public aggregates — the path every visitor gets, no 401 ever fired.
    if (pub && pub.ok) {
      _mode = 'public';
      _renderBands(pub.bands);
      _renderChips(pub.active_signals);
      _renderLaw(pub.law);
      _publicDetail();
      _setNote('operator view — run from the hub host for detail', null, true);
      return;
    }

    if (pub && pub.ok === false && pub.reason) {
      _setNote('guard unavailable: ' + pub.reason, 'var(--orange)', true);
    } else {
      _setNote('guard unreachable — the sweep may not have run yet', 'var(--orange)', true);
    }
  }

  // The page's nav handler and the refresh button call these as globals.
  window.refreshGuard = refreshGuard;
  window.HIVVGuard = { refresh: refreshGuard, dismiss: dismiss };

  // Auto-refresh every 60s — only while the view is on screen, the same
  // visibility-guarded interval the GPU wall uses (never runs hidden work).
  setInterval(function () {
    var v = document.getElementById('view-guard');
    if (v && v.style.display !== 'none') refreshGuard();
  }, 60000);
})();
