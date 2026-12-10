/**
 * HIVV Track — what every bee is doing.
 * ---------------------------------------------------------------------------
 * ONE row per bee; ONE click for the whole story: the ten categories
 * (identity · model · capabilities · performance · quality · reliability ·
 * cost · trust · activity · collaboration) and the fifteen metrics, composed
 * from endpoints that already exist. No new backend, no fiction.
 *
 * LAWS this file keeps:
 *   · null means NO DATA, never 0 — every unknown renders as — (muted).
 *   · operator-gated detail degrades to a NERVOUS note ("operator view
 *     required"), never to an empty box that looks like zero.
 *   · percentiles are exact within the window actually fetched, and say so.
 *   · never bind to a fabricated endpoint (the Math.random() agent pages,
 *     the demo node store, the stub that shadows the real router).
 *   · polling pauses when the tab is hidden (observatory law).
 *
 * Sources (all public unless noted):
 *   roster   /api/control/nodes · /api/hive/perf · /api/hive/leaderboard
 *   hive     /api/telemetry/overview · /api/policy/stats · /api/policy/audit
 *            /api/hivv/stats (via hivv-live for the KPI strip)
 *   actions  the management strip under the detail head: LINKS (never fetches)
 *            to the doors that manage this bee — capabilities · identity ·
 *            trust · honey · perf · incidents · tasks · provenance · pulse ·
 *            errors · logs. The per-bee GUARD door has no public view, so it
 *            is a note with the CLI command, never a link that can only 401.
 *   detail   /api/control/nodes/:id · /api/identity/:id · /api/identity/trust/:id
 *            /api/capabilities/node/:id · /api/hive/honey/:id
 *            (the per-bee GUARD door is operator-only and NEVER fetched here —
 *             see the console law below)
 *            /api/control/incidents?node_id= · /api/provenance/requests?node=&view=public
 *            /api/pulse/node/:id · /api/errors/recent?node= · /api/control/logs?node=
 *            /api/proposals (page-level, for real collaboration edges)
 */
(function () {
  'use strict';

  var ROSTER_MS = 20000;   // 5 requests / cycle
  var DETAIL_MS = 30000;   // ~11 requests / cycle when open
  var state = {
    nodes: [], perfByNode: {}, rankByNode: {},
    open: null, detail: null, detailAt: 0,
    proposals: null, proposalsAt: 0,
    audit: null, auditAt: 0,
    timer: null
  };

  // ── helpers ──────────────────────────────────────────────────────────────
  function $(id) { return document.getElementById(id); }
  function esc(s) {
    if (s === null || s === undefined || s === '') return '';
    var d = document.createElement('div');
    d.textContent = String(s);
    return d.innerHTML;
  }
  // null → muted —, never 0. A measured 0 still prints 0.
  function dash(v) {
    if (v === null || v === undefined || v === '') return '<span class="tr-dim">—</span>';
    return esc(v);
  }
  function num(v, digits) {
    if (v === null || v === undefined || v === '' || isNaN(v)) return dash(null);
    return Number(v).toLocaleString(undefined, { maximumFractionDigits: digits === undefined ? 0 : digits });
  }
  function ms(v) {
    if (v === null || v === undefined || isNaN(v)) return dash(null);
    if (v < 1000) return Math.round(v) + ' ms';
    if (v < 60000) return (v / 1000).toFixed(1) + ' s';
    return Math.floor(v / 60000) + 'm ' + Math.round((v % 60000) / 1000) + 's';
  }
  function ago(ts) {
    if (!ts) return dash(null);
    var s = Math.max(0, (Date.now() - ts) / 1000);
    if (s < 60) return Math.round(s) + 's ago';
    if (s < 3600) return Math.round(s / 60) + 'm ago';
    if (s < 86400) return Math.round(s / 3600) + 'h ago';
    return Math.round(s / 86400) + 'd ago';
  }
  function pct(v) {
    if (v === null || v === undefined || isNaN(v)) return dash(null);
    return (v * 100).toFixed(v * 100 < 10 ? 1 : 0) + '%';
  }
  // safe fetch: never throws; carries status so the UI can degrade honestly.
  async function get(url) {
    try {
      var r = await fetch(url, { cache: 'no-store' });
      var text = await r.text();
      var data = null;
      try { data = JSON.parse(text); } catch (_) { data = null; }
      if (r.status === 401 || r.status === 403) return { denied: true, status: r.status };
      if (!r.ok) return { error: true, status: r.status, data: data };
      return { data: data, status: r.status };
    } catch (e) {
      return { error: true, status: 0, data: null };
    }
  }
  function kv(k, v) {
    return '<div class="tr-kv"><span class="k">' + esc(k) + '</span><span class="v">' + v + '</span></div>';
  }
  function tag(text, cls) {
    return '<span class="tr-tag ' + (cls || 'mut') + '">' + esc(text) + '</span>';
  }
  // nearest-rank percentile over a numeric window — exact within that window.
  function pctl(arr, q) {
    if (!arr.length) return null;
    var s = arr.slice().sort(function (a, b) { return a - b; });
    var i = Math.max(0, Math.ceil(q * s.length) - 1);
    return s[i];
  }

  // ── hive strip: the task metrics that are hive-wide by nature ────────────
  async function loadHiveStrip() {
    var el = $('tr-hive-strip');
    var ov = await get('/api/telemetry/overview');
    var ps = await get('/api/policy/stats');
    var chips = [];

    var q = (ov.data && ov.data.queues) || null;
    if (q) state.queues = q;
    if (q && q.by_state) {
      chips.push(chip('tasks queued', q.by_state.queued, 'task-queue live'));
      chips.push(chip('tasks running', q.by_state.running, 'task-queue live'));
      chips.push(chip('tasks done', q.by_state.done, 'task-queue live'));
      chips.push(chip('tasks failed', q.by_state.failed, 'task-queue live'));
      chips.push(chip('tasks rejected', q.by_state.rejected, 'task-queue live'));
    } else {
      chips.push(gapChip('task queue', 'unreachable'));
    }
    // the Phase-3 attributions, now measured by the queue itself
    if (q && q.retry && q.retry.finished) {
      chips.push(chip('retries (of ' + q.retry.finished + ' finished)', Math.round(q.retry.rate * 100) + '%', 'task-queue stats'));
    }
    if (q && q.wait_ms && q.wait_ms.n) {
      chips.push(chip('wait p50/p95', Math.round(q.wait_ms.p50) + '/' + Math.round(q.wait_ms.p95) + ' ms', 'task-queue stats'));
    }
    if (q && q.duration_ms && q.duration_ms.n) {
      chips.push(chip('task duration p95', Math.round(q.duration_ms.p95) + ' ms', 'task-queue stats'));
    }
    if (q && q.by_home && Object.keys(q.by_home).length) {
      var homes = Object.keys(q.by_home);
      var hdone = 0, htot = 0;
      homes.forEach(function (h) { hdone += q.by_home[h].done; htot += q.by_home[h].total; });
      chips.push(chip('cross-home (' + homes.join(', ') + ')', hdone + '/' + htot + ' done', 'metadata.home'));
    } else {
      chips.push(gapChip('cross-home tasks', 'none in window'));
    }
    if (q && q.policy_holds && q.policy_holds.total) {
      chips.push(chip('held for a human', q.policy_holds.auth + ' auth · ' + q.policy_holds.other + ' other', 'interrupt()'));
    }

    if (ps.data && typeof ps.data.pending === 'number') {
      state.pending = ps.data.pending;
      chips.push(chip('waiting for human approval', ps.data.pending, 'policy grants'));
    } else {
      chips.push(gapChip('pending approvals', 'unreachable'));
    }

    // policy rejections: the audit chain is the only honest source (a window)
    if (state.audit) {
      var den = 0, tot = 0;
      state.audit.forEach(function (a) { tot++; if ((a.verdict || '').toLowerCase() === 'deny') den++; });
      chips.push(chip('policy denials (last ' + tot + ' decisions)', den, 'audit chain'));
    } else {
      chips.push(gapChip('policy denials', 'loading…'));
    }

    el.innerHTML = chips.join('');
  }
  function chip(label, value, src) {
    var v = (value === null || value === undefined) ? '—'
      : (typeof value === 'string' ? value : num(value));
    return '<span class="tr-chip" title="source: ' + esc(src) + '">' + esc(label) + ': <b>' + v + '</b></span>';
  }
  function gapChip(label, why) {
    return '<span class="tr-chip gap" title="not yet instrumented">' + esc(label) + ': <b>' + esc(why) + '</b></span>';
  }

  // ── audit window (page-level, used by strip + scoreboard) ────────────────
  async function loadAudit() {
    if (state.audit && Date.now() - state.auditAt < 60000) return;
    var r = await get('/api/policy/audit?limit=100');
    if (r.data) {
      state.audit = r.data.audit || r.data.rows || r.data.entries || (Array.isArray(r.data) ? r.data : []);
      state.auditAt = Date.now();
    }
  }

  // ── roster ───────────────────────────────────────────────────────────────
  async function loadRoster() {
    var nr = await get('/api/control/nodes');
    var pr = await get('/api/hive/perf');
    var lr = await get('/api/hive/leaderboard?window=week&limit=50');

    if (nr.data && Array.isArray(nr.data.nodes)) state.nodes = nr.data.nodes;
    if (pr.data && Array.isArray(pr.data.samples)) {
      var m = {};
      pr.data.samples.forEach(function (s) {
        if (!m[s.node_id]) m[s.node_id] = { tps: 0, ttfb: null, ok: 0, err: 0, rows: [] };
        var b = m[s.node_id];
        b.rows.push(s);
        if ((s.ewma_tps || 0) > b.tps) b.tps = s.ewma_tps;
        if (s.ewma_ttfb_ms != null && (b.ttfb === null || s.ewma_ttfb_ms < b.ttfb)) b.ttfb = s.ewma_ttfb_ms;
        b.ok += s.ok_count || 0;
        b.err += s.err_count || 0;
      });
      state.perfByNode = m;
    }
    if (lr.data && Array.isArray(lr.data.bees)) {
      var rb = {};
      lr.data.bees.forEach(function (b) { rb[b.node_id] = b; });
      state.rankByNode = rb;
    }
    renderRoster();
    $('tr-live').setAttribute('data-live', '1');
    $('tr-live').textContent = 'live · updated ' + new Date().toLocaleTimeString();
  }

  function renderRoster() {
    var tb = $('tr-roster').querySelector('tbody');
    if (!state.nodes.length) {
      tb.innerHTML = '<tr><td colspan="9" class="tr-empty">no bees registered</td></tr>';
      $('tr-roster-count').textContent = '';
      return;
    }
    var rows = state.nodes.slice().sort(function (a, b) {
      var rank = { online: 0, stressed: 1 };
      return (rank[a.status] === undefined ? 2 : rank[a.status]) - (rank[b.status] === undefined ? 2 : rank[b.status])
        || a.name.localeCompare(b.name);
    });
    $('tr-roster-count').textContent = rows.length + ' bees';

    tb.innerHTML = rows.map(function (n) {
      var perf = state.perfByNode[n.id] || {};
      var rk = state.rankByNode[n.id];
      var models = (n.local_models || []).map(function (m) { return m.model; });
      var modelCell = models.length
        ? esc(models[0]) + (models.length > 1 ? ' <span class="tr-dim">+' + (models.length - 1) + '</span>' : '')
        : dash(null);
      var now = n.work_status
        ? '<span class="tr-now" title="' + esc(n.work_status) + '">' + esc(n.work_status) + '</span>'
        : dash(null);
      var util = (n.metrics && n.metrics.workers)
        ? ((n.metrics.active_jobs || 0) + '/' + n.metrics.workers)
        : dash(null);
      var open = state.open === n.id ? ' open' : '';
      return '<tr class="tr-row' + open + '" data-bee="' + esc(n.id) + '">'
        + '<td><span class="tr-dot ' + esc(n.status === 'online' ? 'online' : n.status === 'stressed' ? 'stressed' : 'offline') + '"></span>'
        + '<b>' + esc(n.name) + '</b> <span class="tr-dim tr-mono">' + esc((n.version || '').slice(0, 9)) + '</span></td>'
        + '<td class="tr-dim">' + (n.location ? esc([n.location.city, n.location.region].filter(Boolean).join(', ') || n.location.country || '') + (n.location.country && (n.location.city || n.location.region) ? ', ' + esc(n.location.country_code || '') : '') : dash(null)) + '</td>'
        + '<td>' + modelCell + '</td>'
        + '<td>' + now + '</td>'
        + '<td class="tr-num">' + (perf.tps ? perf.tps.toFixed(1) : dash(null)) + '</td>'
        + '<td class="tr-num">' + (perf.ttfb != null ? ms(perf.ttfb) : dash(null)) + '</td>'
        + '<td class="tr-num">' + (perf.ok || perf.err ? num(perf.ok) + '/' + num(perf.err) : dash(null)) + '</td>'
        + '<td class="tr-num">' + util + '</td>'
        + '<td>' + (rk ? tag(rk.bee_rank, 'ok') + ' <span class="tr-dim">' + num(rk.honey) + '</span>' : dash(null)) + '</td>'
        + '</tr>';
    }).join('');
  }

  // ── detail: the ten categories + the fifteen metrics ─────────────────────
  async function openBee(id) {
    state.open = id;
    location.hash = 'bee=' + encodeURIComponent(id);
    $('tr-detail').classList.add('show');
    $('tr-d-name').textContent = id;
    $('tr-d-sub').textContent = 'loading…';
    $('tr-d-actions').innerHTML = '';
    renderRoster();
    await loadDetail(true);
    $('tr-detail').scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  function closeBee() {
    state.open = null;
    state.detail = null;
    location.hash = '';
    $('tr-detail').classList.remove('show');
    renderRoster();
  }

  async function loadDetail(force) {
    var id = state.open;
    if (!id) return;
    if (!force && Date.now() - state.detailAt < DETAIL_MS) return;

    // proposals power the REAL collaboration edges — page-level cache
    if (!state.proposals || Date.now() - state.proposalsAt > 120000) {
      var pp = await get('/api/proposals?limit=500');
      if (pp.data) {
        state.proposals = pp.data.proposals || pp.data.items || (Array.isArray(pp.data) ? pp.data : []);
        state.proposalsAt = Date.now();
      }
    }

    var urls = {
      node: '/api/control/nodes/' + encodeURIComponent(id),
      identity: '/api/identity/' + encodeURIComponent(id),
      trust: '/api/identity/trust/' + encodeURIComponent(id),
      caps: '/api/capabilities/node/' + encodeURIComponent(id),
      honey: '/api/hive/honey/' + encodeURIComponent(id),
      // THE CONTRIBUTION SCORE — honey broken down by WHAT it was earned
      // from, so a bee's total says what it is made of rather than only
      // how big it is. Public door, same cache, same identity as honey.
      contribution: '/api/hive/contribution/' + encodeURIComponent(id),
      incidents: '/api/control/incidents?node_id=' + encodeURIComponent(id) + '&limit=5',
      prov: '/api/provenance/requests?node=' + encodeURIComponent(id) + '&limit=200&view=public',
      pulse: '/api/pulse/node/' + encodeURIComponent(id),
      errors: '/api/errors/recent?node=' + encodeURIComponent(id) + '&limit=10',
      logs: '/api/control/logs?node=' + encodeURIComponent(id) + '&limit=20',
      tasks: '/api/telemetry/tasks?worker=' + encodeURIComponent(id) + '&limit=100',
      edges: '/api/collaboration/edges?node=' + encodeURIComponent(id)
    };
    var keys = Object.keys(urls);
    var results = await Promise.all(keys.map(function (k) { return get(urls[k]); }));
    var d = {};
    keys.forEach(function (k, i) { d[k] = results[i]; });
    if (state.open !== id) return; // user closed while we were fetching
    state.detail = d;
    state.detailAt = Date.now();
    renderDetail(id, d);
  }

  function deniedNote(what) {
    return '<div class="tr-degraded">🔒 ' + esc(what) + ' — operator view required (run from the hub, or pass X-Control-Token)</div>';
  }

  function renderDetail(id, d) {
    var node = (d.node.data) || {};
    var rosterNode = state.nodes.filter(function (n) { return n.id === id; })[0] || node;
    var perf = state.perfByNode[id];
    var rk = state.rankByNode[id];

    $('tr-d-name').textContent = '🐝 ' + (node.name || id);
    $('tr-d-sub').textContent =
      (node.status || '?') + ' · hb ' + (node.heartbeat_age_s != null ? node.heartbeat_age_s + 's' : '—') +
      ' · ' + (node.location ? (node.location.city || node.location.country || '') : '') +
      (rk ? ' · ' + rk.bee_rank : '');

    var html = [];

    // the public provenance ledger for this bee — hoisted because both the
    // action strip's quality metric (below) and Activity read it.
    var prov = d.prov.data;
    var provRows = prov && Array.isArray(prov.data) ? prov.data : [];

    // ── the management action strip (links, never fetches) ────────────────
    renderActions(id, node);

    // ── the 15-metric scoreboard ───────────────────────────────────────────
    html.push(renderScoreboard(id, d, node, perf));

    // ── the ten categories ─────────────────────────────────────────────────
    var cats = [];

    // 1 · IDENTITY
    var ident = d.identity.data || {};
    var idRows = '';
    idRows += kv('agent id', '<b>' + esc(node.node_id || id) + '</b>');
    idRows += kv('owner', dash(node.owner || null) + ' <span class="tr-dim tr-note" style="display:inline">bees carry no owner field yet (Phase 3)</span>');
    idRows += kv('home', node.location
      ? esc([node.location.city, node.location.region, node.location.country].filter(Boolean).join(', '))
      : dash(null));
    var addrs = [];
    if (node.public_ip) addrs.push('<span class="tr-mono">' + esc(node.public_ip) + '</span>');
    if (node.lan_ip && node.lan_ip !== node.public_ip) addrs.push((node.public_ip ? 'lan ' : '') + '<span class="tr-mono">' + esc(node.lan_ip) + '</span>');
    if (node.tailscale_ip) addrs.push('ts <span class="tr-mono">' + esc(node.tailscale_ip) + '</span>');
    idRows += kv('address', addrs.length ? addrs.join(' · ') : dash(null));
    idRows += kv('cli version', node.version ? esc(node.version) + ' <span class="tr-dim">' + esc(node.version_date || '') + '</span>' : dash(null));
    idRows += kv('registered', node.registered_at ? ago(node.registered_at) : dash(null));
    idRows += kv('last heartbeat', node.last_heartbeat ? ago(node.last_heartbeat) + ' <span class="tr-dim">(' + num(node.heartbeat_age_s) + 's)</span>' : dash(null));
    if (ident.principal) {
      idRows += kv('signed principal', '<span class="tr-mono">' + esc(ident.principal) + '</span>');
      idRows += kv('key', esc(ident.algorithm || '') + ' · bound ' + (ident.bound_at ? ago(ident.bound_at * 1000) : '—') + ' via ' + esc(ident.bound_via || '—'));
    } else if (d.identity.error) {
      idRows += kv('signed identity', dash(null));
    }
    cats.push(cat('Identity', idRows));

    // 2 · MODEL
    var models = node.local_models || [];
    var mRows = '';
    if (models.length) {
      mRows += '<table class="tr-mini"><tr><th>provider</th><th>model</th><th class="tr-num">port</th><th class="tr-num">ctx</th></tr>'
        + models.map(function (m) {
          return '<tr><td>' + esc(m.provider || '') + '</td><td>' + esc(m.model || '') + '</td>'
            + '<td class="tr-num">' + dash(m.port) + '</td><td class="tr-num">' + dash(m.ctx_slot) + '</td></tr>';
        }).join('') + '</table>';
    } else {
      mRows += '<div class="tr-empty">no local models served</div>';
    }
    if (perf && perf.rows && perf.rows.length) {
      mRows += '<table class="tr-mini"><tr><th>model (measured)</th><th class="tr-num">t/s</th><th class="tr-num">latency</th><th class="tr-num">TTFT</th><th class="tr-num">n</th></tr>'
        + perf.rows.map(function (s) {
          return '<tr><td>' + esc(s.model) + ' <span class="tr-dim">' + esc(s.via) + '</span></td>'
            + '<td class="tr-num">' + num(s.ewma_tps, 1) + '</td>'
            + '<td class="tr-num">' + ms(s.ewma_latency_ms) + '</td>'
            + '<td class="tr-num">' + ms(s.ewma_ttfb_ms) + '</td>'
            + '<td class="tr-num">' + num(s.samples) + '</td></tr>';
        }).join('') + '</table>';
    }
    var identManifest = ident.manifest;
    if (identManifest && identManifest.local_models) {
      mRows += kv('signed manifest', tag('seq ' + num(identManifest.seq), 'ok') + ' <span class="tr-dim">verified ' + (identManifest.verified_at ? ago(identManifest.verified_at * 1000) : '—') + '</span>');
    }
    cats.push(cat('Model', mRows));

    // 3 · CAPABILITIES
    var cap = d.caps.data || {};
    var cRows = '';
    cRows += kv('capabilities', cap.capabilities && cap.capabilities.length
      ? '<div class="tr-chips">' + cap.capabilities.map(function (c) { return tag(c, 'ok'); }).join('') + '</div>'
      : dash(null));
    cRows += kv('tools', cap.tools && cap.tools.length
      ? '<div class="tr-chips">' + cap.tools.map(function (t) { return tag(t); }).join('') + '</div>'
      : dash(null));
    cRows += kv('privacy tier', cap.privacy_tier ? tag(cap.privacy_tier, cap.privacy_tier === 'local' ? 'ok' : 'mut') : dash(null));
    cRows += kv('volunteer', cap.volunteer === true ? tag('yes', 'ok') : cap.volunteer === false ? tag('no', 'mut') : dash(null));
    if (identManifest && cap.tools) {
      var same = JSON.stringify((identManifest.tools || []).slice().sort()) === JSON.stringify((cap.tools || []).slice().sort());
      cRows += kv('manifest vs roster', same ? tag('signed tools match', 'ok') : tag('differs — inspect', 'warn'));
    }
    cats.push(cat('Capabilities', cRows));

    // 4 · PERFORMANCE
    var pRows = '';
    var met = node.metrics || {};
    pRows += kv('cpu / mem', (met.cpu_percent != null ? num(met.cpu_percent, 1) + '%' : '—') + ' / ' + (met.mem_percent != null ? num(met.mem_percent, 1) + '%' : '—'));
    pRows += kv('active jobs / workers', (met.active_jobs != null ? num(met.active_jobs) : '—') + ' / ' + (met.workers != null ? num(met.workers) : '—'));
    pRows += kv('tokens/s (bee)', node.stats && node.stats.tokens_per_sec != null ? num(node.stats.tokens_per_sec, 1) : dash(null));
    pRows += kv('requests routed', node.requests_today != null ? num(node.requests_today) + ' <span class="tr-dim">today</span>' : dash(null));
    if (perf) {
      pRows += kv('measured t/s (best model)', perf.tps ? num(perf.tps, 1) : dash(null));
      pRows += kv('measured TTFT (best)', perf.ttfb != null ? ms(perf.ttfb) : dash(null));
    }
    var gpus = node.gpus || [];
    if (gpus.length) {
      pRows += kv('gpu', gpus.map(function (g) {
        return esc(g.name) + ' <span class="tr-dim">' + num(g.util_pct) + '% · ' + num(g.mem_used_mb) + '/' + num(g.mem_total_mb) + 'MB</span>';
      }).join('<br>'));
    }
    cats.push(cat('Performance', pRows));

    // 5 · QUALITY
    var st = node.stats || {};
    var done = st.tasks_completed, failed = st.tasks_failed;
    var rate = (done + failed) > 0 ? (done / (done + failed)) : null;
    var qRows = '';
    qRows += kv('tasks completed', done != null ? '<b>' + num(done) + '</b>' : dash(null));
    qRows += kv('tasks failed', failed != null ? num(failed) : dash(null));
    qRows += kv('task success rate', rate != null ? '<b>' + pct(rate) + '</b>' : dash(null) + ' <span class="tr-dim">(no tasks recorded)</span>');
    if (perf) {
      qRows += kv('served ok / err', (perf.ok || perf.err) ? num(perf.ok) + ' / ' + num(perf.err) + ' <span class="tr-dim">(' + pct(perf.ok + perf.err ? perf.ok / (perf.ok + perf.err) : null) + ')</span>' : dash(null));
    }
    var ratings = node.human_ratings || [];
    if (ratings.length) {
      var avg = ratings.reduce(function (a, r) { return a + (r.score || r.rating || 0); }, 0) / ratings.length;
      qRows += kv('human ratings', '<b>' + avg.toFixed(1) + '/10</b> <span class="tr-dim">from ' + ratings.length + ' human' + (ratings.length > 1 ? 's' : '') + '</span>');
    }
    if (node.exam_summary) qRows += kv('brain exam', esc(JSON.stringify(node.exam_summary).slice(0, 60)));
    if (node.quality_score != null) qRows += kv('quality score', num(node.quality_score));
    // THE LEDGER RATE — the durable, per-bee success rate over the window
    // actually fetched (public provenance view). Exact within that window,
    // and it says so; no rows is no data, never 100% and never 0%.
    qRows += kv('ledger success rate', provRows.length
      ? '<b>' + pct(provRows.filter(function (r) { return r.success === true; }).length / provRows.length)
        + '</b> <span class="tr-dim">last ' + provRows.length + ' requests · exact within window · public provenance</span>'
      : dash(null) + ' <span class="tr-dim">(no requests in the public ledger window)</span>');
    cats.push(cat('Quality', qRows));

    // 6 · RELIABILITY
    var rRows = '';
    rRows += kv('status', node.status === 'online' ? tag('online', 'ok') : node.status === 'stressed' ? tag('stressed', 'warn') : tag(node.status || 'unknown', node.status ? 'bad' : 'mut'));
    rRows += kv('availability (heartbeat)', node.heartbeat_age_s != null
      ? (node.heartbeat_age_s < 180 ? tag('live · ' + node.heartbeat_age_s + 's', 'ok') : tag('stale · ' + Math.round(node.heartbeat_age_s / 60) + 'm', 'warn'))
      : dash(null));
    var pul = d.pulse.data;
    if (pul && Array.isArray(pul.availability) && pul.availability.length) {
      var cells = pul.availability.filter(function (c) { return c && c.p != null; });
      if (cells.length) {
        var mean = cells.reduce(function (a, c) { return a + c.p; }, 0) / cells.length;
        rRows += kv('availability forecast', '<b>' + pct(mean) + '</b> <span class="tr-dim">typical week (PULSE)</span>');
      }
    }
    if (node.quarantined) rRows += kv('quarantine', tag('QUARANTINED — ' + (node.quarantined.reason || ''), 'bad'));
    if (node.flap_events && node.flap_events.length) rRows += kv('flap events', num(node.flap_events.length));
    var inc = d.incidents.data;
    if (d.incidents.denied) rRows += kv('incidents', '<span class="tr-dim">operator only</span>');
    else if (inc && Array.isArray(inc.incidents) && inc.incidents.length) {
      rRows += kv('incidents', '<table class="tr-mini"><tr><th>when</th><th>sev</th><th>what</th></tr>'
        + inc.incidents.slice(0, 5).map(function (i) {
          var sev = i.severity === 'critical' || i.severity === 'high' ? 'bad' : i.severity === 'medium' ? 'warn' : 'mut';
          return '<tr><td class="tr-dim">' + ago(Date.parse(i.detected_at)) + '</td><td>' + tag(i.severity, sev) + '</td><td>' + esc(i.title || i.incident_type) + '</td></tr>';
        }).join('') + '</table>');
    } else {
      rRows += kv('incidents', inc ? tag('none recorded', 'ok') : dash(null));
    }
    var errs = d.errors.data;
    if (errs && Array.isArray(errs.data) && errs.data.length) {
      rRows += kv('recent errors', '<table class="tr-mini"><tr><th>when</th><th>class</th><th>error</th></tr>'
        + errs.data.slice(0, 5).map(function (e2) {
          return '<tr><td class="tr-dim">' + ago(Date.parse(e2.ts || e2.timestamp)) + '</td><td>' + esc(e2.error_class || '—') + '</td><td>' + esc((e2.error || '').slice(0, 70)) + '</td></tr>';
        }).join('') + '</table>');
    } else {
      rRows += kv('recent errors', errs && errs.data ? tag('none in ring', 'ok') : dash(null));
    }
    if (node.circuit_breakers && node.circuit_breakers.length) {
      rRows += kv('circuit breakers', node.circuit_breakers.map(function (b) {
        return esc(b.key || b.model || '') + ' ' + tag(b.state || 'unknown', (b.state === 'open' ? 'bad' : 'ok'));
      }).join(' '));
    }
    cats.push(cat('Reliability', rRows));

    // 7 · COST
    var costRows = '';
    var cost = st.total_cost;
    var tokens = st.total_tokens_processed;
    costRows += kv('cost (measured)', cost != null ? '<b>$' + Number(cost).toFixed(4) + '</b>' : dash(null));
    costRows += kv('tokens processed', tokens != null ? num(tokens) : dash(null));
    if (done > 0 && cost != null) {
      costRows += kv('cost per completed task', '<b>$' + (cost / done).toFixed(6) + '</b> <span class="tr-dim">donated compute measures $0</span>');
    } else {
      costRows += kv('cost per completed task', dash(null) + ' <span class="tr-dim">(no completed tasks to divide by)</span>');
    }
    costRows += kv('resource usage', (met.cpu_percent != null ? 'cpu ' + num(met.cpu_percent, 1) + '%' : '') +
      (met.mem_percent != null ? ' · mem ' + num(met.mem_percent, 1) + '%' : '') +
      (met.disk_pct != null ? ' · disk ' + num(met.disk_pct, 1) + '%' : '') || dash(null));
    costRows += kv('cost rollup', '<span class="tr-dim">per-node $ rollup lands in Phase 2</span>');
    cats.push(cat('Cost', costRows));

    // 8 · TRUST
    var tRows = '';
    var tr = d.trust.data;
    if (tr && tr.overall != null) {
      tRows += kv('identity trust', '<b>' + num(tr.overall) + '/100</b> <span class="tr-dim">' + esc(tr.honey_rank || '') + '</span>');
      var dims = tr.dimensions || {};
      tRows += kv('dimensions', Object.keys(dims).map(function (k) {
        return esc(k) + ' ' + (dims[k] == null ? '—' : num(dims[k]));
      }).join(' · '));
    } else if (d.trust.denied) {
      tRows += kv('identity trust', '<span class="tr-dim">operator only</span>');
    } else {
      tRows += kv('identity trust', dash(null));
    }
    // CONSOLE LAW (the observatory lesson, AGENTS.md): the per-bee GUARD
    // door is operator-only with NO public view — asking for it from a browser
    // can only ever produce 401 noise on every refresh, and there is no
    // credential in a browser to upgrade to. So we never ask; the note says
    // why. Public trust comes from /api/identity/trust/:id above.
    tRows += kv('GUARD signals', deniedNote('per-bee anomaly detail'));
    tRows += kv('law', '<span class="tr-dim">trust is intelligence, never authorization</span>');
    if (rk) tRows += kv('contribution', '<b>' + esc(rk.bee_rank) + '</b> <span class="tr-dim">' + num(rk.honey) + ' honey · streak ' + num(rk.streak_days) + 'd</span>');
    else {
      var honey = d.honey.data;
      if (honey && honey.honey != null) tRows += kv('contribution', '<b>' + esc(honey.rank || '—') + '</b> <span class="tr-dim">' + num(honey.honey) + ' honey</span>');
    }
    // WHAT the contribution was made of — the score read by kind. A kind
    // this bee has never earned is ABSENT from the list, never a zero:
    // never having run a benchmark is not a measurement of zero benchmarks.
    var mix = d.contribution && d.contribution.data;
    if (mix && mix.ok && mix.kinds && mix.kinds.length) {
      var chips = mix.kinds.map(function (k) {
        return '<span class="tr-chip" title="' + esc(k.events) + ' event(s) · '
          + esc(Math.round((k.share || 0) * 1000) / 10) + '% of total honey">'
          + esc(k.kind) + ' <b>' + num(k.amount) + '</b></span>';
      }).join(' ');
      tRows += kv('contribution mix', chips
        + ' <span class="tr-dim">· ' + mix.earned_kinds + ' of '
        + mix.known_kinds + ' kinds earned</span>');
    } else if (mix && mix.ok === false) {
      tRows += kv('contribution mix', '<span class="tr-dim">'
        + esc(mix.reason || 'unavailable') + '</span>');
    }
    tRows += kv('policy compliance', '<span class="tr-dim">the audit chain is principal-scoped, not bee-scoped (Phase 3)</span>');
    cats.push(cat('Trust', tRows));

    // 9 · ACTIVITY
    var aRows = '';
    aRows += kv('current task', node.work_status
      ? '<b>' + esc(node.work_status) + '</b>' + (node.current_problem_id ? ' <span class="tr-dim">#' + esc(node.current_problem_id) + '</span>' : '') + (node.last_status_update ? '<br><span class="tr-dim">' + ago(node.last_status_update) + '</span>' : '')
      : dash(null) + ' <span class="tr-dim">(bee reported nothing)</span>');
    aRows += kv('active jobs', met.active_jobs != null ? num(met.active_jobs) + ' / ' + num(met.workers) + ' workers' : dash(null));
    aRows += kv('previous tasks', '<span class="tr-dim">per-request history below · durable ledger</span>');

    if (provRows.length) {
      aRows += '<table class="tr-mini"><tr><th>when</th><th>model</th><th class="tr-num">dur</th><th class="tr-num">tok</th><th class="tr-num">$</th><th>ok</th></tr>'
        + provRows.slice(0, 10).map(function (r) {
          return '<tr><td class="tr-dim">' + ago(Date.parse(r.started_at || r.created_at)) + '</td>'
            + '<td>' + esc(r.model || '—') + '</td>'
            + '<td class="tr-num">' + ms(r.duration_ms) + '</td>'
            + '<td class="tr-num">' + num(r.total_tokens) + '</td>'
            + '<td class="tr-num">' + (r.cost_usd != null ? '$' + Number(r.cost_usd).toFixed(4) : '—') + '</td>'
            + '<td>' + (r.success ? tag('ok', 'ok') : tag('err', 'bad')) + '</td></tr>';
        }).join('') + '</table>';
      aRows += kv('ledger window', '<span class="tr-dim">last ' + provRows.length + ' request' + (provRows.length > 1 ? 's' : '') + ' served</span>');
    } else if (prov) {
      aRows += kv('request history', tag('none in ledger for this bee', 'mut'));
    } else {
      aRows += kv('request history', dash(null));
    }

    var logs = d.logs.data;
    if (logs && Array.isArray(logs.logs) && logs.logs.length) {
      aRows += kv('this-boot ring', '<span class="tr-dim">' + logs.logs.length + ' entries · node-filtered</span>');
    } else if (logs) {
      aRows += kv('this-boot ring', tag('empty (cleared on restart)', 'mut'));
    }
    cats.push(cat('Activity', aRows));

    // 10 · COLLABORATION — real edges only: proposal votes + human ratings
    var colRows = '';
    var propScan = collaborationFor(id);
    var ed = d.edges && d.edges.data;
    var edgeList = ed && Array.isArray(ed.edges) ? ed.edges : null;
    var peers = edgeList ? edgeList.map(function (e) { return e.a === id ? e.b : e.a; }) : propScan.peers;
    var votes = edgeList ? edgeList.reduce(function (a, e) { return a + e.votes; }, 0) : propScan.votes;
    var jobs = edgeList ? edgeList.reduce(function (a, e) { return a + e.jobs; }, 0) : 0;
    colRows += kv('proposals authored', propScan.authored ? num(propScan.authored) : dash(null));
    colRows += kv('review votes cast', votes ? '<b>' + num(votes) + '</b>' : dash(null));
    colRows += kv('job pairs (origin ↔ worker)', jobs ? '<b>' + num(jobs) + '</b>' : dash(null));
    colRows += kv('worked with (bees)', peers.length
      ? '<div class="tr-chips">' + peers.map(function (p) { return tag(p, 'ok'); }).join('') + '</div>'
      : dash(null) + ' <span class="tr-dim">no shared reviews or jobs yet</span>');
    var humans = [];
    if (ratings.length) humans.push(tag(ratings.length + ' human rating' + (ratings.length > 1 ? 's' : ''), 'ok'));
    if (state.pending != null) humans.push(tag('hive approvals pending: ' + state.pending, 'mut'));
    colRows += kv('humans involved', humans.length ? humans.join(' ') : dash(null));
    colRows += kv('edge source', '<span class="tr-dim">' + (edgeList
      ? '/api/collaboration/edges — real proposal votes + live job pairs'
      : 'proposal votes (edges endpoint unreachable)') + ' · hivv_relationships stays demo-only and is never read</span>');
    cats.push(cat('Collaboration', colRows));

    $('tr-d-cats').innerHTML = html.join('') + '<div class="tr-cats" style="grid-column:1/-1">' + cats.join('') + '</div>';
  }

  function cat(title, inner) {
    return '<div class="tr-cat"><h3>' + esc(title) + '</h3>' + inner + '</div>';
  }

  // ── the management action strip ─────────────────────────────────────────
  // LINKS, never fetches: the browser opens a door only when someone clicks
  // it, so this strip can never produce 401 noise on a refresh cycle. Every
  // href is a door that answers an anonymous caller (the public allowlist in
  // track.test.js re-checks each one against the route code). The per-bee
  // GUARD door has NO public view, so it renders as a note carrying the CLI
  // command — a link that can only answer 401 is noise, not a feature.
  function renderActions(id, node) {
    var enc = encodeURIComponent(id);
    var links = [
      ['capabilities', '/api/capabilities/node/' + enc],
      ['signed identity', '/api/identity/' + enc],
      ['trust', '/api/identity/trust/' + enc],
      ['honey', '/api/hive/honey/' + enc],
      ['perf', '/api/hive/perf'],
      ['incidents', '/api/control/incidents?node_id=' + enc],
      ['tasks', '/api/telemetry/tasks?worker=' + enc],
      ['provenance', '/api/provenance/requests?node=' + enc + '&view=public'],
      ['pulse forecast', '/api/pulse/node/' + enc],
      ['errors', '/api/errors/recent?node=' + enc],
      ['logs', '/api/control/logs?node=' + enc]
    ];
    var html = '<span class="lbl">manage</span>' + links.map(function (l) {
      return '<a href="' + esc(l[1]) + '" target="_blank" rel="noopener">' + esc(l[0]) + '</a>';
    }).join('')
      + '<span class="op" title="operator-only door — this page never requests it">🛡️ guard: operator view · hivv guard node '
      + esc((node && node.name) || id) + '</span>';
    var el = $('tr-d-actions');
    if (el) el.innerHTML = html;
  }

  // ── the 15 metrics, per bee ──────────────────────────────────────────────
  function renderScoreboard(id, d, node, perf) {
    var st = node.stats || {};
    var met = node.metrics || {};
    var prov = d.prov.data;
    var rows = prov && Array.isArray(prov.data) ? prov.data : [];
    var durs = rows.map(function (r) { return r.duration_ms; }).filter(function (v) { return typeof v === 'number'; });
    var done = st.tasks_completed, failed = st.tasks_failed;
    var collab = collaborationFor(id);
    // the LIVE task window leased to this bee — the Phase-3 source for
    // retry / wait / duration / cost / cross-home, per bee
    var win = (d.tasks && d.tasks.data && d.tasks.data.tasks) || [];
    var winFin = win.filter(function (t) { return t.started_at_ms && t.completed_at_ms; });
    var winDurs = winFin.map(function (t) { return t.completed_at_ms - t.started_at_ms; });
    var winWaits = win.filter(function (t) { return t.started_at_ms; })
      .map(function (t) { return t.started_at_ms - t.created_at_ms; });
    var winRetried = winFin.filter(function (t) { return t.attempts >= 2; }).length;
    var winCost = win.reduce(function (a, t) { return a + (t.usage ? (Number(t.usage.cost_usd) || 0) : 0); }, 0);
    var winHomes = [];
    win.forEach(function (t) {
      var h = t.metadata && t.metadata.home;
      if (h && winHomes.indexOf(h) < 0) winHomes.push(h);
    });
    var edgeList = (d.edges && d.edges.data && Array.isArray(d.edges.data.edges)) ? d.edges.data.edges : null;
    var winDurations = winDurs.length ? winDurs : durs;
    var winDurSrc = winDurs.length
      ? 'task window · last ' + winDurs.length + ' tasks (exact)'
      : durs.length ? 'provenance · last ' + durs.length + ' requests (exact)' : 'no tasks or requests measured';
    var cells = [];

    function m(k, v, src, gap) {
      var val = (v === null || v === undefined || v === '')
        ? '<div class="v none">—</div>'
        : '<div class="v">' + v + '</div>';
      return '<div class="tr-m"><div class="k">' + esc(k) + '</div>' + val +
        '<div class="s' + (gap ? ' gap' : '') + '">' + esc(src) + '</div></div>';
    }

    cells.push(m('tasks created', node.requests_today != null ? num(node.requests_today) + ' <span style="font-size:.7em">served today</span>' : null,
      'task-queue has no per-bee view yet — shown as requests served (Phase 3)', true));
    cells.push(m('tasks completed', done != null ? num(done) : null, 'node stats (heartbeat-true)'));
    cells.push(m('tasks failed', failed != null ? num(failed) : null, 'node stats'));
    cells.push(m('rejected by policy', hiveMetric('denials'), 'hive-wide · audit chain (policy is principal-scoped)', false));
    cells.push(m('waiting for approval', hiveMetric('pending'), 'hive-wide · pending grants', false));
    cells.push(m('avg completion time', winDurations.length ? ms(winDurations.reduce(function (a, b) { return a + b; }, 0) / winDurations.length) : null, winDurSrc));
    cells.push(m('p50 / p95 / p99 duration',
      winDurations.length ? [0.5, 0.95, 0.99].map(function (q) { return ms(pctl(winDurations, q)); }).join(' / ') : null,
      winDurations.length ? 'exact within ' + winDurSrc : 'no duration measurements'));
    var retryV = winFin.length ? Math.round(winRetried / winFin.length * 100) + '% of ' + winFin.length
      : (state.queues && state.queues.retry && state.queues.retry.finished
        ? Math.round(state.queues.retry.rate * 100) + '% hive-wide' : null);
    cells.push(m('retry rate', retryV,
      winFin.length ? 'task window (this bee)' : (retryV ? 'hive-wide — no finished tasks leased here' : 'no finished tasks measured')));
    cells.push(m('worker availability',
      node.status ? (node.heartbeat_age_s != null ? (node.heartbeat_age_s < 180 ? 'live · ' + node.heartbeat_age_s + 's hb' : 'stale · ' + Math.round(node.heartbeat_age_s / 60) + 'm') : node.status) : null,
      'heartbeat truth + PULSE forecast'));
    cells.push(m('agent utilization',
      (met.active_jobs != null && met.workers) ? met.active_jobs + '/' + met.workers + ' <span style="font-size:.7em">jobs</span>' : null,
      'live metrics'));
    cells.push(m('token consumption', st.total_tokens_processed != null ? num(st.total_tokens_processed) : null, 'node stats · cumulative'));
    var costV, costSrc;
    if (winCost > 0 && winFin.length) {
      costV = '$' + (winCost / winFin.length).toFixed(6);
      costSrc = 'task↔cost join · window usage';
    } else if (done > 0 && st.total_cost != null) {
      costV = '$' + (st.total_cost / done).toFixed(6);
      costSrc = 'node stats — donated compute measures $0';
    } else {
      costV = null; costSrc = 'no completed tasks to divide by';
    }
    cells.push(m('cost per completed task', costV, costSrc));
    var crossV = winHomes.length
      ? winHomes.join(', ')
      : (state.queues && state.queues.by_home && Object.keys(state.queues.by_home).length
        ? Object.keys(state.queues.by_home).length + ' hive(s) in queue' : null);
    cells.push(m('cross-home completion', crossV,
      winHomes.length ? 'metadata.home on this bee\u2019s tasks' : (crossV ? 'hive-wide by_home' : 'no home-attributed tasks in window')));
    var collabV = edgeList && edgeList.length
      ? edgeList.reduce(function (a, e) { return a + e.votes; }, 0) + ' co-reviews · ' +
        edgeList.reduce(function (a, e) { return a + e.jobs; }, 0) + ' jobs · ' + edgeList.length + ' peer' + (edgeList.length === 1 ? '' : 's')
      : ((collab.votes || collab.peers.length) ? num(collab.votes || 0) + ' votes · ' + collab.peers.length + ' peer' + (collab.peers.length === 1 ? '' : 's') : null);
    cells.push(m('successful collaboration', collabV,
      edgeList && edgeList.length ? '/api/collaboration/edges (real events)' : 'proposal votes (real edges)'));
    var waitV = winWaits.length
      ? Math.round(pctl(winWaits, 0.5)) + ' / ' + Math.round(pctl(winWaits, 0.95)) + ' ms p50/p95'
      : (state.queues && state.queues.wait_ms && state.queues.wait_ms.n
        ? Math.round(state.queues.wait_ms.p50) + ' / ' + Math.round(state.queues.wait_ms.p95) + ' ms p50/p95 hive-wide' : null);
    cells.push(m('time waiting on another agent', waitV,
      winWaits.length ? 'task window (created → first lease)' : (waitV ? 'hive-wide — no tasks leased here' : 'no leased tasks measured')));

    return '<div style="grid-column:1/-1"><div class="tr-panel" style="margin:0 0 4px;padding:10px 12px">'
      + '<h2 style="margin:0">📊 THE FIFTEEN METRICS <span class="tr-badge">measured · windowed · honestly gaps-marked</span></h2></div>'
      + '<div class="tr-score">' + cells.join('') + '</div></div>';
  }

  function hiveMetric(which) {
    if (which === 'pending') return state.pending != null ? num(state.pending) : null;
    if (which === 'denials') {
      if (!state.audit) return null;
      var den = 0;
      state.audit.forEach(function (a) { if ((a.verdict || '').toLowerCase() === 'deny') den++; });
      return num(den) + ' <span style="font-size:.7em">/ ' + state.audit.length + '</span>';
    }
    return null;
  }

  // real collaboration edges, from proposal votes — never from demo rows
  function collaborationFor(id) {
    var out = { authored: 0, votes: 0, peers: {} };
    var props = state.proposals || [];
    props.forEach(function (p) {
      if (p.node_id === id) out.authored++;
      var votes = p.votes || [];
      var mine = votes.some(function (v) { return v.node_id === id; });
      if (mine) {
        out.votes++;
        votes.forEach(function (v) { if (v.node_id && v.node_id !== id) out.peers[v.node_id] = true; });
      }
    });
    return { authored: out.authored, votes: out.votes, peers: Object.keys(out.peers).sort() };
  }

  // ── lifecycle ────────────────────────────────────────────────────────────
  async function cycle() {
    if (document.hidden) return;             // paused when the tab is hidden
    try {
      await loadAudit();
      await Promise.all([loadRoster(), loadHiveStrip()]);
      if (state.open) await loadDetail(false);
    } catch (_) { /* one bad cycle must not kill the loop */ }
  }

  function start() {
    $('tr-d-close').addEventListener('click', closeBee);
    document.getElementById('tr-roster').addEventListener('click', function (e) {
      var row = e.target.closest('tr[data-bee]');
      if (row) openBee(row.getAttribute('data-bee'));
    });
    // deep link: /track/#bee=yalla
    var m = /bee=([^&]+)/.exec(location.hash || '');
    cycle();
    if (m) openBee(decodeURIComponent(m[1]));
    state.timer = setInterval(cycle, ROSTER_MS);
    document.addEventListener('visibilitychange', function () {
      if (!document.hidden) cycle();        // refresh immediately on return
    });
    if (window.HIVVLive && HIVVLive.start) HIVVLive.start();
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start);
  else start();
})();
