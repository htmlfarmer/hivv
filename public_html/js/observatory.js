/**
 * HIVV Observatory — ONE window on the whole hive (HIVV_OBSERVATORY_PLAN.md).
 *
 * The read-only observatory next to the operator cockpit: vitals, traffic,
 * trust, prediction and contribution — every panel fed by an EXISTING
 * endpoint, every number traceable (each panel header carries
 * title="source: /api/..." — law 5).
 *
 * THE LAWS this file keeps:
 *   1  Measured only — block-A numbers come from hivv-live (data-hivv-stat);
 *      everything else renders from its fetch payload through num(), where
 *      null/undefined/NaN → an em dash, NEVER 0 (no "|| 0" anywhere a
 *      measurement flows).
 *   3  Public-first — a 401/403 retries once with ?view=public and marks
 *      the panel "public view" (the hivv-guard-panel idiom). Never an
 *      error wall; a dead endpoint colours ONE tile.
 *   6  Read-only — GETs only. Nothing here can mutate anything.
 *   7  Cheap — one shared tick per interval BUCKET (30s/60s/120s/300s),
 *      paused while the tab is hidden (visibilitychange).
 *
 * Usage:  <script src="/js/observatory.js"></script>
 *         <script>Observatory.start();</script>
 * The IIFE exports window.Observatory on purpose — inline onclick handlers
 * cannot see closure locals (the hivv-dashboard Refresh-Graph lesson).
 */
(function (global) {
  'use strict';

  // ── the null law (rule 1) ────────────────────────────────────────────────
  function num(v) {
    if (v === null || v === undefined || typeof v === 'number' && !isFinite(v)) return '—';
    if (typeof v !== 'number') return String(v);
    return Math.round(v).toLocaleString('en-US');
  }
  function compact(v) {
    if (v === null || v === undefined || !isFinite(v)) return '—';
    const a = Math.abs(v);
    if (a >= 1e9) return (v / 1e9).toFixed(1).replace(/\.0$/, '') + 'B';
    if (a >= 1e6) return (v / 1e6).toFixed(1).replace(/\.0$/, '') + 'M';
    if (a >= 1e3) return (v / 1e3).toFixed(1).replace(/\.0$/, '') + 'K';
    return String(Math.round(v));
  }
  function dur(v) {
    if (v === null || v === undefined || !isFinite(v)) return '—';
    v = Math.max(0, Math.floor(v));
    const d = Math.floor(v / 86400), h = Math.floor((v % 86400) / 3600),
      m = Math.floor((v % 3600) / 60);
    if (d) return d + 'd ' + h + 'h';
    if (h) return h + 'h ' + m + 'm';
    return m + 'm';
  }
  function pct(v) {
    if (v === null || v === undefined || !isFinite(v)) return '—';
    return (Math.round(v * 10) / 10) + '%';
  }
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
    }[c]));
  }
  function el(id) { return document.getElementById(id); }
  function setText(id, text) { const n = el(id); if (n) n.textContent = text; }
  function setHtml(id, html) { const n = el(id); if (n) n.innerHTML = html; }

  // one honest failure state per panel — a BANNER inside the panel, never a
  // content wipe: replacing innerHTML would delete the chart canvases, and a
  // canvas that is gone can never be redrawn (the panel would stay dead even
  // after the source recovered).
  function panelError(id, what) {
    const n = el(id);
    if (!n) return;
    let e = n.querySelector('.obs-live-error');
    if (!e) {
      e = document.createElement('div');
      e.className = 'obs-live-error obs-degraded';
      n.prepend(e);
    }
    e.innerHTML = 'source unreachable — retrying… <span class="obs-src">('
      + esc(what) + ')</span>';
  }
  function clearError(id) {
    const n = el(id);
    if (!n) return;
    const e = n.querySelector('.obs-live-error');
    if (e) e.remove();
  }
  function panelDegraded(id) {
    const n = el(id);
    if (n) n.setAttribute('data-degraded', 'public view');
  }

  // ── the fetch registry (law 7: one tick per interval bucket) ────────────
  const REG = [];          // {url, bucket, render, degraded}
  const BUCKETS = { 30000: [], 60000: [], 120000: [], 300000: [] };
  let timers = [];

  async function pull(entry) {
    let url = entry.url, res = null;
    try {
      res = await fetch(url, { cache: 'no-store' });
      if ((res.status === 401 || res.status === 403) && entry.fallback) {
        // law 3: retry once with the public projection, then badge it
        res = await fetch(entry.fallback, { cache: 'no-store' });
        if (res && res.ok) { entry.degraded = true; }
      }
      if (!res || !res.ok) throw new Error(res ? ('HTTP ' + res.status) : 'no response');
      const data = await res.json();
      entry.render(data, entry);
    } catch (e) {
      entry.error(String((e && e.message) || e), entry);
    }
  }

  function add(url, bucket, render, opts) {
    const entry = Object.assign({
      url, render,
      error: (msg, e) => panelError(e.target, e.url),
      target: null,
      fallback: null,
      degraded: false,
    }, opts || {});
    entry.target = entry.target || url;
    REG.push(entry);
    if (BUCKETS[bucket]) BUCKETS[bucket].push(entry);
    return entry;
  }

  function tick(list) { for (const e of list) pull(e); }
  function pause() { timers.forEach(clearInterval); timers = []; }
  function resume() {
    pause();
    for (const [ms, list] of Object.entries(BUCKETS)) {
      if (!list.length) continue;
      tick(list);
      timers.push(setInterval(() => tick(list), Number(ms)));
    }
  }

  // ══════════════════════════════════════════════════════════════════════
  // B — TRAFFIC (/api/hive/timeline) — the charts
  // ══════════════════════════════════════════════════════════════════════
  let hours = 24;
  const charts = {};

  function chart(id, cfg) {
    if (charts[id]) { try { charts[id].destroy(); } catch (_e) { /* gone */ } delete charts[id]; }
    if (!cfg) return;                    // caller is clearing an unavailable chart
    if (!global.Chart) return;           // lib missing → the numbers still show
    const node = el(id);
    if (!node) return;
    charts[id] = new global.Chart(node.getContext('2d'), cfg);
  }

  function renderTimeline(d) {
    if (!d || !Array.isArray(d.timeline)) { panelError('obs-traffic', '/api/hive/timeline'); return; }
    clearError('obs-traffic');
    const pts = d.timeline;
    const labels = pts.map((p) => {
      const t = new Date(p.t);
      return d.unit === 'minute' ? t.getHours() + ':' + String(t.getMinutes()).padStart(2, '0')
        : d.unit === 'hour' ? t.getHours() + 'h'
        : (t.getMonth() + 1) + '/' + t.getDate();
    });
    chart('obs-chart-traffic', {
      type: 'line',
      data: {
        labels,
        datasets: [
          { label: 'requests', data: pts.map((p) => p.requests), borderColor: '#5ad1ff',
            backgroundColor: 'rgba(90,209,255,.12)', fill: true, tension: .25, pointRadius: 0, yAxisID: 'y' },
          { label: 'tokens', data: pts.map((p) => p.tokens), borderColor: '#ffd166',
            backgroundColor: 'transparent', tension: .25, pointRadius: 0, yAxisID: 'y1' },
        ],
      },
      options: {
        responsive: true, animation: false, maintainAspectRatio: false,
        plugins: { legend: { labels: { color: '#9db2c8', boxWidth: 10 } } },
        scales: {
          x: { ticks: { color: '#63768c', maxTicksLimit: 8 }, grid: { color: 'rgba(120,140,170,.08)' } },
          y: { position: 'left', ticks: { color: '#5ad1ff', maxTicksLimit: 5 }, grid: { color: 'rgba(120,140,170,.08)' } },
          y1: { position: 'right', ticks: { color: '#ffd166', maxTicksLimit: 5 }, grid: { drawOnChartArea: false } },
        },
      },
    });
    chart('obs-chart-latency', {
      type: 'line',
      data: {
        labels,
        datasets: [
          { label: 'p95 ms', data: pts.map((p) => p.p95), borderColor: '#ff7b9c',
            backgroundColor: 'rgba(255,123,156,.10)', fill: true, tension: .25, pointRadius: 0 },
          { label: 'p50 ms', data: pts.map((p) => p.p50), borderColor: '#7bffb2',
            tension: .25, pointRadius: 0 },
        ],
      },
      options: {
        responsive: true, animation: false, maintainAspectRatio: false,
        plugins: { legend: { labels: { color: '#9db2c8', boxWidth: 10 } } },
        scales: {
          x: { ticks: { color: '#63768c', maxTicksLimit: 8 }, grid: { color: 'rgba(120,140,170,.08)' } },
          y: { ticks: { color: '#63768c', maxTicksLimit: 5 }, grid: { color: 'rgba(120,140,170,.08)' } },
        },
      },
    });
    // model mix — doughnut (top 8 by n)
    const models = (d.models || []).filter((m) => m.n > 0);
    chart('obs-chart-models', {
      type: 'doughnut',
      data: {
        labels: models.map((m) => m.model),
        datasets: [{ data: models.map((m) => m.n),
          backgroundColor: ['#5ad1ff', '#ffd166', '#7bffb2', '#ff7b9c', '#c792ea', '#82aaff', '#f78c6c', '#89ddff'],
          borderWidth: 0 }],
      },
      options: {
        responsive: true, animation: false, maintainAspectRatio: false,
        plugins: { legend: { position: 'right', labels: { color: '#9db2c8', boxWidth: 8, font: { size: 10 } } } },
        cutout: '58%',
      },
    });
    // endpoint mix — honest HTML bars (the numbers ARE the chart)
    const eps = d.endpoints || [];
    const maxN = Math.max(1, ...eps.map((e) => e.n));
    setHtml('obs-endpoints', eps.length ? eps.map((e) =>
      '<div class="obs-bar-row"><span class="obs-bar-label">' + esc(e.endpoint)
      + '</span><span class="obs-bar"><i style="width:' + Math.round(100 * e.n / maxN)
      + '%"></i></span><span class="obs-bar-num">' + num(e.n) + '</span></div>').join('')
      : '<div class="obs-empty">no traffic in this window</div>');
    // totals strip
    const t = d.totals || {};
    setText('obs-total-requests', num(t.requests));
    setText('obs-total-tokens', compact(t.tokens));
    setText('obs-total-tps', num(t.avg_tps));
    setText('obs-total-ok', pct(t.success_pct));
    setText('obs-window-note', d.timeline.length + ' points · bucket: ' + d.unit + ' · ' + d.hours + 'h');
  }

  function renderTrafficErr(msg, e) { panelError('obs-traffic', e.url); }

  // ══════════════════════════════════════════════════════════════════════
  // D — TRUST (guard bands · incidents · SLO)
  // ══════════════════════════════════════════════════════════════════════
  const BAND_ORDER = ['excellent', 'good', 'shaky', 'suspect', 'unproven'];
  const BAND_CLASS = { excellent: 'b-exc', good: 'b-good', shaky: 'b-shaky', suspect: 'b-susp', unproven: 'b-unp' };

  function renderGuard(d, entry) {
    if (!d || d.ok === false) { panelError('obs-guard', '/api/guard/overview'); return; }
    clearError('obs-guard');
    if (entry.degraded) panelDegraded('obs-guard');
    const bands = d.bands || {};
    const total = Math.max(1, BAND_ORDER.reduce((s, k) => s + (bands[k] || 0), 0));
    setHtml('obs-guard-bands', BAND_ORDER.map((k) => {
      const n = bands[k] || 0;
      if (!n) return '';
      return '<i class="' + BAND_CLASS[k] + '" style="flex:' + n + '" title="' + k + ': ' + n + '"></i>';
    }).join(''));
    setText('obs-guard-count', BAND_ORDER.reduce((s, k) => s + (bands[k] || 0), 0) + ' bees');
    const sigs = (d.active_signals || []).slice(0, 6);
    setHtml('obs-guard-signals', sigs.length ? sigs.map((s) =>
      '<div class="obs-chip sev-' + esc(s.severity) + '">' + esc(s.kind)
      + ' <b>' + num(s.n) + '</b></div>').join('')
      : '<div class="obs-chip ok">no active signals</div>');
    setText('obs-guard-law', d.law || '');
  }

  function renderIncidents(d) {
    if (!d || !Array.isArray(d.incidents)) { setHtml('obs-incidents', '<div class="obs-chip">—</div>'); return; }
    const active = d.incidents.filter((i) => i.state !== 'resolved' && i.state !== 'dismissed');
    setText('obs-incident-count', num(active.length));
    const sev = {};
    for (const i of active) sev[i.severity || 'unknown'] = (sev[i.severity || 'unknown'] || 0) + 1;
    setHtml('obs-incidents', active.length
      ? Object.entries(sev).map(([k, n]) => '<div class="obs-chip sev-' + esc(k) + '">' + esc(k) + ' <b>' + n + '</b></div>').join('')
      : '<div class="obs-chip ok">no active incidents</div>');
  }

  function renderSlo(d, entry) {
    if (!d || !Array.isArray(d.slo)) { panelError('obs-slo', '/api/telemetry/slo'); return; }
    clearError('obs-slo');
    if (entry.degraded) panelDegraded('obs-slo');
    setHtml('obs-slo', d.slo.length ? d.slo.map((s) => {
      const cls = s.status === 'ok' ? 'slo-ok' : (s.status === 'breach' ? 'slo-bad' : 'slo-warn');
      return '<div class="obs-chip ' + cls + '" title="' + esc(s.id) + ' target ' + esc(s.target)
        + ' actual ' + esc(s.actual) + (s.burn_rate != null ? ' · burn ' + esc(s.burn_rate) : '') + '">'
        + esc(s.name || s.id) + ' <b>' + esc(s.status || '—') + '</b></div>';
    }).join('') : '<div class="obs-chip">no SLO samples yet</div>');
  }

  // ══════════════════════════════════════════════════════════════════════
  // E — PREDICTION (pulse: status · forecast band · best window)
  // ══════════════════════════════════════════════════════════════════════
  function renderPulseStatus(d) {
    if (!d || d.ok === false || d.state === 'absent') {
      setText('obs-pulse-badge', 'not trained');
      setText('obs-pulse-note', (d && d.error) || 'ml/pulse_refresh.py has not run here');
      return;
    }
    const stale = d.forecast_valid === false;
    setText('obs-pulse-badge', stale ? 'profile only' : 'forecast live');
    const age = d.age_days != null ? (Math.round(d.age_days * 10) / 10) : null;
    setText('obs-pulse-note',
      (d.model || 'model') + (age != null ? ' · trained ' + age + 'd ago' : '')
      + (stale ? ' · dated forecast expired (refuses honestly)' : ''));
  }

  function renderForecast(d) {
    if (!d || d.ok === false || !d.blocks) {
      chart('obs-chart-forecast', null);
      setHtml('obs-forecast-note', '<div class="obs-empty">' + esc((d && (d.refusal || d.error)) || 'forecast unavailable — run ml/pulse_refresh.py') + '</div>');
      return;
    }
    const blk = d.blocks.demand_requests || {};
    const p10 = blk.p10 || [], p50 = blk.p50 || [], p90 = blk.p90 || [];
    const labels = (d.hours || []).map((h, i) => {
      const t = new Date((d.start_ms || Date.now()) + i * 3600000);
      return t.getHours() + 'h';
    });
    chart('obs-chart-forecast', {
      type: 'line',
      data: {
        labels,
        datasets: [
          { label: 'p90', data: p90, borderColor: 'transparent', backgroundColor: 'rgba(90,209,255,.14)', fill: '+1', pointRadius: 0, tension: .3 },
          { label: 'p50', data: p50, borderColor: '#5ad1ff', backgroundColor: 'transparent', tension: .3, pointRadius: 0 },
          { label: 'p10', data: p10, borderColor: 'transparent', backgroundColor: 'rgba(90,209,255,.14)', fill: '-1', pointRadius: 0, tension: .3 },
        ],
      },
      options: {
        responsive: true, animation: false, maintainAspectRatio: false,
        plugins: { legend: { labels: { color: '#9db2c8', boxWidth: 10 } } },
        scales: {
          x: { ticks: { color: '#63768c', maxTicksLimit: 8 }, grid: { color: 'rgba(120,140,170,.08)' } },
          y: { ticks: { color: '#63768c', maxTicksLimit: 5 }, grid: { color: 'rgba(120,140,170,.08)' } },
        },
      },
    });
    setText('obs-forecast-note', 'expected requests/hour · ' + p50.length + 'h horizon'
      + (d.valid === false ? ' · EXPIRED' : ''));
  }

  function renderSchedule(d) {
    if (!d || d.ok === false || !(d.windows || []).length) {
      setHtml('obs-window', '<div class="obs-empty">' + esc((d && (d.refusal || d.error)) || 'no confident window') + '</div>');
      return;
    }
    const w = d.windows[0];
    const t = new Date(w.start_ms || Date.now());
    // real shape: expected_online is a BAND {p50, lo, hi} — never render the
    // object itself, and the scheduler's own words are the Wilson LOWER bound
    const eo = (w.expected_online && typeof w.expected_online === 'object')
      ? w.expected_online : { p50: w.expected_online, lo: null };
    setHtml('obs-window', '<b>' + esc(t.toString().slice(0, 21)) + '</b> · '
      + num(eo.p50) + ' bees expected'
      + (eo.lo != null ? ' (lower bound ' + num(eo.lo) + ')' : '')
      + (w.duration_min ? ' · ' + num(w.duration_min) + ' min' : ''));
  }

  // ══════════════════════════════════════════════════════════════════════
  // F — CONTRIBUTION (leaderboard · goal · events)
  // ══════════════════════════════════════════════════════════════════════
  function renderLeaderboard(d) {
    // writes into the ROWS div — 'obs-leaderboard' is the whole panel and
    // wiping it would delete the goal bar and event banner with it
    if (!d || !Array.isArray(d.bees)) { panelError('obs-leaderboard-rows', '/api/hive/leaderboard'); return; }
    clearError('obs-leaderboard-rows');
    const bees = d.bees.slice(0, 10);
    const maxH = Math.max(1, ...bees.map((b) => b.honey || 0));
    setHtml('obs-leaderboard-rows', bees.length ? bees.map((b, i) =>
      '<div class="obs-bar-row"><span class="obs-rank">' + (i + 1) + '</span>'
      + '<span class="obs-bar-label" title="' + esc(b.node_id) + '">' + esc(String(b.node_id || '').slice(0, 16)) + '</span>'
      + '<span class="obs-bar"><i style="width:' + Math.round(100 * (b.honey || 0) / maxH) + '%"></i></span>'
      + '<span class="obs-bar-num">' + compact(b.honey) + '</span>'
      + '<span class="obs-rank-note">' + esc(b.bee_rank || '') + (b.streak_days ? ' · ' + num(b.streak_days) + 'd' : '') + '</span></div>').join('')
      : '<div class="obs-empty">no honey minted yet</div>');
  }

  function renderGoal(d) {
    // real row shape (hivv_hive_goal): {title, target, progress, week_start}
    if (!d || !d.goal) { setText('obs-goal', '—'); return; }
    const g = d.goal;
    const have = g.progress, want = g.target;
    const frac = (have != null && want) ? Math.min(100, Math.round(100 * have / want)) : null;
    setText('obs-goal', (have != null && want) ? (num(have) + ' / ' + num(want)) : '—');
    const bar = el('obs-goal-bar');
    if (bar) bar.style.width = (frac == null ? 0 : frac) + '%';
    setText('obs-goal-note', (g.title || '') + (g.week_start ? ' · week of ' + String(g.week_start).slice(0, 10) : ''));
  }

  function renderEvents(d) {
    if (!d) { setHtml('obs-events', ''); return; }
    const act = d.active_events || [];
    setHtml('obs-events', act.length ? act.map((e) =>
      '<div class="obs-event" title="' + esc(e.description || '') + '"><b>'
      + esc(e.name || e.slug || 'event') + '</b> ×' + num(e.multiplier) + '</div>').join('')
      : '<div class="obs-empty">no honey event today'
      + (d.today_multiplier && d.today_multiplier !== 1 ? ' · today ×' + num(d.today_multiplier) : '')
      + '</div>');
  }

  // ══════════════════════════════════════════════════════════════════════
  // C — KNOWLEDGE (HIVV-MEMORY stats + HIVV-MIND cards/topics)
  // ══════════════════════════════════════════════════════════════════════
  function renderKnowledge(d, entry) {
    if (!d || d.ok === false) { panelError('obs-knowledge', '/api/memory/stats'); return; }
    clearError('obs-knowledge');
    if (entry.degraded) panelDegraded('obs-knowledge');
    // law 1: an anonymous caller sees NOTHING (memory law 2) — that is no
    // data, so the tiles show an em dash, never a measured-zero lie.
    if (!d.identified) {
      setText('obs-k-total', '—');
      setText('obs-k-verified', '—');
      setText('obs-k-decisions', '—');
      setText('obs-k-commitments', '—');
      setHtml('obs-knowledge-activity',
        '<div class="obs-empty">no signed identity — memory is scoped to its owner. Run <b>hivv start</b> or log in to see yours.</div>');
      return;
    }
    const total = d.total || 0;                       // identified → measured
    const st = d.by_status || {}, cat = d.by_category || {};
    const verified = (st.verified || 0) + (st.accepted || 0);
    setText('obs-k-total', num(total));
    setText('obs-k-verified', total ? pct(Math.round(1000 * verified / total) / 10) : '—');
    setText('obs-k-decisions', num(cat.architectural || 0));
    setText('obs-k-commitments', num(cat.commitment || 0));
    const recent = (d.recent || []).slice(0, 8);
    setHtml('obs-knowledge-activity', recent.length
      ? recent.map((e) => '<div class="obs-bar-row"><span class="obs-rank-note">'
          + esc(String(e.at || '').slice(11, 16)) + '</span><span class="obs-bar-label">'
          + esc(e.action) + '</span><span class="obs-note" style="margin:0">'
          + esc(String(e.detail || '').slice(0, 70)) + '</span></div>').join('')
      : '<div class="obs-empty">no memory activity yet — the first <b>hivv memory remember</b> starts it</div>');
  }

  function renderMindCards(d) {
    if (!d || !Array.isArray(d.cards)) { panelError('obs-mind-cards', '/api/mind/cards'); return; }
    clearError('obs-mind-cards');
    setHtml('obs-mind-cards', d.cards.length
      ? d.cards.map((c) => '<div class="obs-chip" title="' + esc((c.tags || []).join(', ')) + '">'
          + esc(c.kind || 'card') + ': ' + esc(String(c.title || '').slice(0, 46)) + '</div>').join('')
      : '<div class="obs-empty">no home is advertising anything yet</div>');
  }

  function renderMindTopics(d) {
    if (!d || !Array.isArray(d.topics)) { panelError('obs-mind-topic-list', '/api/mind/topics'); return; }
    clearError('obs-mind-topic-list');
    const topics = d.topics.slice(0, 14);
    setHtml('obs-mind-topic-list', topics.length
      ? topics.map((t) => '<div class="obs-chip"><b>' + esc(t.concept) + '</b> '
          + num(t.cards) + ' card(s) · ' + num(t.homes) + ' home(s)</div>').join('')
      : '<div class="obs-empty">nothing advertised in this window</div>');
  }

  // ══════════════════════════════════════════════════════════════════════
  // wiring
  // ══════════════════════════════════════════════════════════════════════
  function wireControls() {
    const group = document.querySelector('[data-obs-hours]');
    if (!group) return;
    group.addEventListener('click', (ev) => {
      const btn = ev.target.closest('button[data-hours]');
      if (!btn) return;
      hours = Number(btn.getAttribute('data-hours')) || 24;
      group.querySelectorAll('button').forEach((b) => b.classList.toggle('on', b === btn));
      const entry = REG.find((e) => e.name === 'traffic');
      if (entry) { entry.url = '/api/hive/timeline?hours=' + hours; pull(entry); }
    });
  }

  function start() {
    // B traffic (60s)
    const traffic = add('/api/hive/timeline?hours=' + hours, 60000, renderTimeline,
      { target: 'obs-traffic', error: renderTrafficErr, name: 'traffic' });
    // D trust: guard (30s, public fallback) · incidents (60s, read-only public) · slo (120s, public fallback)
    add('/api/guard/overview', 30000, renderGuard,
      { target: 'obs-guard', fallback: '/api/guard/overview?view=public' });
    add('/api/control/incidents?state=active&limit=50', 60000, renderIncidents,
      { target: 'obs-incidents' });
    add('/api/telemetry/slo', 120000, renderSlo,
      { target: 'obs-slo', fallback: '/api/telemetry/slo?view=public' });
    // E prediction (300s — predictions do not twitch)
    add('/api/pulse/status', 300000, renderPulseStatus, { target: 'obs-pulse' });
    add('/api/pulse/forecast?horizon=24', 300000, renderForecast, { target: 'obs-forecast' });
    add('/api/pulse/schedule?horizon=48&duration_min=60&top=3', 300000, renderSchedule,
      { target: 'obs-window' });
    // F contribution (leaderboard 120s · goal+events 300s)
    add('/api/hive/leaderboard?window=week&limit=10', 120000, renderLeaderboard,
      { target: 'obs-leaderboard-rows' });
    add('/api/hive/goal', 300000, renderGoal, { target: 'obs-goal' });
    add('/api/hive/events', 300000, renderEvents, { target: 'obs-events' });
    // C knowledge (60s — memory stats are cheap; mind cards/topics are cached)
    add('/api/memory/stats', 60000, renderKnowledge,
      { target: 'obs-knowledge' });
    add('/api/mind/cards?limit=8', 60000, renderMindCards,
      { target: 'obs-mind-cards' });
    add('/api/mind/topics?days=30&limit=14', 60000, renderMindTopics,
      { target: 'obs-mind-topic-list' });

    wireControls();
    resume();

    document.addEventListener('visibilitychange', () => {
      if (document.hidden) pause(); else resume();
    });

    // block A: the ONE binding (law 1) — if hivv-live is present
    if (global.HIVVLive && typeof global.HIVVLive.start === 'function') {
      try { global.HIVVLive.start(); } catch (_e) { /* the tiles show their defaults */ }
    }
  }

  global.Observatory = {
    start,
    pause,
    resume,
    _reg: REG,
    _helpers: { num, compact, dur, pct, esc },
  };
})(window);
