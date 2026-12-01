/**
 * HIVV Visualization Gallery — fifteen live charts over the hive's PUBLIC doors.
 *
 * THE LAWS this file keeps (AGENTS.md + the observatory/track precedents):
 *
 *   1  Measured only — every number comes from a door a browser can reach
 *      WITHOUT credentials (the console law). No Math.random, no invented
 *      series, no fabricated flows: if a door has no rows, the panel says
 *      WHICH door would feed it instead of drawing something plausible.
 *   2  null = no data — num() renders an em dash, never a 0. A measured 0
 *      stays 0 (a flat cost chart of donated compute is a true chart).
 *   3  Source in the header — every <section> carries title="source: …";
 *      the note line under each heading names the window as well.
 *   4  Read-only — GETs only. Nothing here can mutate anything.
 *   5  Cheap — one shared ticker per interval bucket, paused while the tab
 *      is hidden (visibilitychange), animation gated by
 *      prefers-reduced-motion.
 *   6  Degradation is a banner, never a wipe — a dead door colours ONE
 *      panel (panelError); the chart canvases are never destroyed by an
 *      empty state, so the next poll can redraw them.
 *
 * Doors polled (all public, all verified anonymous-200):
 *   30s   /api/telemetry/overview · /api/relay/stats · /api/control/nodes
 *   60s   /api/hive/timeline · /api/hive/perf · /api/observatory/network
 *   120s  /api/provenance/requests?view=public · /api/provenance/stats?view=public
 *         /api/observatory/measure
 *   300s  /api/models · /api/control/costs/summary · /api/free/observatory
 *         /api/free/status · /api/policy/audit · /api/hive/upgrade-reports
 *         /api/hive/events
 *
 * Usage: <script src="/js/viz.js"></script>  — auto-starts on load.
 * The IIFE exports window.Viz (the dead-button lesson: inline handlers can
 * never see closure locals).
 */
(function (global) {
  'use strict';

  // ── the null law (rule 2) ────────────────────────────────────────────────
  function num(v) {
    if (v === null || v === undefined || (typeof v === 'number' && !isFinite(v))) return '—';
    if (typeof v !== 'number') return String(v);
    return Math.round(v).toLocaleString('en-US');
  }
  /** Number coercion that refuses to turn null into 0. */
  function nn(v) {
    if (v === null || v === undefined || v === '') return null;
    var x = Number(v);
    return isFinite(x) ? x : null;
  }
  function pctS(v, digits) {
    if (v === null || v === undefined || !isFinite(v)) return '—';
    var d = digits === undefined ? 1 : digits;
    return (Math.round(v * Math.pow(10, d)) / Math.pow(10, d)) + '%';
  }
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  function el(id) { return document.getElementById(id); }
  function setText(id, text) { var n = el(id); if (n) n.textContent = text; }
  function pad2(n) { return String(n).padStart(2, '0'); }
  function fmtMs(v) { return v === null || v === undefined ? '—' : num(Math.round(v)) + ' ms'; }
  function short(s, n) {
    s = String(s == null ? '' : s);
    return s.length > n ? s.slice(0, n - 1) + '…' : s;
  }

  var REDUCED = !!(global.matchMedia && global.matchMedia('(prefers-reduced-motion: reduce)').matches);

  // ── the source store + arrival flags ────────────────────────────────────
  var S = {};
  var arrived = {};
  var SAMPLES = [];           // page-sampled queue depth (rule: labelled as ours)

  // ── panel error banner (rule 6) ─────────────────────────────────────────
  function panelError(sectionId, what) {
    var n = el(sectionId);
    if (!n) return;
    var e = n.querySelector('.viz-error');
    if (!e) {
      e = document.createElement('div');
      e.className = 'viz-error';
      var body = n.querySelector('.viz-body');
      if (body) n.insertBefore(e, body); else n.appendChild(e);
    }
    e.textContent = 'source unreachable — retrying… (' + short(what, 90) + ')';
  }
  function clearError(sectionId) {
    var n = el(sectionId);
    if (!n) return;
    var e = n.querySelector('.viz-error');
    if (e) e.remove();
  }
  function chips(id, list) {
    var n = el(id);
    if (!n) return;
    n.innerHTML = list.map(function (c) {
      return '<span class="viz-chip' + (c.cls ? ' ' + c.cls : '') + '">' + esc(c.text) + '</span>';
    }).join('');
  }

  // ── the fetch registry: one ticker per interval bucket (rule 5) ─────────
  var BUCKETS = { 30000: [], 60000: [], 120000: [], 300000: [] };
  var REG = [];
  var timers = [];

  function add(url, bucket, name, panel, renders) {
    var entry = { url: url, name: name, panel: panel, renders: renders };
    REG.push(entry);
    if (BUCKETS[bucket]) BUCKETS[bucket].push(entry);
    return entry;
  }

  async function pull(entry) {
    try {
      var res = await fetch(entry.url, { cache: 'no-store' });
      if (!res || !res.ok) throw new Error(res ? ('HTTP ' + res.status) : 'no response');
      var data = await res.json();
      S[entry.name] = data;
      arrived[entry.name] = true;
      if (entry.name === 'overview') sampleQueue();
      clearError(entry.panel);
      entry.renders.forEach(function (fn) {
        try { fn(); } catch (e) { panelError(entry.panel, entry.url + ' — ' + (e && e.message)); }
      });
    } catch (e) {
      panelError(entry.panel, entry.url + ' — ' + (e && e.message));
    }
  }

  function tick(list) { for (var i = 0; i < list.length; i++) pull(list[i]); }
  function pause() { timers.forEach(clearInterval); timers = []; }
  function resume() {
    pause();
    Object.keys(BUCKETS).forEach(function (ms) {
      var list = BUCKETS[ms];
      if (!list.length) return;
      tick(list);
      timers.push(setInterval(function () { tick(list); }, Number(ms)));
    });
  }

  // ── charts: destroy + recreate (the observatory pattern) ────────────────
  var charts = {};
  function chart(id, cfg) {
    if (charts[id]) { try { charts[id].destroy(); } catch (_e) { /* gone */ } delete charts[id]; }
    if (!cfg) return;                     // caller cleared an unavailable chart
    if (!global.Chart) return;            // lib missing → the notes still show
    var node = el(id);
    if (!node) return;
    charts[id] = new global.Chart(node.getContext('2d'), cfg);
  }

  var AXIS = {
    ticks: { color: '#63768c', font: { size: 10 }, maxTicksLimit: 8 },
    grid: { color: 'rgba(120,140,170,.08)' }
  };
  var LEGEND = { labels: { color: '#9db2c8', boxWidth: 10, font: { size: 10 } } };

  // ── shared row accessors ────────────────────────────────────────────────
  function provRows() {
    var d = S.prov;
    return (d && d.data && Array.isArray(d.data.rows)) ? d.data.rows : [];
  }
  function provStats() {
    var d = S.provStats;
    return (d && d.data) ? d.data : null;
  }
  function timelineData() {
    var d = S.timeline;
    return (d && Array.isArray(d.timeline)) ? d : null;
  }
  function nodeRows() {
    var d = S.nodes;
    return (d && Array.isArray(d.nodes)) ? d.nodes : [];
  }
  function fmtBucket(unit) {
    return function (t) {
      var d = new Date(t);
      if (isNaN(d.getTime())) return String(t);
      if (unit === 'minute') return pad2(d.getHours()) + ':' + pad2(d.getMinutes());
      if (unit === 'day') return pad2(d.getMonth() + 1) + '-' + pad2(d.getDate());
      return pad2(d.getMonth() + 1) + '-' + pad2(d.getDate()) + ' ' + pad2(d.getHours()) + 'h';
    };
  }
  function nearest(sorted, p) {
    if (!sorted.length) return null;
    var idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
    return sorted[idx];
  }
  function parseTps(s) {
    var m = String(s || '').match(/(\d+(?:\.\d+)?)\s*t\/s/);
    return m ? Number(m[1]) : null;
  }

  // ══════════════════════════════════════════════════════════════════════
  // 1 · LIVE REQUEST FLOW — hub → bees, sized by recent public requests
  // ══════════════════════════════════════════════════════════════════════
  var flowDots = [];

  function rosterNames() {
    var net = S.net;
    if (!net || net.ok !== true || !net.homes || !net.homes.ok || !Array.isArray(net.homes.nodes)) return null;
    return net.homes.nodes;
  }

  function radial(names, cx, cy, r) {
    var out = {};
    var n = names.length || 1;
    names.forEach(function (name, i) {
      var a = -Math.PI / 2 + (i * 2 * Math.PI) / n;
      out[name] = { x: cx + r * Math.cos(a), y: cy + r * Math.sin(a) };
    });
    return out;
  }

  function rFlow() {
    var note = el('viz-flow-note'), host = el('viz-flow-svg');
    var rows = provRows();
    var homes = rosterNames();
    if (!homes && !rows.length) {
      note.textContent = arrived.net || arrived.prov
        ? 'no roster and no public request rows yet — nothing to draw'
        : 'waiting for /api/observatory/network and /api/provenance/requests?view=public…';
      host.innerHTML = '';
      chips('viz-flow-chips', []);
      return;
    }
    clearError('viz-flow');

    // counts per bee from REAL recent requests
    var counts = {};
    var split = { direct: 0, relay: 0, cloud: 0 };
    rows.forEach(function (r) {
      var n = r && r.answered_by_node;
      if (n) counts[n] = (counts[n] || 0) + 1;
      var t = (r && r.transport) ? String(r.transport) : 'unknown';
      split[t] = (split[t] || 0) + 1;
    });

    var names = {};
    (homes || []).forEach(function (h) { names[h.name || h.node_id] = true; });
    Object.keys(counts).forEach(function (n) { names[n] = true; });
    var list = Object.keys(names).sort();
    if (!list.length) { host.innerHTML = ''; note.textContent = 'roster is empty'; return; }

    var W = 660, H = 330, cx = W / 2, cy = H / 2, R = 122;
    var pos = radial(list, cx, cy, R);
    var stateOf = {};
    (homes || []).forEach(function (h) { stateOf[h.name || h.node_id] = h.state || (h.reachable ? 'reachable' : 'exists'); });

    var svg = ['<svg viewBox="0 0 ' + W + ' ' + H + '" role="img" aria-label="recent requests flowing from the hub to each bee">'];
    svg.push('<defs><marker id="viz-arrow" markerWidth="7" markerHeight="7" refX="6" refY="3.5" orient="auto">'
      + '<path d="M0,0 L7,3.5 L0,7 z" fill="rgba(120,140,170,.55)"/></marker></defs>');
    svg.push('<circle cx="' + cx + '" cy="' + cy + '" r="26" fill="rgba(0,255,136,.12)" stroke="#00ff88" stroke-width="1.5"/>');
    svg.push('<text x="' + cx + '" y="' + (cy + 4) + '" text-anchor="middle" font-size="10" fill="#00ff88">hub</text>');

    var edges = [];
    list.forEach(function (name) {
      var p = pos[name];
      var c = counts[name] || 0;
      var w = rows.length ? (1.2 + Math.min(5, c / 25)) : 1.2;
      var color = c > 0 ? 'rgba(0,255,136,.55)' : 'rgba(120,140,170,.35)';
      svg.push('<line x1="' + cx + '" y1="' + cy + '" x2="' + p.x.toFixed(1) + '" y2="' + p.y.toFixed(1)
        + '" stroke="' + color + '" stroke-width="' + w.toFixed(1) + '" marker-end="url(#viz-arrow)"/>');
      edges.push({ x1: cx, y1: cy, x2: p.x, y2: p.y, n: c });
      var st = stateOf[name];
      var fill = st === 'willing' || st === 'reachable' ? '#00ff88' : (st === 'exists' ? '#5c6b80' : '#74b9ff');
      svg.push('<circle cx="' + p.x.toFixed(1) + '" cy="' + p.y.toFixed(1) + '" r="6.5" fill="' + fill + '" stroke="#050508" stroke-width="1.5"><title>'
        + esc(name) + (c ? ' — ' + c + ' recent requests' : '') + '</title></circle>');
      var right = p.x >= cx;
      svg.push('<text x="' + (p.x + (right ? 10 : -10)).toFixed(1) + '" y="' + (p.y + 3.5).toFixed(1)
        + '" text-anchor="' + (right ? 'start' : 'end') + '" font-size="9.5" fill="#9db2c8" stroke="#050508" stroke-width="2.5" paint-order="stroke">'
        + esc(short(name, 18)) + (c ? ' · ' + c : '') + '</text>');
    });
    svg.push('<g id="viz-flow-dots"></g></svg>');
    host.innerHTML = svg.join('');

    // animate the packets (rule 5: reduced motion keeps the static arrows)
    flowDots = [];
    if (!REDUCED && rows.length) {
      var g = host.querySelector('#viz-flow-dots');
      edges.forEach(function (e, ei) {
        if (!e.n) return;
        var k = Math.min(3, Math.max(1, Math.ceil(e.n / 60)));
        for (var i = 0; i < k; i++) {
          var c = document.createElementNS('http://www.w3.org/2000/svg', 'circle');
          c.setAttribute('r', '3');
          c.setAttribute('fill', '#7bffb2');
          c.setAttribute('cx', e.x1);
          c.setAttribute('cy', e.y1);
          g.appendChild(c);
          flowDots.push({ el: c, x1: e.x1, y1: e.y1, x2: e.x2, y2: e.y2,
            phase: ((ei * 0.37) + (i * 0.43)) % 1 });
        }
      });
    }

    note.textContent = rows.length
      ? 'edge width ∝ requests in the last ' + rows.length + ' public provenance rows · packets animate hub → bee'
      : 'no recent public request rows — static roster topology only (door: /api/provenance/requests?view=public)';
    chips('viz-flow-chips', [
      { text: 'direct ' + num(split.direct) },
      { text: 'relay ' + num(split.relay) },
      { text: 'cloud ' + num(split.cloud) },
      { text: 'bees ' + num(list.length) }
    ]);
  }

  function flowFrame(ts) {
    if (!REDUCED && flowDots.length && !document.hidden) {
      var dur = 2600;
      for (var i = 0; i < flowDots.length; i++) {
        var d = flowDots[i];
        var t = ((ts / dur) + d.phase) % 1;
        d.el.setAttribute('cx', (d.x1 + (d.x2 - d.x1) * t).toFixed(1));
        d.el.setAttribute('cy', (d.y1 + (d.y2 - d.y1) * t).toFixed(1));
      }
    }
    global.requestAnimationFrame(flowFrame);
  }

  // ══════════════════════════════════════════════════════════════════════
  // 9 · NETWORK TOPOLOGY — real edges only (deterministic radial SVG)
  // ══════════════════════════════════════════════════════════════════════
  function rTopo() {
    var note = el('viz-topo-note'), host = el('viz-topo-svg'), legend = el('viz-topo-legend');
    var net = S.net;
    if (!net || net.ok !== true) {
      note.textContent = arrived.net ? 'network door returned no usable payload' : 'waiting for /api/observatory/network…';
      host.innerHTML = ''; legend.innerHTML = '';
      return;
    }
    clearError('viz-topo');
    var homes = (net.homes && net.homes.ok && net.homes.nodes) ? net.homes.nodes : [];
    var peers = (net.peers && net.peers.ok && Array.isArray(net.peers.peers)) ? net.peers.peers : [];
    var edges = (net.edges && net.edges.ok && Array.isArray(net.edges.edges)) ? net.edges.edges : [];
    if (!homes.length && !peers.length) {
      note.textContent = 'the roster is empty — no homes registered';
      host.innerHTML = ''; legend.innerHTML = '';
      return;
    }

    var W = 460, H = 340, cx = W / 2, cy = H / 2;
    var beeNames = homes.map(function (h) { return h.name || h.node_id; }).sort();
    var beePos = radial(beeNames, cx, cy, 104);
    var peerNames = peers.map(function (p) { return p.remote_hive; }).sort();
    var peerPos = radial(peerNames, cx, cy, 152);

    var svg = ['<svg viewBox="0 0 ' + W + ' ' + H + '" role="img" aria-label="hub, homes and peer hives with real edges">'];
    // hub ↔ bee (registration is a real, always-present edge)
    beeNames.forEach(function (n) {
      var p = beePos[n];
      svg.push('<line x1="' + cx + '" y1="' + cy + '" x2="' + p.x.toFixed(1) + '" y2="' + p.y.toFixed(1)
        + '" stroke="rgba(120,140,170,.3)" stroke-width="1"/>');
    });
    // hub ↔ peer hive (bridge)
    peerNames.forEach(function (n) {
      var p = peerPos[n];
      svg.push('<line x1="' + cx + '" y1="' + cy + '" x2="' + p.x.toFixed(1) + '" y2="' + p.y.toFixed(1)
        + '" stroke="rgba(116,185,255,.5)" stroke-width="1.4" stroke-dasharray="4 3"/>');
    });
    // bee ↔ bee (proposal co-review + live job pairs — never the demo table)
    edges.forEach(function (e) {
      var a = beePos[e.a], b = beePos[e.b];
      if (!a || !b) return;
      var w = 1 + Math.min(4, (e.weight || ((e.votes || 0) + (e.jobs || 0))));
      svg.push('<line x1="' + a.x.toFixed(1) + '" y1="' + a.y.toFixed(1) + '" x2="' + b.x.toFixed(1)
        + '" y2="' + b.y.toFixed(1) + '" stroke="rgba(167,145,234,.75)" stroke-width="' + w.toFixed(1)
        + '"><title>' + esc(e.a) + ' ↔ ' + esc(e.b) + ' · ' + num(e.weight || ((e.votes || 0) + (e.jobs || 0))) + ' real events</title></line>');
    });
    // hub
    svg.push('<circle cx="' + cx + '" cy="' + cy + '" r="24" fill="rgba(0,255,136,.12)" stroke="#00ff88" stroke-width="1.5"/>');
    svg.push('<text x="' + cx + '" y="' + (cy + 4) + '" text-anchor="middle" font-size="10" fill="#00ff88">hub</text>');
    // bees
    beeNames.forEach(function (n) {
      var p = beePos[n];
      var h = homes.find(function (x) { return (x.name || x.node_id) === n; }) || {};
      var fill = h.state === 'willing' ? '#00ff88' : (h.state === 'reachable' ? '#ff9f43' : '#5c6b80');
      svg.push('<circle cx="' + p.x.toFixed(1) + '" cy="' + p.y.toFixed(1) + '" r="6" fill="' + fill
        + '" stroke="#050508" stroke-width="1.5"><title>' + esc(n) + ' — ' + esc(h.state || 'unknown')
        + (h.city ? ' · ' + esc(h.city) : '') + '</title></circle>');
      var right = p.x >= cx;
      svg.push('<text x="' + (p.x + (right ? 9 : -9)).toFixed(1) + '" y="' + (p.y + 3.5).toFixed(1)
        + '" text-anchor="' + (right ? 'start' : 'end') + '" font-size="9" fill="#9db2c8" stroke="#050508" stroke-width="2.5" paint-order="stroke">'
        + esc(short(n, 16)) + '</text>');
    });
    // peers
    peerNames.forEach(function (n) {
      var p = peerPos[n];
      svg.push('<rect x="' + (p.x - 6).toFixed(1) + '" y="' + (p.y - 5).toFixed(1)
        + '" width="12" height="10" rx="2" fill="rgba(116,185,255,.25)" stroke="#74b9ff"'
        + ' stroke-width="1.2"><title>' + esc(n) + ' — peer hive</title></rect>');
      var right = p.x >= cx;
      svg.push('<text x="' + (p.x + (right ? 10 : -10)).toFixed(1) + '" y="' + (p.y + 3.5).toFixed(1)
        + '" text-anchor="' + (right ? 'start' : 'end') + '" font-size="9" fill="#74b9ff" stroke="#050508" stroke-width="2.5" paint-order="stroke">'
        + esc(short(n, 14)) + '</text>');
    });
    svg.push('</svg>');
    host.innerHTML = svg.join('');

    var c = (net.homes && net.homes.counts) || {};
    legend.innerHTML =
      '<span class="lg-willing">willing ' + num(c.willing) + '</span>'
      + '<span class="lg-reachable">reachable ' + num(c.reachable) + '</span>'
      + '<span class="lg-exists">exists ' + num(c.exists) + '</span>'
      + '<span class="lg-peer">peer hives ' + num(peers.length) + '</span>'
      + '<span class="lg-collab">bee↔bee edges ' + num(edges.length) + '</span>';
    note.textContent = 'real edges only: registration (hub↔bee), bridge (hub↔peer) and bee↔bee events '
      + 'from /api/collaboration/edges — the demo relationship table is never read';
  }

  // ══════════════════════════════════════════════════════════════════════
  // 2 · PROVIDER PERFORMANCE — success rate per provider (public rows)
  // ══════════════════════════════════════════════════════════════════════
  function rProv() {
    var note = el('viz-prov-note'), host = el('viz-prov-content');
    var rows = provRows();
    if (!rows.length) {
      note.textContent = arrived.prov
        ? 'no public request rows yet — this panel is fed by GET /api/provenance/requests?view=public'
        : 'waiting for /api/provenance/requests?view=public…';
      host.innerHTML = '';
      return;
    }
    clearError('viz-prov');
    var by = {};
    rows.forEach(function (r) {
      var p = r.provider ? String(r.provider) : 'unknown';
      var a = by[p] || (by[p] = { n: 0, ok: 0, dur: 0, dn: 0 });
      a.n++;
      if (r.success === true || r.success === 'true') a.ok++;
      var d = nn(r.duration_ms);
      if (d !== null) { a.dur += d; a.dn++; }
    });
    var list = Object.keys(by).map(function (k) { return { p: k, a: by[k] }; })
      .sort(function (x, y) { return y.a.n - x.a.n; })
      .slice(0, 10);
    host.innerHTML = list.map(function (row) {
      var rate = row.a.n ? (row.a.ok / row.a.n) * 100 : 0;
      var avg = row.a.dn ? Math.round(row.a.dur / row.a.dn) : null;
      return '<div class="viz-bar-row">'
        + '<span class="viz-bar-label" title="' + esc(row.p) + '">' + esc(short(row.p, 34)) + '</span>'
        + '<span class="viz-bar"><i data-w="' + rate.toFixed(1) + '"></i></span>'
        + '<span class="viz-bar-num">' + pctS(rate) + ' · ' + (avg === null ? '—' : avg + ' ms')
        + ' · n=' + num(row.a.n) + '</span></div>';
    }).join('');
    // animate the fills from 0 (reduced motion: CSS kills the transition)
    requestAnimationFrame(function () {
      host.querySelectorAll('.viz-bar i').forEach(function (i) {
        i.style.width = i.getAttribute('data-w') + '%';
      });
    });
    note.textContent = 'bars = success rate over the last ' + rows.length
      + ' public provenance rows · latency = mean duration of those rows';
  }

  // ══════════════════════════════════════════════════════════════════════
  // 3 · MODEL SPEED — measured EWMA vs catalog estimate
  // ══════════════════════════════════════════════════════════════════════
  function rSpeed() {
    var note = el('viz-speed-note');
    var perfData = S.perf || {};
    var perfRows = Array.isArray(perfData.samples) ? perfData.samples : [];
    var catalog = (S.models && Array.isArray(S.models.models)) ? S.models.models : [];

    var measured = {};
    perfRows.forEach(function (r) {
      if (!r || !r.model) return;
      var key = String(r.model);
      var tps = nn(r.ewma_tps) || 0;
      var direct = r.via === 'direct';
      var cur = measured[key];
      if (!cur) { measured[key] = { tps: tps, direct: direct, samples: nn(r.samples) || 0 }; return; }
      if ((direct && !cur.direct) || (direct === cur.direct && tps > cur.tps)) {
        measured[key] = { tps: tps, direct: direct, samples: nn(r.samples) || 0 };
      }
    });
    var mList = Object.keys(measured).map(function (k) { return { name: k, m: measured[k] }; })
      .sort(function (a, b) { return b.m.tps - a.m.tps; })
      .slice(0, 8);

    var estSeen = {};
    var eList = [];
    catalog.forEach(function (m) {
      var v = parseTps(m.speed);
      if (v === null) return;
      var norm = String(m.name || m.id).toLowerCase().replace(/[^a-z0-9]/g, '');
      if (estSeen[norm]) return;
      Object.keys(measured).forEach(function (mk) {
        if (mk.toLowerCase().replace(/[^a-z0-9]/g, '') === norm) estSeen[norm] = true;
      });
      if (estSeen[norm]) return;
      estSeen[norm] = true;
      eList.push({ name: m.name || m.id, v: v });
    });
    eList.sort(function (a, b) { return b.v - a.v; });
    eList = eList.slice(0, 8);

    if (!mList.length && !eList.length) {
      clearError('viz-speed');
      note.textContent = (arrived.perf && arrived.models)
        ? 'no measured speeds and no parseable catalog speeds — nothing to chart'
        : 'waiting for /api/hive/perf and /api/models…';
      chart('viz-speed-canvas', null);
      return;
    }
    clearError('viz-speed');

    var labels = mList.map(function (x) { return x.name; })
      .concat(eList.map(function (x) { return x.name; }));
    var mData = labels.map(function (l) {
      var hit = mList.find(function (x) { return x.name === l; });
      return hit ? hit.m.tps : null;
    });
    var eData = labels.map(function (l) {
      var hit = eList.find(function (x) { return x.name === l; });
      return hit ? hit.v : null;
    });

    chart('viz-speed-canvas', {
      type: 'bar',
      data: {
        labels: labels,
        datasets: [
          { label: 'measured (hub EWMA)', data: mData, backgroundColor: '#5ad1ff', borderRadius: 3 },
          { label: 'estimate (model catalog)', data: eData, backgroundColor: 'rgba(255,209,102,.55)',
            borderColor: '#ffd166', borderWidth: 1, borderRadius: 3 }
        ]
      },
      options: {
        responsive: true, animation: false, maintainAspectRatio: false,
        plugins: { legend: LEGEND, tooltip: { callbacks: {
          label: function (ctx) {
            var v = ctx.parsed.y;
            if (v === null || v === undefined) return ctx.dataset.label + ': no data';
            return ctx.dataset.label + ': ' + Math.round(v) + ' tok/s';
          } } } },
        scales: {
          x: { ticks: { color: '#63768c', font: { size: 9 }, maxRotation: 55, minRotation: 0 }, grid: { display: false } },
          y: { beginAtZero: true, title: { display: true, text: 'tok/s', color: '#63768c' },
            ticks: AXIS.ticks, grid: AXIS.grid }
        }
      }
    });
    note.textContent = 'solid = measured EWMA from /api/hive/perf (top ' + mList.length
      + ' by speed) · hatched = the catalog-declared "~N t/s" estimate (top ' + eList.length
      + ') — an estimate is a declared number, never a measurement';
  }

  // ══════════════════════════════════════════════════════════════════════
  // 4 · TOKENS/SEC TIMELINE — /api/hive/timeline
  // ══════════════════════════════════════════════════════════════════════
  function rTps() {
    var note = el('viz-tps-note');
    var tl = timelineData();
    if (!tl) {
      note.textContent = arrived.timeline
        ? 'the timeline door returned no buckets — no usage in the window'
        : 'waiting for /api/hive/timeline…';
      chart('viz-tps-canvas', null);
      chips('viz-tps-chips', []);
      return;
    }
    clearError('viz-tps');
    var pts = tl.timeline;
    if (!pts.length) {
      note.textContent = 'no usage buckets in the last ' + num(tl.hours) + 'h — measured: zero requests, not no data';
      chart('viz-tps-canvas', null);
      chips('viz-tps-chips', []);
      return;
    }
    var fmt = fmtBucket(tl.unit);
    var labels = pts.map(function (p) { return fmt(p.t); });
    var tps = pts.map(function (p) { return isFinite(p.avg_tps) ? p.avg_tps : null; });
    chart('viz-tps-canvas', {
      type: 'line',
      data: {
        labels: labels,
        datasets: [{
          label: 'avg tok/s', data: tps, borderColor: '#5ad1ff',
          backgroundColor: 'rgba(90,209,255,.12)', fill: true, tension: .3,
          pointRadius: 0, borderWidth: 2, spanGaps: true
        }]
      },
      options: {
        responsive: true, animation: false, maintainAspectRatio: false,
        plugins: { legend: { display: false } },
        scales: {
          x: { ticks: AXIS.ticks, grid: { display: false } },
          y: { beginAtZero: true, ticks: AXIS.ticks, grid: AXIS.grid }
        }
      }
    });
    var t = tl.totals || {};
    chips('viz-tps-chips', [
      { text: 'requests ' + num(t.requests) },
      { text: 'tokens ' + num(t.tokens) },
      { text: 'avg ' + (isFinite(t.avg_tps) ? t.avg_tps + ' tok/s' : '—') },
      { text: 'success ' + (isFinite(t.success_pct) ? t.success_pct + '%' : '—'),
        cls: (isFinite(t.success_pct) && t.success_pct >= 99) ? 'ok' : '' }
    ]);
    note.textContent = 'window: last ' + num(tl.hours) + 'h of usage_logs · bucket = ' + tl.unit
      + ' · a bucket only exists where requests exist';
  }

  // ══════════════════════════════════════════════════════════════════════
  // 5 · LATENCY DISTRIBUTION — histogram of public rows + window markers
  // ══════════════════════════════════════════════════════════════════════
  var LAT_BINS = [0, 100, 250, 500, 1000, 2500, 5000, 10000, Infinity];
  var LAT_LABELS = ['0–100', '100–250', '250–500', '0.5–1s', '1–2.5s', '2.5–5s', '5–10s', '10s+'];

  function markerPlugin(markers) {
    return {
      id: 'vizMarkers',
      afterDraw: function (chart) {
        var area = chart.chartArea, x = chart.scales.x, ctx = chart.ctx;
        if (!area || !x || !markers || !markers.length) return;
        var n = chart.data.labels.length;
        var slot = n > 1 ? (x.getPixelForValue(1) - x.getPixelForValue(0))
          : (area.right - area.left);
        ctx.save();
        markers.forEach(function (mk) {
          var idx = 0;
          for (var i = 0; i < LAT_BINS.length - 1; i++) {
            if (mk.v >= LAT_BINS[i] && mk.v < LAT_BINS[i + 1]) { idx = i; break; }
          }
          var lo = LAT_BINS[idx], hi = LAT_BINS[idx + 1];
          var frac = (isFinite(hi) && hi > lo)
            ? Math.min(1, Math.max(0, (mk.v - lo) / (hi - lo))) : 0.5;
          var px = x.getPixelForValue(idx) + (frac - 0.5) * slot;
          ctx.beginPath();
          ctx.setLineDash([4, 4]);
          ctx.strokeStyle = mk.color;
          ctx.lineWidth = 1.5;
          ctx.moveTo(px, area.top + 2);
          ctx.lineTo(px, area.bottom);
          ctx.stroke();
          ctx.setLineDash([]);
          ctx.fillStyle = mk.color;
          ctx.font = '10px sans-serif';
          ctx.textAlign = 'center';
          ctx.fillText(mk.label, px, area.top + 12 + (mk.yoff || 0));
        });
        ctx.restore();
      }
    };
  }

  function rLat() {
    var note = el('viz-lat-note');
    var rows = provRows();
    var st = provStats();
    var win = (st && st.overall) ? st.overall : null;

    if (!rows.length) {
      note.textContent = arrived.prov
        ? 'no public request rows yet — the histogram is fed by GET /api/provenance/requests?view=public'
        : 'waiting for /api/provenance/requests?view=public…';
      chart('viz-lat-canvas', null);
      var c0 = [];
      if (win) {
        c0.push({ text: 'window p50 ' + fmtMs(nn(win.p50_duration_ms)) });
        c0.push({ text: 'window p95 ' + fmtMs(nn(win.p95_duration_ms)) });
        c0.push({ text: 'window n ' + num(nn(win.requests)) });
      }
      chips('viz-lat-chips', c0);
      return;
    }
    clearError('viz-lat');

    var durs = rows.map(function (r) { return nn(r.duration_ms); })
      .filter(function (v) { return v !== null && v >= 0; })
      .sort(function (a, b) { return a - b; });
    if (!durs.length) {
      note.textContent = 'public rows carry no duration_ms — nothing to bin';
      chart('viz-lat-canvas', null);
      chips('viz-lat-chips', []);
      return;
    }
    var counts = new Array(LAT_LABELS.length).fill(0);
    durs.forEach(function (v) {
      for (var i = 0; i < LAT_BINS.length - 1; i++) {
        if (v >= LAT_BINS[i] && v < LAT_BINS[i + 1]) { counts[i]++; return; }
      }
      counts[LAT_LABELS.length - 1]++;
    });
    var p50 = nearest(durs, 50), p95 = nearest(durs, 95);
    var markers = [
      { v: p50, label: 'p50 ' + Math.round(p50) + 'ms', color: '#7bffb2', yoff: 0 },
      { v: p95, label: 'p95 ' + Math.round(p95) + 'ms', color: '#ff7b9c', yoff: 13 }
    ];
    chart('viz-lat-canvas', {
      type: 'bar',
      data: {
        labels: LAT_LABELS,
        datasets: [{ label: 'requests', data: counts, backgroundColor: 'rgba(116,185,255,.65)', borderRadius: 3 }]
      },
      options: {
        responsive: true, animation: false, maintainAspectRatio: false,
        plugins: { legend: { display: false } },
        scales: {
          x: { ticks: { color: '#63768c', font: { size: 9 } }, grid: { display: false },
            title: { display: true, text: 'duration (ms)', color: '#63768c' } },
          y: { beginAtZero: true, ticks: AXIS.ticks, grid: AXIS.grid }
        }
      },
      plugins: [markerPlugin(markers)]
    });
    var c = [
      { text: 'sample n ' + num(durs.length), cls: 'ok' },
      { text: 'sample p50 ' + fmtMs(p50) },
      { text: 'sample p95 ' + fmtMs(p95) }
    ];
    if (win) {
      c.push({ text: '7d window p50 ' + fmtMs(nn(win.p50_duration_ms)) });
      c.push({ text: '7d window p95 ' + fmtMs(nn(win.p95_duration_ms)) });
    }
    chips('viz-lat-chips', c);
    note.textContent = 'histogram = the last ' + durs.length
      + ' public rows (this fetch) · dashed markers = sample p50/p95 · window chips = durable provenance over 7 days';
  }

  // ══════════════════════════════════════════════════════════════════════
  // 6 · ERROR-RATE TIMELINE — usage_logs ok vs requests per bucket
  // ══════════════════════════════════════════════════════════════════════
  function rErr() {
    var note = el('viz-err-note');
    var tl = timelineData();
    var ov = S.overview;

    if (!tl || !Array.isArray(tl.timeline) || !tl.timeline.length) {
      note.textContent = arrived.timeline
        ? 'no usage buckets in the window — nothing to compute an error rate from'
        : 'waiting for /api/hive/timeline…';
      chart('viz-err-canvas', null);
    } else {
      clearError('viz-err');
      var fmt = fmtBucket(tl.unit);
      var labels = tl.timeline.map(function (p) { return fmt(p.t); });
      var rates = tl.timeline.map(function (p) {
        var req = nn(p.requests), ok = nn(p.ok);
        if (req === null || ok === null || req <= 0) return null;
        return Math.round(((req - ok) / req) * 1000) / 10;
      });
      chart('viz-err-canvas', {
        type: 'line',
        data: {
          labels: labels,
          datasets: [{
            label: 'error rate %', data: rates, borderColor: '#ff7b9c',
            backgroundColor: 'rgba(255,123,156,.12)', fill: true, tension: .3,
            pointRadius: 0, borderWidth: 2, spanGaps: false
          }]
        },
        options: {
          responsive: true, animation: false, maintainAspectRatio: false,
          plugins: { legend: { display: false } },
          scales: {
            x: { ticks: AXIS.ticks, grid: { display: false } },
            y: { beginAtZero: true, suggestedMax: 10, ticks: AXIS.ticks, grid: AXIS.grid,
              callback: function (v) { return v + '%'; } }
          }
        }
      });
      note.textContent = 'error rate per ' + tl.unit + ' bucket = (requests − ok) / requests from usage_logs · '
        + 'a bucket exists only where requests exist';
    }

    // error classes: in-process counters (they reset on restart — say so)
    var cls = (ov && ov.errors && ov.errors.by_class) ? ov.errors.by_class : null;
    if (!cls) {
      chips('viz-err-chips', [{ text: arrived.overview ? 'no error counters in the overview payload' : 'error classes: waiting for /api/telemetry/overview…' }]);
      return;
    }
    var total = nn(ov.errors.total) || 0;
    var nonZero = Object.keys(cls).filter(function (k) { return (cls[k] || 0) > 0; })
      .sort(function (a, b) { return cls[b] - cls[a]; })
      .slice(0, 6)
      .map(function (k) { return { text: k + ' ' + cls[k], cls: 'bad' }; });
    var list = [{ text: 'in-process total ' + num(total) + ' (since gateway start)', cls: total ? 'warn' : 'ok' }]
      .concat(nonZero.length ? nonZero : [{ text: 'every class measured 0', cls: 'ok' }]);
    chips('viz-err-chips', list);
  }

  // ══════════════════════════════════════════════════════════════════════
  // 7 · GPU UTILIZATION — heartbeat meters (node-claimed, labelled so)
  // ══════════════════════════════════════════════════════════════════════
  function meterClass(v) {
    if (v === null || v === undefined) return '';
    if (v >= 85) return ' bad';
    if (v >= 70) return ' warn';
    return '';
  }

  function rGpu() {
    var note = el('viz-gpu-note'), host = el('viz-gpu-content');
    var nodes = nodeRows();
    if (!nodes.length) {
      note.textContent = arrived.nodes ? 'no bees registered — no GPU data' : 'waiting for /api/control/nodes…';
      host.innerHTML = '';
      return;
    }
    clearError('viz-gpu');
    var html = [], gpuCount = 0, bare = 0;
    nodes.forEach(function (n) {
      var gpus = Array.isArray(n.gpus) ? n.gpus : [];
      if (!gpus.length) {
        bare++;
        html.push('<div class="viz-mrow"><span class="nm" title="' + esc(n.name || n.id) + '">'
          + esc(short(n.name || n.id, 16)) + '</span>'
          + '<span class="viz-meter"></span>'
          + '<span class="val">— no GPU reported</span></div>');
        return;
      }
      gpus.forEach(function (g, gi) {
        gpuCount++;
        var util = nn(g.util_pct);
        var vt = nn(g.mem_total_mb), vu = nn(g.mem_used_mb);
        var vramPct = (vt && vt > 0 && vu !== null) ? (vu / vt) * 100 : null;
        var fill = util !== null ? util : vramPct;
        var temp = nn(g.temp_c);
        html.push('<div class="viz-mrow"><span class="nm" title="' + esc((n.name || n.id) + ' · ' + (g.name || 'GPU')) + '">'
          + esc(short(n.name || n.id, 14)) + (gpus.length > 1 ? ' #' + (gi + 1) : '') + '</span>'
          + '<span class="viz-meter' + meterClass(fill) + '"><i data-w="' + (fill === null ? 0 : fill.toFixed(1)) + '"></i></span>'
          + '<span class="val">' + (util !== null ? 'util ' + pctS(util, 0) : 'util —')
          + ' · vram ' + (vramPct === null ? '—' : pctS(vramPct, 0))
          + (vt ? ' (' + Math.round((vu || 0) / 1024) + '/' + Math.round(vt / 1024) + ' GB)' : '')
          + (temp !== null ? ' · ' + temp + '°C' : '') + '</span></div>');
      });
    });
    host.innerHTML = html.join('');
    requestAnimationFrame(function () {
      host.querySelectorAll('.viz-meter i').forEach(function (i) {
        i.style.width = i.getAttribute('data-w') + '%';
      });
    });
    note.textContent = 'meter = GPU util% (falls back to VRAM% when a bee does not report util) · '
      + gpuCount + ' GPU(s) across ' + nodes.length + ' bees · ' + bare + ' bee(s) report no GPU · '
      + 'all values are node-claimed heartbeat data';
  }

  // ══════════════════════════════════════════════════════════════════════
  // 8 · MEMORY UTILIZATION — heartbeat meters, warn at capacity approach
  // ══════════════════════════════════════════════════════════════════════
  function rMem() {
    var note = el('viz-mem-note'), host = el('viz-mem-content');
    var nodes = nodeRows();
    if (!nodes.length) {
      note.textContent = arrived.nodes ? 'no bees registered — no memory data' : 'waiting for /api/control/nodes…';
      host.innerHTML = '';
      return;
    }
    clearError('viz-mem');
    var html = [];
    nodes.forEach(function (n) {
      var m = n.metrics || {};
      var pctv = nn(m.mem_percent);
      var mt = nn(m.mem_total_mb), mu = nn(m.mem_used_mb);
      if (pctv === null && mt && mu !== null) pctv = (mu / mt) * 100;
      var cpu = nn(m.cpu_percent);
      html.push('<div class="viz-mrow"><span class="nm" title="' + esc(n.name || n.id) + '">'
        + esc(short(n.name || n.id, 16)) + (n.status === 'online' ? '' : ' · ' + esc(n.status || 'offline')) + '</span>'
        + '<span class="viz-meter' + meterClass(pctv) + '"><i data-w="' + (pctv === null ? 0 : pctv.toFixed(1)) + '"></i></span>'
        + '<span class="val">' + (pctv === null ? '—' : pctS(pctv))
        + (mt ? ' (' + Math.round((mu || 0) / 1024) + '/' + Math.round(mt / 1024) + ' GB)' : '')
        + (cpu !== null ? ' · cpu ' + pctS(cpu, 0) : '') + '</span></div>');
    });
    host.innerHTML = html.join('');
    requestAnimationFrame(function () {
      host.querySelectorAll('.viz-meter i').forEach(function (i) {
        i.style.width = i.getAttribute('data-w') + '%';
      });
    });
    note.textContent = 'green < 70% · amber 70–85% · red ≥ 85% of RAM · heartbeat values (node-claimed) · '
      + 'cpu shown for context';
  }

  // ══════════════════════════════════════════════════════════════════════
  // 10 · ROUTING FLOWS — endpoint → transport → target, counted in-browser
  // ══════════════════════════════════════════════════════════════════════
  var TRANSPORT_COLOR = { direct: '#5ad1ff', relay: '#ffd166', cloud: '#c792ea' };

  function rSankey() {
    var note = el('viz-sankey-note'), host = el('viz-sankey-svg');
    var rows = provRows();
    if (!rows.length) {
      note.textContent = arrived.prov
        ? 'no public request rows yet — flows would be drawn from GET /api/provenance/requests?view=public '
          + '(the operator view keeps the longer history). No flow is ever invented.'
        : 'waiting for /api/provenance/requests?view=public…';
      host.innerHTML = '';
      return;
    }
    clearError('viz-sankey');

    var eps = {}, trs = {}, tgs = {}, epTr = {}, trTg = {};
    function bump(o, k) { o[k] = (o[k] || 0) + 1; }
    rows.forEach(function (r) {
      var ep = r.endpoint ? String(r.endpoint) : 'unknown';
      var tr = r.transport ? String(r.transport) : 'unknown';
      var tg = r.answered_by_node ? String(r.answered_by_node)
        : (r.provider ? String(r.provider).split('/').pop() : 'unknown');
      tg = short(tg, 16);
      bump(eps, ep); bump(trs, tr); bump(tgs, tg);
      bump(epTr, ep + '\u0000' + tr);
      bump(trTg, tr + '\u0000' + tg);
    });
    var total = rows.length;
    var W = 660, H = 300, top = 26, unit = (H - top * 2) / total;
    var x0 = 132, x1 = 350, x2 = 556, nw = 13;

    function layout(map) {
      var entries = Object.keys(map).map(function (k) { return [k, map[k]]; })
        .sort(function (a, b) { return b[1] - a[1]; });
      var y = top, out = {};
      entries.forEach(function (e) {
        var h = e[1] * unit;
        out[e[0]] = { y: y, h: h, off: 0, inOff: 0, c: 0 };
        y += h;
      });
      return out;
    }
    var lay0 = layout(eps), lay1 = layout(trs), lay2 = layout(tgs);

    function ribbon(x0_, y0a, y0b, x1_, y1a, y1b) {
      var mid = (x0_ + x1_) / 2;
      return 'M' + x0_.toFixed(1) + ',' + y0a.toFixed(1)
        + 'C' + mid.toFixed(1) + ',' + y0a.toFixed(1) + ' ' + mid.toFixed(1) + ',' + y1a.toFixed(1)
        + ' ' + x1_.toFixed(1) + ',' + y1a.toFixed(1)
        + 'L' + x1_.toFixed(1) + ',' + y1b.toFixed(1)
        + 'C' + mid.toFixed(1) + ',' + y1b.toFixed(1) + ' ' + mid.toFixed(1) + ',' + y0b.toFixed(1)
        + ' ' + x0_.toFixed(1) + ',' + y0b.toFixed(1) + 'Z';
    }

    var svg = ['<svg viewBox="0 0 ' + W + ' ' + H + '" role="img" aria-label="requests flowing from endpoint through transport to target">'];
    svg.push('<text x="' + (x0 - 6) + '" y="14" text-anchor="end" font-size="9" fill="#63768c">endpoint</text>');
    svg.push('<text x="' + (x1 + nw / 2) + '" y="14" text-anchor="middle" font-size="9" fill="#63768c">transport</text>');
    svg.push('<text x="' + (x2 + nw + 6) + '" y="14" text-anchor="start" font-size="9" fill="#63768c">target</text>');

    // endpoint → transport ribbons
    Object.keys(epTr).forEach(function (k) {
      var p = k.split('\u0000');
      var s = lay0[p[0]], t = lay1[p[1]];
      if (!s || !t) return;
      var v = epTr[k];
      var h = v * unit;
      var y0a = s.y + s.off, y0b = y0a + h; s.off += h;
      var y1a = t.y + t.inOff, y1b = y1a + h; t.inOff += h;
      var col = TRANSPORT_COLOR[p[1]] || 'rgba(120,140,170,.5)';
      svg.push('<path d="' + ribbon(x0 + nw, y0a, y0b, x1, y1a, y1b) + '" fill="' + col
        + '" fill-opacity=".35"><title>' + esc(p[0]) + ' → ' + esc(p[1]) + ': ' + v + '</title></path>');
    });
    // transport → target ribbons
    Object.keys(trTg).forEach(function (k) {
      var p = k.split('\u0000');
      var s = lay1[p[0]], t = lay2[p[1]];
      if (!s || !t) return;
      var v = trTg[k];
      var h = v * unit;
      var y0a = s.y + s.off, y0b = y0a + h; s.off += h;
      var y1a = t.y + t.inOff, y1b = y1a + h; t.inOff += h;
      var col = TRANSPORT_COLOR[p[0]] || 'rgba(120,140,170,.5)';
      svg.push('<path d="' + ribbon(x1 + nw, y0a, y0b, x2, y1a, y1b) + '" fill="' + col
        + '" fill-opacity=".35"><title>' + esc(p[0]) + ' → ' + esc(p[1]) + ': ' + v + '</title></path>');
    });
    // nodes + labels
    function drawNodes(lay, x, anchor, labelDx) {
      Object.keys(lay).forEach(function (k) {
        var n = lay[k];
        var col = TRANSPORT_COLOR[k] || '#74b9ff';
        svg.push('<rect x="' + x + '" y="' + n.y.toFixed(1) + '" width="' + nw
          + '" height="' + Math.max(1.5, n.h).toFixed(1) + '" fill="' + col + '"><title>'
          + esc(k) + ': ' + Math.round(n.h / unit) + '</title></rect>');
        svg.push('<text x="' + (x + labelDx) + '" y="' + (n.y + n.h / 2 + 3).toFixed(1)
          + '" text-anchor="' + anchor + '" font-size="9.5" fill="#9db2c8" stroke="#050508" stroke-width="2.5" paint-order="stroke">'
          + esc(short(k, 22)) + '</text>');
      });
    }
    drawNodes(lay0, x0, 'end', -6);
    drawNodes(lay1, x1, 'middle', nw / 2);
    drawNodes(lay2, x2, 'start', nw + 6);
    svg.push('</svg>');
    host.innerHTML = svg.join('');

    var legend = Object.keys(trs).map(function (t) {
      return { text: t + ' ' + num(trs[t]), cls: '' };
    });
    legend.push({ text: 'n=' + num(total) + ' public rows' });
    note.textContent = 'ribbon width = request count in the last ' + total
      + ' public provenance rows · target = the bee that answered (or the provider when no bee is recorded)';
    chips('viz-sankey-chips', legend);
  }

  // ══════════════════════════════════════════════════════════════════════
  // 11 · MODEL CAPABILITY RADAR — declared catalog data + list prices
  // ══════════════════════════════════════════════════════════════════════
  var RADAR_COLORS = ['#5ad1ff', '#ffd166', '#7bffb2', '#ff7b9c', '#c792ea'];

  function rRadar() {
    var note = el('viz-radar-note'), axesNote = el('viz-radar-axes');
    var catalog = (S.models && Array.isArray(S.models.models)) ? S.models.models : [];
    if (!catalog.length) {
      note.textContent = arrived.models ? 'the model catalog is empty' : 'waiting for /api/models…';
      axesNote.textContent = '';
      chart('viz-radar-canvas', null);
      return;
    }
    clearError('viz-radar');
    var unitPrices = (S.costs && S.costs.unit_prices) || null;
    var skipped = 0;
    var chosen = [], providersSeen = {};
    catalog.forEach(function (m) {
      if (chosen.length >= 5) return;
      var ctx = nn(m.context_window);
      var speed = parseTps(m.speed);
      if (ctx === null || ctx <= 0 || speed === null || providersSeen[m.provider]) { if (!providersSeen[m.provider]) skipped++; return; }
      providersSeen[m.provider] = true;
      chosen.push({ m: m, ctx: ctx, speed: speed });
    });
    if (chosen.length < 2) {
      note.textContent = 'fewer than two catalog models declare BOTH a context window and a "~N t/s" speed — '
        + 'the radar needs complete rows, so it draws nothing rather than guessing';
      axesNote.textContent = '';
      chart('viz-radar-canvas', null);
      return;
    }

    function priceOf(provider) {
      if (!unitPrices) return null;
      if (provider === 'local' || provider === 'ollama' || provider === 'lm-studio') return 0;
      if (unitPrices[provider] && isFinite(unitPrices[provider].input)) return unitPrices[provider].input;
      if (unitPrices.general && isFinite(unitPrices.general.input)) return unitPrices.general.input;
      return null;
    }
    var prices = chosen.map(function (c) { return priceOf(c.m.provider); });
    var known = prices.filter(function (p) { return p !== null; });
    var minP = known.length ? Math.min.apply(null, known) : null;
    var maxP = known.length ? Math.max.apply(null, known) : null;
    var maxCtx = Math.max.apply(null, chosen.map(function (c) { return c.ctx; }));
    var maxSpeed = Math.max.apply(null, chosen.map(function (c) { return c.speed; }));

    var axes = ['tool-call', 'vision', 'context', 'speed', 'cost', 'reasoning (card)'];
    var datasets = chosen.map(function (c, i) {
      var m = c.m;
      var price = priceOf(m.provider);
      var costScore;
      if (price === null || maxP === null) costScore = null;
      else if (maxP === minP) costScore = 1;
      else costScore = (maxP - price) / (maxP - minP);
      return {
        label: (m.name || m.id) + ' (' + m.provider + ')',
        data: [
          m.function_calling ? 1 : 0,
          m.vision ? 1 : 0,
          Math.log10(c.ctx) / Math.log10(maxCtx || 10),
          c.speed / (maxSpeed || 1),
          costScore,
          /reason/i.test(String(m.description || '')) ? 1 : 0
        ],
        borderColor: RADAR_COLORS[i % RADAR_COLORS.length],
        backgroundColor: RADAR_COLORS[i % RADAR_COLORS.length] + '22',
        pointRadius: 2, borderWidth: 2
      };
    });

    chart('viz-radar-canvas', {
      type: 'radar',
      data: { labels: axes, datasets: datasets },
      options: {
        responsive: true, animation: false, maintainAspectRatio: false,
        plugins: { legend: LEGEND },
        scales: {
          r: {
            min: 0, max: 1,
            ticks: { stepSize: 0.25, backdropColor: 'transparent', color: '#63768c', font: { size: 8 } },
            grid: { color: 'rgba(120,140,170,.15)' },
            angleLines: { color: 'rgba(120,140,170,.15)' },
            pointLabels: { color: '#9db2c8', font: { size: 10 } }
          }
        }
      }
    });
    note.textContent = 'one model per provider, complete rows only (' + chosen.length + ' drawn, '
      + skipped + ' provider(s) skipped for a missing context window or speed) · values are DECLARED catalog data, not measurements';
    axesNote.textContent = 'axes: tool-call = function_calling · vision = computed by model-kind · '
      + 'context = log(context_window) · speed = parsed "~N t/s" estimate · cost = input list price per 1M '
      + '(local/ollama/lm-studio donated at $0; unknown providers use the general tier; cheaper = higher) · '
      + 'reasoning (card) = the description says "reason" — a statement about the catalog, not a benchmark';
  }

  // ══════════════════════════════════════════════════════════════════════
  // 12 · COST EFFICIENCY — cost per successful request, hourly buckets
  // ══════════════════════════════════════════════════════════════════════
  function rCost() {
    var note = el('viz-cost-note');
    var rows = provRows();
    var st = provStats();
    var win = (st && st.overall) ? st.overall : null;

    if (!rows.length) {
      note.textContent = arrived.prov
        ? 'no public request rows yet — this panel is fed by GET /api/provenance/requests?view=public'
        : 'waiting for /api/provenance/requests?view=public…';
      chart('viz-cost-canvas', null);
      chips('viz-cost-chips', []);
      return;
    }
    clearError('viz-cost');

    var buckets = {};
    rows.forEach(function (r) {
      var ts = nn(r.started_at_ms) || nn(r.completed_at_ms);
      if (ts === null) return;
      var key = new Date(ts).toISOString().slice(0, 13); // hourly
      var b = buckets[key] || (buckets[key] = { cost: 0, ok: 0 });
      b.cost += nn(r.cost_usd) || 0;
      if (r.success === true || r.success === 'true') b.ok++;
    });
    var keys = Object.keys(buckets).sort();
    if (!keys.length) {
      note.textContent = 'public rows carry no usable timestamps — nothing to bucket';
      chart('viz-cost-canvas', null);
      chips('viz-cost-chips', []);
      return;
    }
    var labels = keys.map(function (k) { return k.slice(5).replace('T', ' ') + 'h'; });
    var data = keys.map(function (k) {
      var b = buckets[k];
      if (!b.ok) return null;              // no successes in the bucket → no ratio at all
      return Math.round((b.cost / b.ok) * 1e8) / 1e8;  // $ per success, 8 dp
    });
    chart('viz-cost-canvas', {
      type: 'bar',
      data: {
        labels: labels,
        datasets: [{ label: '$ per successful request', data: data,
          backgroundColor: 'rgba(0,255,136,.55)', borderRadius: 3 }]
      },
      options: {
        responsive: true, animation: false, maintainAspectRatio: false,
        plugins: { legend: { display: false }, tooltip: { callbacks: {
          label: function (ctx) {
            var v = ctx.parsed.y;
            if (v === null || v === undefined) return 'no successful requests in bucket';
            return '$' + v.toFixed(6) + ' per success';
          } } } },
        scales: {
          x: { ticks: { color: '#63768c', font: { size: 9 }, maxRotation: 45 }, grid: { display: false } },
          y: { beginAtZero: true, ticks: AXIS.ticks, grid: AXIS.grid,
            callback: function (v) { return '$' + v; } }
        }
      }
    });

    var c = [];
    if (win) {
      var wCost = nn(win.cost_usd), wReq = nn(win.requests), wOk = nn(win.successes);
      c.push({ text: '7d cost $' + (wCost === null ? '—' : wCost.toFixed(4)) });
      c.push({ text: '7d requests ' + num(wReq) });
      c.push({ text: 'cost/success ' + (wCost !== null && wOk ? '$' + (wCost / wOk).toFixed(6) : '—') });
      if (wCost === 0) c.push({ text: 'measured $0 — donated local compute', cls: 'ok' });
    }
    chips('viz-cost-chips', c);
    note.textContent = 'bars = cost ÷ successful requests per hour from the last ' + rows.length
      + ' public rows · a bucket with zero successes is a gap (no ratio), never 0';
  }

  // ══════════════════════════════════════════════════════════════════════
  // 13 · QUEUE DEPTH — current states + a line THIS page sampled
  // ══════════════════════════════════════════════════════════════════════
  function sampleQueue() {
    var ov = S.overview;
    var q = ov && ov.queues && ov.queues.by_state;
    if (!q) return;
    var relay = S.relay || {};
    SAMPLES.push({
      t: Date.now(),
      queued: (nn(q.queued) || 0) + (nn(relay.queued) || 0),
      running: (nn(q.running) || 0) + (nn(relay.running) || 0)
    });
    if (SAMPLES.length > 120) SAMPLES.shift();
  }

  function rQueue() {
    var note = el('viz-queue-note');
    var ov = S.overview;
    var q = ov && ov.queues && ov.queues.by_state;
    var relay = S.relay;

    if (!q) {
      note.textContent = arrived.overview ? 'the overview door returned no queue block' : 'waiting for /api/telemetry/overview…';
      chart('viz-queue-canvas', null);
      chart('viz-queue-trend', null);
      chips('viz-queue-chips', []);
      return;
    }
    clearError('viz-queue');
    var order = ['queued', 'running', 'done', 'failed', 'expired', 'rejected', 'canceled'];
    var labels = order.filter(function (k) { return q[k] !== undefined; });
    var data = labels.map(function (k) { return nn(q[k]) || 0; });
    var colors = labels.map(function (k) {
      return k === 'queued' ? '#ff9f43' : k === 'running' ? '#5ad1ff'
        : k === 'done' ? '#00ff88' : k === 'failed' ? '#ff4757' : '#5c6b80';
    });
    chart('viz-queue-canvas', {
      type: 'bar',
      data: { labels: labels, datasets: [{ label: 'tasks', data: data, backgroundColor: colors, borderRadius: 3 }] },
      options: {
        responsive: true, animation: false, maintainAspectRatio: false,
        plugins: { legend: { display: false } },
        scales: {
          x: { ticks: { color: '#63768c', font: { size: 9 } }, grid: { display: false } },
          y: { beginAtZero: true, ticks: AXIS.ticks, grid: AXIS.grid }
        }
      }
    });

    // the "over time" half: samples THIS page has taken (labelled as ours)
    if (SAMPLES.length >= 2) {
      chart('viz-queue-trend', {
        type: 'line',
        data: {
          labels: SAMPLES.map(function (s) { return new Date(s.t).toTimeString().slice(0, 8); }),
          datasets: [
            { label: 'queued (task+relay)', data: SAMPLES.map(function (s) { return s.queued; }),
              borderColor: '#ff9f43', backgroundColor: 'transparent', tension: .3,
              pointRadius: 0, borderWidth: 2 },
            { label: 'running (task+relay)', data: SAMPLES.map(function (s) { return s.running; }),
              borderColor: '#5ad1ff', backgroundColor: 'transparent', tension: .3,
              pointRadius: 0, borderWidth: 2 }
          ]
        },
        options: {
          responsive: true, animation: false, maintainAspectRatio: false,
          plugins: { legend: LEGEND },
          scales: {
            x: { ticks: AXIS.ticks, grid: { display: false } },
            y: { beginAtZero: true, ticks: AXIS.ticks, grid: AXIS.grid }
          }
        }
      });
    } else {
      chart('viz-queue-trend', null);
    }

    var c = [];
    if (relay) {
      c.push({ text: 'relay queued ' + num(nn(relay.queued)) });
      c.push({ text: 'relay running ' + num(nn(relay.running)) });
      c.push({ text: 'relay done ' + num(nn(relay.done)) });
      if ((nn(relay.failed) || 0) > 0) c.push({ text: 'relay failed ' + num(nn(relay.failed)), cls: 'bad' });
    }
    c.push({ text: 'page samples ' + num(SAMPLES.length), cls: 'ok' });
    chips('viz-queue-chips', c);
    note.textContent = 'bars = current task-queue states from /api/telemetry/overview (+ relay inbox from /api/relay/stats) · '
      + 'trend = counted by THIS page every 30s since it loaded (the server keeps no public queue history) · '
      + 'in-memory queues are cleared on restart';
  }

  // ══════════════════════════════════════════════════════════════════════
  // 14 · PROVIDER AVAILABILITY — free-pool grid + circuit breakers
  // ══════════════════════════════════════════════════════════════════════
  function rAvail() {
    var note = el('viz-avail-note'), host = el('viz-avail-content'), br = el('viz-avail-breakers');
    var obs = (S.freeObs && Array.isArray(S.freeObs.pools)) ? S.freeObs.pools : null;
    var stt = (S.freeStatus && Array.isArray(S.freeStatus.pools)) ? S.freeStatus.pools : null;
    var measure = S.measure;

    if (!obs && !stt) {
      note.textContent = (arrived.freeObs || arrived.freeStatus)
        ? 'no free-pool payloads'
        : 'waiting for /api/free/observatory and /api/free/status…';
      host.innerHTML = '';
      br.innerHTML = '';
      return;
    }
    clearError('viz-avail');

    var byId = {};
    (obs || []).forEach(function (p) { byId[p.id] = Object.assign({}, p); });
    (stt || []).forEach(function (p) {
      byId[p.id] = Object.assign({}, byId[p.id] || {}, p);
    });
    var ids = Object.keys(byId);
    if (!ids.length) {
      note.textContent = 'the free-pool registry is empty — no pools configured on this gateway';
      host.innerHTML = '';
    } else {
      var rowsHtml = ids.map(function (id) {
        var p = byId[id];
        var status = p.status || 'unknown';
        var cls = status === 'ok' ? 'ok' : (status === 'degraded' ? 'degraded' : 'unknown');
        var lat = nn(p.ewma_latency_ms);
        var rpd = null;
        if (p.rpd && p.rpd.remaining !== undefined) rpd = nn(p.rpd.remaining);
        else rpd = nn(p.rpd_remaining);
        return '<tr>'
          + '<td><span class="viz-dot ' + cls + '"></span>' + esc(p.name || id) + '</td>'
          + '<td>' + esc(status) + '</td>'
          + '<td>' + (lat === null ? '—' : num(lat) + ' ms') + '</td>'
          + '<td>' + (nn(p.ok_count) === null ? '—' : num(nn(p.ok_count)) + '/' + num((nn(p.ok_count) || 0) + (nn(p.fail_count) || 0))) + '</td>'
          + '<td>' + (rpd === null ? '—' : num(rpd)) + '</td>'
          + '<td>' + (p.key_present === undefined ? '—' : (p.key_present ? 'yes' : 'no')) + '</td>'
          + '<td>' + (nn(p.models) === null ? '—' : num(nn(p.models))) + '</td>'
          + '</tr>';
      }).join('');
      host.innerHTML = '<table class="viz-tbl"><thead><tr>'
        + '<th>pool</th><th>status</th><th>ewma latency</th><th>ok/total</th>'
        + '<th>rpd left</th><th>key</th><th>models</th></tr></thead><tbody>'
        + rowsHtml + '</tbody></table>';
      note.textContent = 'status/latency/quota from /api/free/observatory + /api/free/status — '
        + '"unknown" means the pool has never been reached, which is not the same as down';
    }

    // circuit breakers from the measure door (cloud provider state)
    if (!measure) {
      br.innerHTML = '<span class="viz-chip">' + (arrived.measure
        ? 'no circuit-breaker payload' : 'circuit breakers: waiting for /api/observatory/measure…') + '</span>';
      return;
    }
    var breakers = (measure.reliability && Array.isArray(measure.reliability.breakers))
      ? measure.reliability.breakers : [];
    if (!breakers.length) {
      br.innerHTML = '<span class="viz-chip">no provider circuit state recorded — no provider has been '
        + 'exercised through the breaker yet (absent ≠ unavailable)</span>';
      return;
    }
    br.innerHTML = breakers.map(function (b) {
      var cls = b.state === 'OPEN' ? 'bad' : (b.state === 'HALF_OPEN' ? 'warn' : 'ok');
      return '<span class="viz-chip ' + cls + '">' + esc(b.provider) + ': ' + esc(b.state)
        + ' · ' + num(nn(b.failures)) + 'f/' + num(nn(b.successes)) + 's</span>';
    }).join('');
  }

  // ══════════════════════════════════════════════════════════════════════
  // 15 · EVENT TIMELINE — audit + upgrades + honey events, newest first
  // ══════════════════════════════════════════════════════════════════════
  function rEvents() {
    var note = el('viz-events-note'), host = el('viz-events-content');
    var items = [];
    var parts = [];

    var audit = (S.audit && Array.isArray(S.audit.rows)) ? S.audit.rows : null;
    if (audit) {
      parts.push('audit ' + audit.length);
      audit.forEach(function (r) {
        var ts = Date.parse(r.ts);
        if (isNaN(ts)) return;
        var cap = (r.action && (r.action.capability || r.action.kind)) || 'action';
        items.push({ t: ts, kind: 'audit', label: 'policy',
          text: String(r.verdict || '?') + ' · ' + cap + (r.rule ? ' · ' + r.rule : '') });
      });
    }
    var up = (S.upgrades && Array.isArray(S.upgrades.reports)) ? S.upgrades.reports : null;
    if (up) {
      parts.push('upgrades ' + up.length);
      up.forEach(function (r) {
        var ts = Date.parse(r.created_at || r.last_seen);
        if (isNaN(ts)) return;
        items.push({ t: ts, kind: 'upgrade', label: 'upgrade',
          text: String(r.action || '?') + ' · ' + String(r.node_id || '?') + ' · ' + String(r.verdict || '?')
            + (r.reason ? ' — ' + r.reason : '') });
      });
    }
    var hev = S.hiveEvents;
    if (hev && hev.ok === true) {
      var act = Array.isArray(hev.active_events) ? hev.active_events : [];
      var upc = Array.isArray(hev.upcoming_events) ? hev.upcoming_events : [];
      parts.push('honey events ' + (act.length + upc.length));
      act.concat(upc).forEach(function (e) {
        var ts = Date.parse(e.start_date);
        if (isNaN(ts)) return;
        items.push({ t: ts, kind: 'event', label: 'event',
          text: (e.badge || '') + ' ' + String(e.name || e.slug || '?') + ' — ' + num(e.multiplier)
            + '× (until ' + String(e.end_date || '?').slice(0, 10) + ')' });
      });
    }

    if (!items.length) {
      note.textContent = (audit || up || hev)
        ? 'no timestamped events in the fetched windows yet'
        : 'waiting for /api/policy/audit, /api/hive/upgrade-reports and /api/hive/events…';
      host.innerHTML = '';
      return;
    }
    clearError('viz-events');
    items.sort(function (a, b) { return b.t - a.t; });
    var shown = items.slice(0, 25);
    host.innerHTML = shown.map(function (it) {
      var d = new Date(it.t);
      var when = d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate())
        + ' ' + pad2(d.getHours()) + ':' + pad2(d.getMinutes());
      return '<li><time datetime="' + new Date(it.t).toISOString() + '">' + when + '</time>'
        + '<span class="kind ' + it.kind + '">' + esc(it.label) + '</span>'
        + '<span>' + esc(it.text) + '</span></li>';
    }).join('');
    note.textContent = 'newest first · merged from ' + parts.join(' · ')
      + ' · policy actors are masked by the door for non-admin readers';
  }

  // ══════════════════════════════════════════════════════════════════════
  // the registry — one ticker per interval bucket (rule 5)
  // ══════════════════════════════════════════════════════════════════════
  function build() {
    // 30s — the things that twitch
    add('/api/telemetry/overview', 30000, 'overview', 'viz-queue', [rQueue, rErr]);
    add('/api/relay/stats', 30000, 'relay', 'viz-queue', [rQueue]);
    add('/api/control/nodes', 30000, 'nodes', 'viz-gpu', [rGpu, rMem]);
    // 60s — the hive's own aggregates
    add('/api/hive/timeline?hours=48', 60000, 'timeline', 'viz-tps', [rTps, rErr]);
    add('/api/hive/perf', 60000, 'perf', 'viz-speed', [rSpeed]);
    add('/api/observatory/network', 60000, 'net', 'viz-topo', [rFlow, rTopo]);
    // 120s — the public request ledger + the measure door
    add('/api/provenance/requests?view=public&limit=300', 120000, 'prov', 'viz-flow',
      [rFlow, rProv, rLat, rSankey, rCost]);
    add('/api/provenance/stats?view=public&days=7', 120000, 'provStats', 'viz-lat', [rLat, rCost]);
    add('/api/observatory/measure?days=7', 120000, 'measure', 'viz-avail', [rAvail]);
    // 300s — slow-moving reference data
    add('/api/models', 300000, 'models', 'viz-speed', [rSpeed, rRadar]);
    add('/api/control/costs/summary', 300000, 'costs', 'viz-radar', [rRadar]);
    add('/api/free/observatory', 300000, 'freeObs', 'viz-avail', [rAvail]);
    add('/api/free/status', 300000, 'freeStatus', 'viz-avail', [rAvail]);
    add('/api/policy/audit?limit=40', 300000, 'audit', 'viz-events', [rEvents]);
    add('/api/hive/upgrade-reports?limit=10', 300000, 'upgrades', 'viz-events', [rEvents]);
    add('/api/hive/events', 300000, 'hiveEvents', 'viz-events', [rEvents]);
  }

  function start() {
    if (global.Chart) {
      Chart.defaults.color = '#9db2c8';
      Chart.defaults.font.size = 10;
    }
    build();
    resume();
    document.addEventListener('visibilitychange', function () {
      if (document.hidden) pause(); else resume();
    });
    global.requestAnimationFrame(flowFrame);
    // the KPI strip binds through the ONE stats binding (hivv-live);
    // the shared nav loads/starts it — nothing here fetches /api/hivv/stats
    // a second time on its own.
  }

  global.Viz = {
    start: start, pause: pause, resume: resume,
    _sources: REG, _state: S, _arrived: arrived, _samples: SAMPLES
  };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', start);
  } else {
    start();
  }
})(window);
