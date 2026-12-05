/**
 * HIVV Observatory — the five capability doors (HIVV_OBSERVATORY_PLAN.md).
 *
 * ONE page, FIVE capabilities: SEE · UNDERSTAND · PREDICT · IMPROVE ·
 * CONTROL. Each tab is fed by exactly one door under /api/observatory/, and
 * those doors are the SAME assembly code an AI agent reads — so a human and
 * an agent can never be told two different things about one hive.
 *
 * THE LAWS this file keeps:
 *   1  Measured only — the vitals row comes from hivv-live (data-hivv-stat);
 *      everything else renders from its door payload through num(), where
 *      null/undefined/NaN → an em dash, NEVER 0.
 *   3  Public-first — every panel reads a /api/observatory/* door, and those
 *      doors ONLY ever assemble public projections (plan §0 law 8), so a 401
 *      cannot happen and no fallback machinery exists. Never an error wall;
 *      a dead door colours ONE panel.
 *   6  Read-only — GETs only. CONTROL hands back deep links and performs
 *      nothing itself.
 *   7  Cheap — one shared tick per interval bucket, paused while the tab is
 *      hidden (visibilitychange).
 *   9  Per-source degradation — a door answers ok:true with a `sources`
 *      map; a source marked absent/degraded colours its panel without
 *      blanking the panel that still has truth.
 *
 * Usage:  <script src="/js/observatory.js"></script>
 *         <script>Observatory.start();</script>
 * The IIFE exports window.Observatory on purpose — inline handlers cannot
 * see closure locals (the hivv-dashboard Refresh-Graph lesson).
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
  // canvas that is gone can never be redrawn.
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

  // law 9 — a door's `sources` map colours the panel without blanking it.
  // Anything other than "ok" earns the panel a small badge naming what is
  // missing, so a local-first box says "absent", not "broken".
  function markSources(id, sources) {
    const n = el(id);
    if (!n || !sources) return;
    const bad = Object.entries(sources).filter(([, v]) => v !== 'ok');
    if (!bad.length) { n.removeAttribute('data-degraded'); return; }
    n.setAttribute('data-degraded', bad.map(([k, v]) => k + ': ' + v).join(' · '));
  }

  // ── the fetch registry (law 7: one tick per interval bucket) ────────────
  const REG = [];          // {url, bucket, render, degraded}
  const BUCKETS = { 30000: [], 60000: [], 120000: [], 300000: [] };
  let timers = [];

  async function pull(entry) {
    let url = entry.url, res = null;
    try {
      res = await fetch(url, { cache: 'no-store' });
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
      name: null,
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
  // charts
  // ══════════════════════════════════════════════════════════════════════
  const charts = {};
  function chart(id, cfg) {
    if (charts[id]) { try { charts[id].destroy(); } catch (_e) { /* gone */ } delete charts[id]; }
    if (!cfg) return;                    // caller is clearing an unavailable chart
    if (!global.Chart) return;           // lib missing → the numbers still show
    const node = el(id);
    if (!node) return;
    charts[id] = new global.Chart(node.getContext('2d'), cfg);
  }

  // ══════════════════════════════════════════════════════════════════════
  // 1 · SEE — /api/observatory/see
  // ══════════════════════════════════════════════════════════════════════
  function renderSee(d, entry) {
    if (!d || d.ok !== true) { panelError('obs-traffic', '/api/observatory/see'); return; }
    clearError('obs-traffic');
    markSources('obs-traffic', d.sources);
    markSources('obs-roster', d.sources);
    markSources('obs-leaderboard', d.sources);

    renderTraffic(d.traffic);
    renderRoster(d.roster);
    renderContribution(d.contribution);
  }

  function renderTraffic(t) {
    if (!t || !Array.isArray(t.timeline)) {
      setHtml('obs-roster-rows', '');
      return;
    }
    const pts = t.timeline;
    const labels = pts.map((p) => {
      const dt = new Date(p.t);
      return t.unit === 'minute' ? dt.getHours() + ':' + String(dt.getMinutes()).padStart(2, '0')
        : t.unit === 'hour' ? dt.getHours() + 'h'
        : (dt.getMonth() + 1) + '/' + dt.getDate();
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
    const models = (t.models || []).filter((m) => m.n > 0);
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
    const eps = t.endpoints || [];
    const maxN = Math.max(1, ...eps.map((e) => e.n));
    setHtml('obs-endpoints', eps.length ? eps.map((e) =>
      '<div class="obs-bar-row"><span class="obs-bar-label">' + esc(e.endpoint)
      + '</span><span class="obs-bar"><i style="width:' + Math.round(100 * e.n / maxN)
      + '%"></i></span><span class="obs-bar-num">' + num(e.n) + '</span></div>').join('')
      : '<div class="obs-empty">no traffic in this window</div>');
    const tot = t.totals || {};
    setText('obs-total-requests', num(tot.requests));
    setText('obs-total-tokens', compact(Number(tot.tokens)));
    setText('obs-total-tps', num(tot.avg_tps));
    setText('obs-total-ok', tot.success_pct == null ? '—' : pct(Number(tot.success_pct)));
    setText('obs-window-note', t.timeline.length + ' points · bucket: ' + t.unit + ' · ' + t.hours + 'h');
  }

  function renderRoster(rows) {
    if (!Array.isArray(rows)) { setHtml('obs-roster-rows', '<div class="obs-empty">roster unavailable</div>'); return; }
    if (!rows.length) { setHtml('obs-roster-rows', '<div class="obs-empty">no bees registered</div>'); return; }
    const online = rows.filter((r) => r.status === 'online').length;
    setHtml('obs-roster-rows',
      '<div class="obs-kv"><span>online of registered</span><b>' + num(online) + ' / ' + num(rows.length) + '</b></div>'
      + rows.slice(0, 12).map((r) =>
        '<div class="obs-bar-row"><span class="obs-bar-label" title="' + esc(r.node_id) + '">'
        + (r.status === 'online' ? '🐝 ' : '💤 ') + esc(String(r.name || r.node_id || '').slice(0, 16))
        + '</span><span class="obs-bar-num" style="width:auto;flex:1;text-align:left;color:var(--muted)">'
        + esc([r.city, r.country_code].filter(Boolean).join(', ') || '—')
        + '</span><span class="obs-bar-num">' + num(r.models) + ' model' + (r.models === 1 ? '' : 's')
        + '</span></div>').join(''));
  }

  function renderContribution(c) {
    if (!c) return;
    const lb = c.leaderboard;
    if (lb && Array.isArray(lb.bees)) {
      const bees = lb.bees.slice(0, 10);
      const maxH = Math.max(1, ...bees.map((b) => b.honey || 0));
      setHtml('obs-leaderboard-rows', bees.length ? bees.map((b, i) =>
        '<div class="obs-bar-row"><span class="obs-rank">' + (i + 1) + '</span>'
        + '<span class="obs-bar-label" title="' + esc(b.node_id) + '">' + esc(String(b.node_id || '').slice(0, 16)) + '</span>'
        + '<span class="obs-bar"><i style="width:' + Math.round(100 * (b.honey || 0) / maxH) + '%"></i></span>'
        + '<span class="obs-bar-num">' + compact(b.honey) + '</span>'
        + '<span class="obs-rank-note">' + esc(b.bee_rank || '') + (b.streak_days ? ' · ' + num(b.streak_days) + 'd' : '') + '</span></div>').join('')
        : '<div class="obs-empty">no honey minted yet</div>');
    } else if (lb) {
      setHtml('obs-leaderboard-rows', '<div class="obs-empty">leaderboard unavailable</div>');
    }

    const g = c.goal;
    if (g && g.goal) {
      const goal = g.goal;
      const have = goal.progress == null ? null : Number(goal.progress);
      const want = goal.target == null ? null : Number(goal.target);
      const frac = (have != null && want) ? Math.min(100, Math.round(100 * have / want)) : null;
      setText('obs-goal', (have != null && want) ? (num(have) + ' / ' + num(want)) : '—');
      const bar = el('obs-goal-bar');
      if (bar) bar.style.width = (frac == null ? 0 : frac) + '%';
      setText('obs-goal-note', (goal.title || '') + (goal.week_start ? ' · week of ' + String(goal.week_start).slice(0, 10) : ''));
    } else if (g) {
      setText('obs-goal', '—');
    }

    const ev = c.events;
    if (ev && ev.ok !== false) {
      const act = ev.active_events || [];
      setHtml('obs-events', act.length ? act.map((e) =>
        '<div class="obs-event" title="' + esc(e.description || '') + '"><b>'
        + esc(e.name || e.slug || 'event') + '</b> ×' + num(Number(e.multiplier)) + '</div>').join('')
        : '<div class="obs-empty">no honey event today'
        + (ev.today_multiplier && Number(ev.today_multiplier) !== 1 ? ' · today ×' + num(Number(ev.today_multiplier)) : '')
        + '</div>');
    } else if (ev) {
      setHtml('obs-events', '<div class="obs-empty">event calendar unavailable</div>');
    }
  }

  // ══════════════════════════════════════════════════════════════════════
  // 2 · UNDERSTAND — /api/observatory/understand
  // ══════════════════════════════════════════════════════════════════════
  const BAND_ORDER = ['excellent', 'good', 'shaky', 'suspect', 'unproven'];
  const BAND_CLASS = { excellent: 'b-exc', good: 'b-good', shaky: 'b-shaky', suspect: 'b-susp', unproven: 'b-unp' };

  function renderUnderstand(d, entry) {
    if (!d || d.ok !== true) { panelError('obs-guard', '/api/observatory/understand'); return; }
    clearError('obs-guard');
    markSources('obs-guard', d.sources);
    markSources('obs-knowledge', d.sources);
    markSources('obs-routing', d.sources);

    renderTrust(d.trust);
    renderKnowledge(d.knowledge);
    renderRouting(d.routing);
  }

  function renderTrust(t) {
    if (!t || t.ok !== true) {
      setHtml('obs-guard-bands', '');
      setText('obs-guard-count', '—');
      setHtml('obs-guard-signals', '<div class="obs-empty">'
        + esc((t && (t.reason || t.error)) || 'trust data unavailable') + '</div>');
      setText('obs-guard-law', '');
      return;
    }
    const bands = t.bands || {};
    setHtml('obs-guard-bands', BAND_ORDER.map((k) => {
      const n = bands[k] || 0;
      if (!n) return '';
      return '<i class="' + BAND_CLASS[k] + '" style="flex:' + n + '" title="' + k + ': ' + n + '"></i>';
    }).join(''));
    setText('obs-guard-count', num(BAND_ORDER.reduce((s, k) => s + (bands[k] || 0), 0)) + ' bees');
    const sigs = (t.active_signals || []).slice(0, 6);
    setHtml('obs-guard-signals', sigs.length ? sigs.map((s) =>
      '<div class="obs-chip sev-' + esc(s.severity) + '">' + esc(s.kind)
      + ' <b>' + num(s.n) + '</b></div>').join('')
      : '<div class="obs-chip ok">no active signals</div>');
    setText('obs-guard-law', t.law || '');
  }

  function renderKnowledge(k) {
    if (!k) return;
    const m = k.memory;
    if (m && m.ok === false) {
      setHtml('obs-knowledge-activity', '<div class="obs-empty">memory store unavailable</div>');
    } else if (m) {
      // law 1 + memory law 2: an unidentified caller sees NOTHING of the
      // record layer. That is no data, so every tile is an em dash — never a
      // measured-zero lie — and the activity area says so in words.
      if (!m.identified) {
        setText('obs-k-total', '—');
        setText('obs-k-verified', '—');
        setText('obs-k-decisions', '—');
        setText('obs-k-commitments', '—');
        setHtml('obs-knowledge-activity',
          '<div class="obs-empty">no signed identity — memory is scoped to its owner. Run <b>hivv start</b> or log in to see yours.</div>');
      } else {
        const total = m.total || 0;
        const st = m.by_status || {}, cat = m.by_category || {};
        const verified = (st.verified || 0) + (st.accepted || 0);
        setText('obs-k-total', num(total));
        setText('obs-k-verified', total ? pct(Math.round(1000 * verified / total) / 10) : '—');
        setText('obs-k-decisions', num(cat.architectural || 0));
        setText('obs-k-commitments', num(cat.commitment || 0));
        const recent = (m.recent || []).slice(0, 8);
        setHtml('obs-knowledge-activity', recent.length
          ? recent.map((e) => '<div class="obs-bar-row"><span class="obs-rank-note">'
              + esc(String(e.at || '').slice(11, 16)) + '</span><span class="obs-bar-label">'
              + esc(e.action) + '</span><span class="obs-note" style="margin:0">'
              + esc(String(e.detail || '').slice(0, 70)) + '</span></div>').join('')
          : '<div class="obs-empty">no memory activity yet — the first <b>hivv memory remember</b> starts it</div>');
      }
    }

    // MIND — always the public projection (cards are advertisements, and a
    // hive-private card is never a stranger's to read).
    const c = k.cards;
    if (c && Array.isArray(c.cards)) {
      setHtml('obs-card-list', c.cards.length
        ? '<div class="obs-note">advertised now</div>' + c.cards.slice(0, 6).map((x) =>
            '<div class="obs-bar-row"><span class="obs-bar-label" title="' + esc(x.title) + '">' + esc(String(x.title || '').slice(0, 42))
            + '</span><span class="obs-bar-num" style="width:auto;text-align:left">' + esc(x.kind || '') + '</span></div>').join('')
        : '<div class="obs-empty">no cards advertised yet</div>');
    } else if (c) {
      setHtml('obs-card-list', '');
    }

    const t = k.topics;
    if (t && Array.isArray(t.topics)) {
      const list = t.topics.slice(0, 12);
      setHtml('obs-mind-topic-list', list.length
        ? '<div class="obs-note">topics, last ' + num(t.days) + ' days</div>'
          + list.map((x) => '<div class="obs-chip" title="' + esc(x.cards || '') + ' cards">'
              + esc(x.concept || x.topic || '') + ' <b>' + num(x.cards || x.n || 0) + '</b></div>').join('')
        : '<div class="obs-empty">no topics yet</div>');
    } else if (t) {
      setHtml('obs-mind-topic-list', '');
    }
  }

  function renderRouting(r) {
    if (!r || r.ok !== true) {
      setHtml('obs-routing-weights', '');
      setHtml('obs-routing-candidates', '<div class="obs-empty">'
        + esc((r && (r.reason || r.error)) || 'router unavailable') + '</div>');
      setText('obs-routing-guard', '');
      return;
    }
    const rd = r.routing || {};
    const weights = rd.weights || {};
    const entries = Object.entries(weights).sort((a, b) => b[1] - a[1]);
    const maxW = Math.max(1, ...entries.map(([, w]) => w));
    setHtml('obs-routing-weights', entries.length
      ? '<div class="obs-note">weights in force for <b>' + esc(r.mode || 'balanced') + '</b> — score = '
        + esc(rd.score || '100·Σ(w·f)/Σ(w)') + '</div>'
        + entries.map(([k, w]) =>
          '<div class="obs-bar-row"><span class="obs-bar-label">' + esc(k)
          + '</span><span class="obs-bar"><i style="width:' + Math.round(100 * w / maxW)
          + '%"></i></span><span class="obs-bar-num">' + (Math.round(w * 100) / 100) + '</span></div>').join('')
      : '<div class="obs-empty">no weight table</div>');

    const cands = (r.candidates || []).slice(0, 6);
    setHtml('obs-routing-candidates', cands.length
      ? '<div class="obs-note">candidates, best first</div>' + cands.map((c, i) => {
          const f = c.factors || {};
          const top = Object.entries(f)
            .filter(([, v]) => typeof v === 'number')
            .sort((a, b) => Math.abs(b[1] - 0.5) - Math.abs(a[1] - 0.5))
            .slice(0, 3)
            .map(([k, v]) => k + ' ' + (Math.round(v * 100) / 100))
            .join(' · ');
          return '<div class="obs-bar-row"><span class="obs-rank">' + (i + 1) + '</span>'
            + '<span class="obs-bar-label" title="' + esc(c.name || c.nodeId || '') + '">'
            + esc(String(c.name || c.nodeId || c.url || 'candidate').slice(0, 26)) + '</span>'
            + '<span class="obs-bar-num" style="width:auto;flex:1;text-align:left;color:var(--muted);font-size:.72rem">'
            + esc(top || 'no factor data') + '</span>'
            + '<span class="obs-bar-num">' + (c.score != null ? c.score : '—') + '</span></div>';
        }).join('')
      : '<div class="obs-empty">no candidates</div>');

    const g = r.guard || {};
    setText('obs-routing-guard', g.quarantined && g.quarantined.length
      ? 'quarantined from routing: ' + g.quarantined.join(', ') + ' — ' + (g.note || '')
      : '');
  }

  // ══════════════════════════════════════════════════════════════════════
  // 3 · PREDICT — /api/observatory/predict
  // ══════════════════════════════════════════════════════════════════════
  function renderPredict(d, entry) {
    if (!d || d.ok !== true) { panelError('obs-pulse', '/api/observatory/predict'); return; }
    clearError('obs-pulse');
    markSources('obs-pulse', d.sources);
    markSources('obs-predict-side', d.sources);

    renderPulseStatus(d.status);
    renderForecast(d.forecast);
    renderSchedule(d.schedule);
    renderPredictSources(d.sources, d.status);
  }

  function renderPulseStatus(s) {
    if (!s || s.state === 'absent') {
      setText('obs-pulse-badge', 'not trained');
      setText('obs-pulse-note', (s && (s.error || s.reason)) || 'ml/pulse_refresh.py has not run here');
      return;
    }
    const stale = s.forecast_valid === false;
    setText('obs-pulse-badge', stale ? 'profile only' : 'forecast live');
    const age = s.age_days != null ? (Math.round(s.age_days * 10) / 10) : null;
    setText('obs-pulse-note',
      (s.model || 'model') + (age != null ? ' · trained ' + age + 'd ago' : '')
      + (stale ? ' · dated forecast expired (refuses honestly)' : ''));
  }

  function renderForecast(f) {
    if (!f || f.ok !== true || !f.blocks) {
      chart('obs-chart-forecast', null);
      setHtml('obs-forecast-note', '<div class="obs-empty">'
        + esc((f && (f.refusal || f.error)) || 'forecast unavailable — run ml/pulse_refresh.py') + '</div>');
      return;
    }
    const blk = f.blocks.demand_requests || {};
    const p10 = blk.p10 || [], p50 = blk.p50 || [], p90 = blk.p90 || [];
    const labels = p50.map((_v, i) => {
      const t = new Date((f.start_ms || Date.now()) + i * 3600000);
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
      + (f.valid === false ? ' · EXPIRED' : ''));
  }

  function renderSchedule(s) {
    if (!s || s.ok !== true || !(s.windows || []).length) {
      setHtml('obs-window', '<div class="obs-empty">'
        + esc((s && (s.refusal || s.error)) || 'no confident window') + '</div>');
      return;
    }
    const w = s.windows[0];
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

  function renderPredictSources(sources, status) {
    if (!sources) return;
    const rows = Object.entries(sources);
    const s = status || {};
    setHtml('obs-predict-sources',
      rows.map(([k, v]) => '<div class="obs-kv"><span>' + esc(k)
        + '</span><b style="color:' + (v === 'ok' ? 'var(--accent)' : 'var(--warn)') + '">'
        + esc(v) + '</b></div>').join('')
      + '<div class="obs-kv"><span>model</span><b>' + esc(s.model || '—') + '</b></div>'
      + '<div class="obs-kv"><span>series hash</span><b style="font-size:.72rem">'
        + esc(String(s.series_hash || '—').slice(0, 12)) + '</b></div>'
      + '<div class="obs-kv"><span>forecast valid</span><b>'
        + (s.forecast_valid ? 'yes' : (s.state === 'absent' ? '—' : 'no')) + '</b></div>');
  }

  // ══════════════════════════════════════════════════════════════════════
  // 4 · IMPROVE — /api/observatory/improve
  // ══════════════════════════════════════════════════════════════════════
  // ── phase 8: the advisory half ────────────────────────────────────────
  // Each line is evidence + a deep link. The renderer never offers a
  // button that acts — the law is "routes to a human, does not block", and
  // a clickable APPROVE here would make the observatory a second Command
  // Center with half the safeguards.
  const ADVICE_SEV = { critical: 'sev-critical', warn: 'sev-medium', info: 'sev-low' };

  function renderAdvice(a, groupedIds) {
    if (!a || a.ok !== true) {
      setHtml('obs-advice-rows', '<div class="obs-empty">'
        + esc((a && (a.reason || a.error)) || 'advice unavailable') + '</div>');
      setText('obs-advice-counts', '');
      setText('obs-advice-verify', '');
      return;
    }
    const all = a.findings || [];
    // K3.3: findings already shown inside a group are not repeated here —
    // one story, one place. The badge still counts ALL of them.
    const skip = groupedIds instanceof Set ? groupedIds : new Set();
    const findings = all.filter((f) => !skip.has(f.id));
    const c = a.counts || {};
    setText('obs-advice-counts', all.length
      ? '🔴 ' + num(c.critical) + ' · 🟡 ' + num(c.warn) + ' · 🔵 ' + num(c.info)
      : 'nothing outstanding');

    setHtml('obs-advice-rows', findings.length
      ? findings.map((f) =>
          '<div class="obs-bar-row" style="align-items:flex-start;flex-wrap:wrap">'
          + '<span class="obs-chip ' + (ADVICE_SEV[f.severity] || 'sev-low') + '">'
          + esc(f.severity) + '</span>'
          + '<span style="flex:1;min-width:220px">'
          + '<b>' + esc(f.finding) + '</b>'
          + '<div class="obs-note" style="margin:2px 0 0">' + esc(f.recommendation) + '</div>'
          + '<div class="obs-note" style="margin:2px 0 0">evidence: '
          + esc((f.evidence || []).map((e) => e.source + ' = ' + e.value).join(' · '))
          + '</div>'
          + '</span>'
          + (f.action && f.action.href
              ? '<a class="obs-bar-num" style="width:auto;text-align:right" href="'
                + esc(f.action.href) + '">' + esc(f.action.label || 'open') + '</a>'
              : '')
          + '</div>').join('')
      : (all.length && skip.size
          ? '<div class="obs-note">every remaining finding is shown in a group above.</div>'
          : '<div class="obs-chip ok">no outstanding findings — every source answered and none is in breach</div>'));

    // phase-8 item 9: say plainly that a true before/after needs a baseline
    const v = a.verification;
    setText('obs-advice-verify', v
      ? 'verification basis: ' + esc(v.basis || '—')
        + ' · baseline: ' + (v.baseline == null ? '—' : esc(v.baseline))
        + ' · ' + esc(v.baseline_note || '')
      : '');
  }

  function renderImprove(d, entry) {
    if (!d || d.ok !== true) { panelError('obs-proposals', '/api/observatory/improve'); return; }
    clearError('obs-proposals');
    markSources('obs-proposals', d.sources);
    markSources('obs-attention', d.sources);

    renderProposals(d.proposals);
    renderAttention(d.attention);
    // K3.3: grouped findings first (one story = one block), and the flat
    // list below shows only what did NOT group — no finding appears twice.
    const groupedIds = renderGroups(d.groups);
    renderAdvice(d.advice, groupedIds);
  }

  // One line of evidence, in English: the group must be able to say WHY it
  // exists (obs-correlate law — similarity alone never merges).
  function _evLine(e) {
    if (!e || !e.type) return '';
    if (e.type === 'shared_id') return 'shares ' + esc(e.key || 'id') + ' ' + esc(String(e.value || '').slice(0, 12));
    if (e.type === 'same_component') return 'same component (' + esc(e.component) + ') within ' + Math.round((e.window_ms || 0) / 60000) + 'm';
    if (e.type === 'dependency') return 'dependency: ' + esc((e.path || []).join(' → '));
    return esc(e.type);
  }

  /**
   * K3.3 — render correlated groups as ONE story each.
   * @returns {Set} the finding ids that grouped (the flat list skips them)
   */
  function renderGroups(g) {
    const ids = new Set();
    const box = el('obs-groups');
    if (!box) return ids;
    if (!g || !Array.isArray(g.groups) || !g.groups.length) {
      setHtml('obs-groups', '');
      return ids;
    }
    setHtml('obs-groups', g.groups.map((grp) => {
      const members = (grp.members || []);
      members.forEach((m) => { if (m && m.id) ids.add(m.id); });
      const ev = (grp.evidence || []).map(_evLine).filter(Boolean);
      return '<div style="border:1px solid var(--obs-border,#2a3a52);border-radius:8px;'
        + 'padding:8px 10px;margin-bottom:8px;background:rgba(120,160,255,0.05)">'
        + '<div class="obs-note" style="margin-bottom:4px">🔗 <b>ONE STORY · '
        + num(members.length) + ' finding' + (members.length === 1 ? '' : 's')
        + '</b> · ' + esc((grp.components || []).join(' · ') || 'related')
        + (grp.span_ms != null ? ' · span ' + Math.round(grp.span_ms / 1000) + 's' : '')
        + '</div>'
        + members.map((m) =>
            '<div class="obs-bar-row" style="align-items:flex-start">'
            + '<span class="obs-chip ' + (ADVICE_SEV[m.severity] || 'sev-low') + '">'
            + esc(m.severity || 'info') + '</span>'
            + '<span style="flex:1;min-width:200px"><b>' + esc(m.finding || m.id || '') + '</b></span>'
            + '</div>').join('')
        + '<div class="obs-note" style="margin-top:4px">evidence: '
        + esc(ev.join(' · ')) + '</div>'
        + '</div>';
    }).join('')
    + '<div class="obs-note" style="margin-bottom:6px">grouped by evidence, never by similarity — '
    + num(g.ungrouped_count) + ' other finding(s) did not correlate and are listed below.</div>');
    return ids;
  }

  function renderProposals(p) {
    if (!p || p.ok !== true) {
      setHtml('obs-proposal-counts', '<div class="obs-empty">'
        + esc((p && (p.reason || p.error)) || 'proposal funnel unavailable') + '</div>');
      setHtml('obs-proposal-open', '');
      return;
    }
    const counts = p.counts || {};
    const entries = Object.entries(counts).sort((a, b) => b[1] - a[1]);
    setHtml('obs-proposal-counts',
      '<div class="obs-kv"><span>proposals the hive is working on</span><b>' + num(p.total) + '</b></div>'
      + (p.red_team_excluded ? '<div class="obs-note">' + num(p.red_team_excluded)
          + ' hostile-testing row(s) recorded but not counted</div>' : '')
      + (entries.length
        ? entries.map(([k, n]) => '<div class="obs-chip">' + esc(k) + ' <b>' + num(n) + '</b></div>').join('')
        : '<div class="obs-empty">no proposals yet</div>'));

    const open = (p.open || []).slice(0, 8);
    setHtml('obs-proposal-open', open.length
      ? '<div class="obs-note">in flight</div>' + open.map((x) =>
          '<div class="obs-bar-row"><span class="obs-bar-label" title="' + esc(x.id) + '">'
          + esc(String(x.title || x.id || '').slice(0, 40)) + '</span>'
          + '<span class="obs-bar-num" style="width:auto;text-align:left">' + esc(x.state || '') + '</span></div>').join('')
      : '');
  }

  function renderAttention(a) {
    if (!a) return;
    const s = a.slo;
    if (s && s.ok !== false) {
      const rows = s.slo || [];
      setHtml('obs-slo', rows.length ? rows.map((x) => {
        const cls = x.status === 'ok' ? 'slo-ok' : (x.status === 'breach' ? 'slo-bad' : 'slo-warn');
        return '<div class="obs-chip ' + cls + '" title="' + esc(x.id) + ' target ' + esc(x.target)
          + ' actual ' + esc(x.actual) + (x.burn_rate != null ? ' · burn ' + esc(x.burn_rate) : '') + '">'
          + esc(x.name || x.id) + ' <b>' + esc(x.status || '—') + '</b></div>';
      }).join('') : '<div class="obs-chip">no SLO samples yet</div>');
    } else if (s) {
      setHtml('obs-slo', '<div class="obs-empty">SLO unavailable</div>');
    }

    const inc = a.incidents;
    if (inc && inc.ok !== false) {
      const rows = inc.by_type || [];
      setHtml('obs-incident-count',
        '<div class="obs-kv"><span>open incidents</span><b>' + num(inc.total) + '</b></div>'
        + (rows.length
          ? rows.map((r) => '<div class="obs-chip sev-' + esc(String(r.severity || 'unknown').toLowerCase())
              + '">' + esc(r.incident_type) + ' <b>' + num(r.n || r.count) + '</b></div>').join('')
          : '<div class="obs-chip ok">no open incidents</div>'));
    } else if (inc) {
      setHtml('obs-incident-count', '<div class="obs-empty">'
        + esc(inc.reason || 'incident counts unavailable') + '</div>');
    }

    const sig = a.signals;
    if (sig && sig.ok !== false) {
      const list = (sig.active_signals || []).slice(0, 6);
      setHtml('obs-attention-signals', list.length
        ? '<div class="obs-note">guard signals needing a look</div>'
          + list.map((x) => '<div class="obs-chip sev-' + esc(x.severity) + '">'
              + esc(x.kind) + ' <b>' + num(x.n) + '</b></div>').join('')
        : '');
    } else if (sig) {
      setHtml('obs-attention-signals', '');
    }
  }

  // ══════════════════════════════════════════════════════════════════════
  // MEASURE — /api/observatory/measure
  // ══════════════════════════════════════════════════════════════════════
  // The numbers behind every other tab: latency · TTFT · throughput ·
  // input/output tokens · errors · timeouts · usage · quota · model
  // performance · provider reliability. Three rules this renderer keeps:
  //   · null renders '—', a measured 0 renders '0' (the null law)
  //   · every windowed figure SAYS its window (since boot vs last N days)
  //   · a null block gets an honest empty-state, never a fabricated row
  const MEASURE_PANELS = ['obs-measure-latency', 'obs-measure-throughput',
    'obs-measure-tokens', 'obs-measure-quota', 'obs-measure-errors',
    'obs-measure-reliability', 'obs-measure-models'];

  function mEmpty(msg) {
    return '<div class="obs-empty">' + esc(msg) + '</div>';
  }
  function mKv(k, v) {
    return '<div class="obs-kv"><span>' + esc(k) + '</span><b>' + v + '</b></div>';
  }
  // the SLO chip mapping IMPROVE already uses — one vocabulary for the page
  function sloChip(status) {
    const cls = status === 'ok' ? 'slo-ok' : (status === 'breach' ? 'slo-bad' : 'slo-warn');
    return '<span class="obs-chip ' + cls + '">' + esc(status || 'unknown') + '</span>';
  }

  function renderMeasure(d, entry) {
    if (!d || d.ok !== true) {
      panelError('obs-measure-latency', '/api/observatory/measure');
      return;
    }
    clearError('obs-measure-latency');
    MEASURE_PANELS.forEach((id) => markSources(id, d.sources));

    // ── LATENCY & TTFT ──────────────────────────────────────────────────
    // Two windows side by side: the in-process histogram (exact, resets on
    // restart) and the provenance window (durable, aggregated). The note
    // underneath says which is which — a percentile with no window is a
    // rumour.
    const lat = d.latency || {};
    let latHtml = '';
    if (Array.isArray(lat.histogram) && lat.histogram.length) {
      latHtml += '<table class="obs-table"><tr><th>metric</th><th class="n">p50</th>'
        + '<th class="n">p95</th><th class="n">p99</th><th class="n">samples</th></tr>'
        + lat.histogram.slice(0, 8).map((h) => {
            const lbl = Object.entries(h.labels || {})
              .map(([k, v]) => k + '=' + v).join(' ');
            return '<tr><td>' + esc(h.metric)
              + (lbl ? ' <span class="muted">' + esc(lbl) + '</span>' : '')
              + '</td><td class="n">' + num(h.p50) + '</td><td class="n">' + num(h.p95)
              + '</td><td class="n">' + num(h.p99) + '</td><td class="n">' + num(h.count)
              + '</td></tr>';
          }).join('') + '</table>';
    } else {
      latHtml += mEmpty('no in-process samples yet (this window resets on restart)');
    }
    if (lat.window) {
      latHtml += '<div class="obs-note">durable window — last ' + num(lat.days) + ' days</div>'
        + mKv('p50 · p95 · avg', num(lat.window.p50_ms) + ' · ' + num(lat.window.p95_ms)
            + ' · ' + num(lat.window.avg_ms) + ' ms')
        + mKv('requests in window', num(lat.window.requests));
    } else {
      latHtml += '<div class="obs-note">durable window: no data (needs the database)</div>';
    }

    const tt = d.ttft || {};
    let ttHtml = '<div class="obs-note"><b>time to first token</b></div>';
    if (Array.isArray(tt.histogram) && tt.histogram.length) {
      ttHtml += '<table class="obs-table"><tr><th>transport</th><th class="n">p50</th>'
        + '<th class="n">p95</th><th class="n">samples</th></tr>'
        + tt.histogram.map((h) => '<tr><td>' + esc((h.labels && h.labels.transport) || '—')
            + '</td><td class="n">' + num(h.p50) + '</td><td class="n">' + num(h.p95)
            + '</td><td class="n">' + num(h.count) + '</td></tr>').join('') + '</table>';
    } else {
      ttHtml += mEmpty('no streaming first-token samples yet');
    }
    if (tt.window) {
      ttHtml += mKv('window avg · p95', num(tt.window.avg_ms) + ' · '
        + num(tt.window.p95_ms) + ' ms');
    }
    if (tt.ewma) {
      ttHtml += mKv('per-bee EWMA spread', num(tt.ewma.min_ms) + '–' + num(tt.ewma.max_ms)
        + ' ms · ' + num(tt.ewma.measured) + ' measured');
    }
    setHtml('obs-measure-latency-body', latHtml
      + '<div style="margin-top:10px">' + ttHtml + '</div>'
      + (lat.note ? '<div class="obs-note">' + esc(lat.note) + '</div>' : ''));

    // ── THROUGHPUT ──────────────────────────────────────────────────────
    const th = d.throughput || {};
    let thHtml = '';
    if (Array.isArray(th.histogram) && th.histogram.length) {
      thHtml += '<table class="obs-table"><tr><th>bee / model</th><th class="n">p50</th>'
        + '<th class="n">p95</th><th class="n">samples</th></tr>'
        + th.histogram.slice(0, 6).map((h) => {
            const l = h.labels || {};
            return '<tr><td>' + esc([l.node, l.model].filter(Boolean).join(' / ') || '—')
              + '</td><td class="n">' + num(h.p50) + '</td><td class="n">' + num(h.p95)
              + '</td><td class="n">' + num(h.count) + '</td></tr>';
          }).join('') + '</table>';
    } else {
      thHtml += mEmpty('no throughput samples yet');
    }
    if (Array.isArray(th.top) && th.top.length) {
      thHtml += '<div class="obs-note">fastest right now (EWMA)</div>'
        + th.top.map((r) => mKv([r.node, r.model].filter(Boolean).join(' / ') || '—',
            num(r.tps) + ' t/s'
            + (r.ok_rate != null ? ' · ' + pct(r.ok_rate) + ' ok' : ''))).join('');
    }
    setHtml('obs-measure-throughput-body', thHtml);

    // ── TOKENS & USAGE ──────────────────────────────────────────────────
    const tk = d.tokens;
    const us = d.usage;
    let tkHtml = '';
    if (tk) {
      tkHtml += mKv('input · output tokens (' + num(tk.days) + 'd)',
          num(tk.input) + ' · ' + num(tk.output))
        + mKv('requests (' + num(tk.days) + 'd)', num(tk.requests))
        + (tk.cost_usd != null ? mKv('cost (' + num(tk.days) + 'd)', '$' + num(tk.cost_usd)) : '');
    } else {
      tkHtml += mEmpty('no provenance rows in this window (needs the database)');
    }
    const today = (us && us.performance) || null;
    tkHtml += '<div class="obs-note">today, hub-wide</div>'
      + mKv('requests · tokens', num(today && today.requests_today) + ' · '
          + num(today && today.tokens_today))
      + mKv('cost · success rate',
          (today && today.cost_today != null ? '$' + num(today.cost_today) : '—') + ' · '
          + (today && today.success_rate != null ? pct(today.success_rate) : '—'));
    setHtml('obs-measure-tokens-body', tkHtml);

    // ── QUOTA ───────────────────────────────────────────────────────────
    const q = d.quota || {};
    let qHtml = '';
    if (q.limits) {
      qHtml += '<div class="obs-note">per-principal limits (the gate\u2019s own defaults)</div>'
        + mKv('requests / min · hour · day', num(q.limits.requestsPerMinute) + ' · '
            + num(q.limits.requestsPerHour) + ' · ' + num(q.limits.requestsPerDay))
        + mKv('requests / month', num(q.limits.requestsPerMonth))
        + mKv('tokens / hour · day · month', num(q.limits.tokensPerHour) + ' · '
            + num(q.limits.tokensPerDay) + ' · ' + num(q.limits.tokensPerMonth));
    }
    if (q.consumption) {
      qHtml += '<div class="obs-note">consumption today (hive-wide)</div>'
        + mKv('requests · tokens', num(q.consumption.requests_today) + ' · '
            + num(q.consumption.tokens_today));
    }
    // null = never recorded (no rejection yet), NOT a measured 0
    qHtml += mKv('rejections since boot', num(q.rejections));
    if (q.bridge && q.bridge.allowance_percent != null) {
      qHtml += mKv('bridge allowance', num(q.bridge.allowance_percent) + '% ('
        + esc(q.bridge.allowance_mode || '—') + ')');
    }
    if (q.note) qHtml += '<div class="obs-note">' + esc(q.note) + '</div>';
    setHtml('obs-measure-quota-body', qHtml);

    // ── ERRORS & TIMEOUTS ───────────────────────────────────────────────
    const er = d.errors;
    let erHtml = '';
    if (er) {
      erHtml += mKv('errors since boot', num(er.total))
        + mKv('timeouts', num(er.timeouts)
            + (er.timeout_share != null ? ' · ' + pct(er.timeout_share) + ' of errors' : ''));
      // the taxonomy pre-seeds EVERY class (measured zeros) — bars are for
      // classes that actually occurred; the zero lives honestly in the total
      // line above, and eight empty rows would be noise, not truth.
      const classes = Object.entries(er.by_class || {})
        .filter(([, v]) => v > 0).sort((a, b) => b[1] - a[1]);
      if (classes.length) {
        const max = classes[0][1] || 1;
        erHtml += '<div class="obs-note">by class</div>'
          + classes.slice(0, 8).map(([k, v]) =>
              '<div class="obs-bar-row"><span class="obs-bar-label">' + esc(k) + '</span>'
              + '<span class="obs-bar"><i style="width:'
              + Math.max(2, Math.round((v / max) * 100)) + '%"></i></span>'
              + '<span class="obs-bar-num">' + num(v) + '</span></div>').join('');
      } else {
        erHtml += mEmpty('no error classes yet — a measured zero, not missing data');
      }
      if (er.window) erHtml += '<div class="obs-note">' + esc(er.window) + '</div>';
    } else {
      erHtml = mEmpty('error taxonomy unavailable');
    }
    setHtml('obs-measure-errors-body', erHtml);

    // ── PROVIDER RELIABILITY ────────────────────────────────────────────
    const rel = d.reliability || {};
    let relHtml = '';
    if (Array.isArray(rel.endpoints) && rel.endpoints.length) {
      relHtml += '<div class="obs-note">endpoints — the same durable window</div>'
        + '<table class="obs-table"><tr><th>endpoint</th><th class="n">requests</th>'
        + '<th class="n">failures</th><th class="n">success</th></tr>'
        + rel.endpoints.map((e) => '<tr><td>' + esc(e.endpoint) + '</td>'
            + '<td class="n">' + num(e.requests) + '</td>'
            + '<td class="n">' + num(e.failures) + '</td>'
            + '<td class="n">' + (e.success_rate == null ? '—' : pct(e.success_rate))
            + '</td></tr>').join('') + '</table>';
    } else {
      relHtml += mEmpty('no endpoint ledger (needs the database)');
    }
    if (Array.isArray(rel.breakers)) {
      relHtml += '<div class="obs-note">circuit breakers</div>'
        + (rel.breakers.length
          ? rel.breakers.map((b) => '<span class="obs-chip" title="'
              + esc(b.provider + ' · failures ' + b.failures) + '">'
              + esc(b.provider) + ': ' + esc(b.state) + '</span>').join('')
          : mEmpty('none has tripped yet'));
    }
    const rb = rel.relay;
    if (rb) {
      const av = rb.availability;
      relHtml += '<div class="obs-note">relay ledger (since boot)</div>'
        + mKv('queued · running · done · failed',
            num(rb.queued) + ' · ' + num(rb.running) + ' · ' + num(rb.done) + ' · '
            + num(rb.failed))
        + mKv('availability', (av && av.actual != null ? pct(av.actual * 100) + ' ' : '')
            + sloChip(av ? av.status : 'unknown'));
    }
    setHtml('obs-measure-reliability-body', relHtml);

    // ── MODEL PERFORMANCE ───────────────────────────────────────────────
    const md = d.models;
    if (md && Array.isArray(md.rows) && md.rows.length) {
      setHtml('obs-measure-models-body',
        '<table class="obs-table"><tr><th>bee</th><th>model</th><th>via</th>'
        + '<th class="n">t/s</th><th class="n">TTFT</th><th class="n">latency</th>'
        + '<th class="n">ok rate</th><th class="n">samples</th></tr>'
        + md.rows.map((r) => '<tr><td>' + esc(r.node || '—') + '</td><td>'
            + esc(r.model || '—') + '</td><td class="muted">' + esc(r.via) + '</td>'
            + '<td class="n">' + num(r.tps) + '</td>'
            + '<td class="n">' + (r.ttfb_ms == null ? '—' : num(r.ttfb_ms) + ' ms') + '</td>'
            + '<td class="n">' + (r.latency_ms == null ? '—' : num(r.latency_ms) + ' ms')
            + '</td>'
            + '<td class="n">' + (r.ok_rate == null ? '—' : pct(r.ok_rate)) + '</td>'
            + '<td class="n">' + num(r.samples) + '</td></tr>').join('') + '</table>'
        + '<div class="obs-note">EWMA — seeded from the database on restart, then '
        + 'moved by live completions. TTFT and ok rate stay null until a bee is '
        + 'actually measured.</div>');
    } else {
      setHtml('obs-measure-models-body',
        mEmpty('no completions measured yet — this fills as bees answer'));
    }
  }

  // ══════════════════════════════════════════════════════════════════════
  // 5 · SYSTEM — /api/observatory/system   (CENTER A, plan §8 phase 2)
  // ══════════════════════════════════════════════════════════════════════
  // The live component map. THE LAW: unknown renders grey-white with a
  // dashed border and says WHY — it never inherits a neighbour's green.
  const SYS_EMOJI = { healthy: '🟢', degraded: '🟡', failed: '🔴',
                      unknown: '⚪', maintenance: '🔵' };
  let sysComponents = [];

  function renderSystem(d, entry) {
    if (!d || d.ok !== true || !d.health || !Array.isArray(d.health.components)) {
      panelError('obs-sysmap', '/api/observatory/system');
      return;
    }
    clearError('obs-sysmap');
    // No public-projection fallback here: that machinery went away with the
    // door merge, and markSources() already colours this panel from the
    // door's own sources map. The name of the removed helper is deliberately
    // not written above — test_operator_gated_endpoints_request_the_
    // public_projection asserts it appears NOWHERE in this file, comments
    // included, and an explanatory comment is exactly how such a name
    // creeps back in.
    markSources('obs-sysmap', d.sources);

    const h = d.health;
    sysComponents = h.components;

    const counts = h.counts || {};
    setText('obs-system-counts', Object.entries(counts)
      .filter(([, n]) => n > 0)
      .map(([k, n]) => SYS_EMOJI[k] + ' ' + n)
      .join('  '));

    setHtml('obs-sysmap', h.components.map((c) =>
      '<button type="button" class="obs-sysnode" data-sys="' + esc(c.id) + '"'
      + ' data-state="' + esc(c.state) + '"'
      + ' title="' + esc(c.what || '') + ' — ' + esc(c.detail || '') + '">'
      + '<span class="n">' + (c.icon || '') + ' ' + esc(c.name) + '</span>'
      + '<span class="s">' + SYS_EMOJI[c.state] + ' ' + esc(c.state)
      + '</span></button>').join(''));

    showSystemDetail(sysComponents[0]);
  }

  function showSystemDetail(c) {
    if (!c) { setHtml('obs-sysdetail', '<div class="obs-empty">select a component</div>'); return; }
    document.querySelectorAll('.obs-sysnode').forEach((n) =>
      n.classList.toggle('sel', n.dataset.sys === c.id));

    const deps = (c.depends_on || []).map((id) => {
      const dep = sysComponents.find((x) => x.id === id);
      const st = dep ? dep.state : 'unknown';
      return '<b>' + esc(dep ? dep.name : id) + '</b> (' + SYS_EMOJI[st] + ' ' + esc(st) + ')';
    });
    const blocked = (c.blocked_by || []).map((b) => b.id);
    const capped = (c.capped_by || []);

    setHtml('obs-sysdetail',
      '<div class="h">' + (c.icon || '') + ' ' + esc(c.name)
      + ' <span class="obs-chip sev-' + (c.state === 'failed' ? 'critical'
          : c.state === 'degraded' ? 'medium' : 'low') + '">'
      + SYS_EMOJI[c.state] + ' ' + esc(c.state) + '</span>'
      + (c.has_probe ? '' : '<span class="obs-chip">no probe yet</span>')
      + '</div>'
      + '<div class="obs-note" style="margin-top:6px">' + esc(c.detail || '') + '</div>'
      + '<div class="dep">what it is: ' + esc(c.what || '—') + '</div>'
      + (deps.length ? '<div class="dep">rests on: ' + deps.join(' · ') + '</div>'
                     : '<div class="dep">rests on: nothing</div>')
      + (blocked.length ? '<div class="dep blocked">⚠ blocked by a failed dependency: '
          + esc(blocked.join(', ')) + '</div>' : '')
      + (capped.length ? '<div class="dep">downgraded because of: '
          + esc(capped.join(', ')) + '</div>' : '')
      + (c.measured ? '<div class="dep">measured: '
          + esc(Object.entries(c.measured)
            .map(([k, v]) => k + ' ' + (typeof v === 'number' ? Math.round(v * 100) / 100 : v))
            .join(' · ')) + '</div>' : ''));
  }

  // Delegation, not inline onclick: a handler written into innerHTML cannot
  // reach closure locals (the hivv-dashboard Refresh-Graph lesson).
  function wireSystemMap() {
    const box = el('obs-sysmap');
    if (!box) return;
    box.addEventListener('click', (ev) => {
      const btn = ev.target.closest('[data-sys]');
      if (!btn) return;
      const c = sysComponents.find((x) => x.id === btn.dataset.sys);
      if (c) showSystemDetail(c);
    });
  }

  // ══════════════════════════════════════════════════════════════════════
  // ══════════════════════════════════════════════════════════════════════
  // CENTER B · NETWORK — exists ≠ reachable ≠ willing
  // ══════════════════════════════════════════════════════════════════════
  // Three separate booleans rendered as three separate marks. Collapsing
  // them into one coloured dot is the exact lie this panel exists to avoid.
  const NET_MARK = { willing: '🟢', reachable: '🟡', exists: '⚪' };

  function renderNetwork(d, entry) {
    if (!d || d.ok !== true) { panelError('obs-network', '/api/observatory/network'); return; }
    clearError('obs-network');
    markSources('obs-network', d.sources);
    markSources('obs-peers', d.sources);

    const homes = d.homes || {};
    const c = homes.counts || {};
    setText('obs-net-counts',
      'exists ' + num(c.exists) + ' · reachable ' + num(c.reachable)
      + ' · willing ' + num(c.willing));
    setText('obs-net-law', homes.law || '');

    const nodes = homes.nodes || [];
    setHtml('obs-net-rows', nodes.length
      ? '<div class="obs-bar-row obs-note"><span class="obs-bar-label">home</span>'
        + '<span style="flex:1">exists · reachable · willing</span></div>'
        + nodes.slice(0, 14).map((n) =>
          '<div class="obs-bar-row" title="' + esc(n.node_id) + '">'
          + '<span class="obs-bar-label">' + (n.willing ? '🟢 ' : n.reachable ? '🟡 ' : '⚪ ')
          + esc(String(n.name || n.node_id).slice(0, 16)) + '</span>'
          + '<span style="flex:1;font-size:.78rem;color:var(--muted)">'
          + (n.exists ? '✅' : '—') + ' · '
          + (n.reachable ? '✅' : '—') + ' · '
          + (n.willing ? '✅' : '—')
          + (n.quarantined ? ' · ⛔ quarantined' : '')
          + (n.volunteer ? '' : ' · not offering')
          + '</span>'
          + '<span class="obs-bar-num">' + num(n.models) + 'm</span>'
          + '</div>').join('')
      : '<div class="obs-empty">no homes registered yet</div>');

    const peers = d.peers || {};
    const plist = (peers && peers.peers) || [];
    setHtml('obs-peer-rows', plist.length
      ? '<div class="obs-note">peer hives</div>' + plist.slice(0, 6).map((p) =>
          '<div class="obs-bar-row"><span class="obs-bar-label" title="'
          + esc(p.remote_url || '') + '">🔗 ' + esc(String(p.remote_hive || '').slice(0, 20))
          + '</span><span class="obs-bar-num" style="width:auto;flex:1;text-align:left;color:var(--muted)">'
          + (p.reachable ? '✅ reachable' : '⚪ stale')
          + (p.willing ? ' · 🟢 willing' : ' · not offering')
          + (p.latency_ms != null ? ' · ' + num(p.latency_ms) + 'ms' : '')
          + '</span></div>').join('')
      : '<div class="obs-empty">' + esc((peers && peers.reason) || 'no verified bridges yet') + '</div>');

    const edges = d.edges || {};
    constelist = (edges && edges.edges) || [];
    setHtml('obs-edge-rows', elist.length
      ? '<div class="obs-note">bee ↔ bee, from real events</div>' + elist.slice(0, 6).map((e) =>
          '<div class="obs-bar-row"><span class="obs-bar-label" title="'
          + esc(e.a + ' ↔ ' + e.b) + '">' + esc(String(e.a).slice(0, 12)) + ' ↔ '
          + esc(String(e.b).slice(0, 12)) + '</span>'
          + '<span class="obs-bar-num">' + num(e.votes) + 'v · ' + num(e.jobs) + 'j</span></div>').join('')
      : '<div class="obs-empty">' + esc(edges.reason || 'no cross-bee work recorded yet') + '</div>');
  }

  // ══════════════════════════════════════════════════════════════════════
  // CENTER C · CODE — gates are evidence, null is not zero
  // ══════════════════════════════════════════════════════════════════════
  function renderCode(d, entry) {
    if (!d || d.ok !== true) { panelError('obs-code', '/api/observatory/code'); return; }
    clearError('obs-code');
    markSources('obs-code', d.sources);
    markSources('obs-repo', d.sources);

    const p = d.proposals || {};
    if (p.ok) {
      const counts = Object.entries(p.counts || {}).sort((a, b) => b[1] - a[1]);
      setHtml('obs-code-gates',
        '<div class="obs-kv"><span>changes the hive is working on</span><b>'
        + num(p.total) + '</b></div>'
        + (p.red_team_excluded ? '<div class="obs-note">' + num(p.red_team_excluded)
            + ' hostile-testing row(s) recorded, not counted</div>' : '')
        + '<div class="obs-note">gates a change must clear: '
        + esc((p.gates || []).join(' → ')) + '</div>'
        + counts.map(([k, n]) => '<div class="obs-chip">' + esc(k)
            + ' <b>' + num(n) + '</b></div>').join(''));

      const open = (p.in_flight || []).slice(0, 8);
      setHtml('obs-code-open', open.length
        ? '<div class="obs-note">in flight — with the evidence, not a badge</div>'
          + open.map((x) =>
            '<div class="obs-bar-row"><span class="obs-bar-label" title="' + esc(x.id) + '">'
            + esc(String(x.title || x.id || '').slice(0, 34)) + '</span>'
            + '<span class="obs-bar-num" style="width:auto;flex:1;text-align:left;color:var(--muted)">'
            + esc(x.state || '')
            + (x.tests_passed ? ' · ✅ tests' : ' · ⬜ tests')
            + (x.merge_conflict ? ' · ⚠ conflict' : '')
            + (x.needs_human ? ' · 👤 human' : '')
            + '</span>'
            + '<span class="obs-bar-num">' + num(x.votes) + 'v</span></div>').join('')
        : '<div class="obs-empty">nothing in flight</div>');
    } else {
      setHtml('obs-code-gates', '<div class="obs-empty">'
        + esc(p.reason || 'proposal funnel unavailable') + '</div>');
    }

    const repo = d.repo || {};
    setHtml('obs-repo-rows', repo.ok
      ? '<div class="obs-kv"><span>branch</span><b>' + esc(repo.branch || '—') + '</b></div>'
        + '<div class="obs-kv"><span>head</span><b style="font-size:.72rem">'
        + esc(String(repo.head_ref || '').slice(0, 30)) + '</b></div>'
        + '<div class="obs-kv"><span>dirty</span><b>—</b></div>'
        + '<div class="obs-note">' + esc(repo.dirty_note || '') + '</div>'
      : '<div class="obs-empty">' + esc(repo.reason || 'not a git checkout') + '</div>');

    const fc = d.file_claims || {};
    // null is no data — never a zero, never "clean"
    setHtml('obs-claims', fc.claims == null
      ? '<b>file claims:</b> — <span class="obs-note">' + esc(fc.reason || '') + '</span>'
      : '<b>file claims:</b> ' + num(fc.claims));
  }

  // ══════════════════════════════════════════════════════════════════════
  // PHASE 4 · WORKFLOW
  // ══════════════════════════════════════════════════════════════════════
  function renderWorkflow(d, entry) {
    if (!d || d.ok !== true) { panelError('obs-workflow-queue', '/api/observatory/workflow'); return; }
    clearError('obs-workflow-queue');
    markSources('obs-workflow-queue', d.sources);
    markSources('obs-workflow-router', d.sources);

    const q = d.queue || {};
    if (q.ok) {
      const rows = Object.entries(q)
        .filter(([k, v]) => k !== 'ok' && (typeof v === 'number' || typeof v === 'string'))
        .slice(0, 12);
      setHtml('obs-wf-queue', rows.length
        ? rows.map(([k, v]) => '<div class="obs-kv"><span>' + esc(k)
            + '</span><b>' + esc(String(v)) + '</b></div>').join('')
        : '<div class="obs-empty">queue reports nothing yet</div>');
    } else {
      setHtml('obs-wf-queue', '<div class="obs-empty">'
        + esc(q.reason || 'queue unavailable') + '</div>');
    }

    const r = d.router || {};
    setHtml('obs-wf-router', r.ok
      ? '<div class="obs-kv"><span>endpoints</span><b>' + num(r.endpoints) + '</b></div>'
        + '<div class="obs-kv"><span>providers</span><b>' + num(r.providers) + '</b></div>'
      : '<div class="obs-empty">' + esc(r.reason || 'router unavailable') + '</div>');

    const t = d.tools || {};
    setHtml('obs-wf-tools', t.ok
      ? '<div class="obs-note">' + num(t.count) + ' tools in the catalog</div>'
        + (t.tools || []).slice(0, 8).map((x) =>
            '<div class="obs-chip" title="' + esc(x.capability || '') + '">'
            + esc(x.name) + '</div>').join('')
      : '<div class="obs-empty">' + esc(t.reason || 'catalog unavailable') + '</div>');
  }

  // ══════════════════════════════════════════════════════════════════════
  // PHASE 5 · GOVERNANCE
  // ══════════════════════════════════════════════════════════════════════
  function renderGovernance(d, entry) {
    if (!d || d.ok !== true) { panelError('obs-gov-policy', '/api/observatory/governance'); return; }
    clearError('obs-gov-policy');
    markSources('obs-gov-policy', d.sources);
    markSources('obs-gov-audit', d.sources);

    const p = d.policy || {};
    if (p.ok) {
      setHtml('obs-gov-policy-rows',
        // null pending is "no data", never a zero
        '<div class="obs-kv"><span>grants waiting for a human</span><b>'
        + (p.pending == null ? '—' : num(p.pending)) + '</b></div>'
        + '<div class="obs-kv"><span>allow / ask / deny verdicts</span><b>'
        + num(p.allow) + ' / ' + num(p.ask) + ' / ' + num(p.deny) + '</b></div>'
        + '<div class="obs-note">defaults, first few</div>'
        + Object.entries(p.capabilities || {}).slice(0, 8).map(([k, v]) =>
            '<div class="obs-kv"><span>' + esc(k) + '</span><b>'
            + esc(String(v)) + '</b></div>').join(''));
    } else {
      setHtml('obs-gov-policy-rows', '<div class="obs-empty">'
        + esc(p.reason || 'policy unavailable') + '</div>');
    }

    const a = d.audit;
    if (a && a.ok !== undefined) {
      setHtml('obs-gov-audit-rows',
        '<div class="obs-kv"><span>audit chain</span><b style="color:'
        + (a.ok ? 'var(--accent)' : 'var(--red)') + '">'
        + (a.ok ? 'intact' : 'BROKEN') + '</b></div>'
        + '<div class="obs-kv"><span>entries verified</span><b>'
        + (a.ok ? num(a.rows_checked) : '—') + '</b></div>'
        + (a.ok ? '' : '<div class="obs-note">broken at row ' + num(a.broken_at)
            + ' — ' + esc(a.reason || '') + '</div>'));
    } else {
      setHtml('obs-gov-audit-rows', '<div class="obs-empty">'
        + esc((a && a.reason) || 'audit chain unavailable') + '</div>');
    }

    const t = d.trust;
    setHtml('obs-gov-trust', t && t.ok
      ? '<div class="obs-note">trust bands</div>'
        + Object.entries(t.bands || {}).map(([k, n]) =>
            '<div class="obs-chip">' + esc(k) + ' <b>' + num(n) + '</b></div>').join('')
      : '<div class="obs-empty">' + esc((t && (t.reason || t.error)) || 'trust unavailable') + '</div>');
  }

  // ══════════════════════════════════════════════════════════════════════
  // PHASE 6 · INTELLIGENCE — absent is a state, never a zero
  // ══════════════════════════════════════════════════════════════════════
  function renderIntelligence(d, entry) {
    if (!d || d.ok !== true) { panelError('obs-intel-memory', '/api/observatory/intelligence'); return; }
    clearError('obs-intel-memory');
    markSources('obs-intel-memory', d.sources);
    markSources('obs-intel-models', d.sources);

    const m = d.memory;
    if (m && m.ok !== false) {
      // memory law 2: an unidentified caller sees NONE of it — em dashes,
      // never a measured zero.
      const idd = m.identified;
      setHtml('obs-intel-memory-rows',
        '<div class="obs-kv"><span>memories</span><b>'
        + (idd ? num(m.total) : '—') + '</b></div>'
        + '<div class="obs-kv"><span>by scope</span><b>'
        + (idd ? esc(Object.entries(m.by_scope || {}).map(([k, v]) => k + ' ' + v).join(' · ') || '—') : '—')
        + '</b></div>'
        + (idd ? '' : '<div class="obs-empty">no signed identity — memory is scoped to its owner. Run <b>hivv start</b> or log in.</div>'));
    } else {
      setHtml('obs-intel-memory-rows', '<div class="obs-empty">'
        + esc((m && (m.reason || m.error)) || 'memory unavailable') + '</div>');
    }

    const k = d.knowledge;
    setHtml('obs-intel-cards', k && k.ok
      ? '<div class="obs-note">' + num((k.cards || []).length) + ' cards advertised · '
        + num((k.topics || []).length) + ' topics</div>'
        + (k.cards || []).slice(0, 5).map((c) =>
            '<div class="obs-bar-row"><span class="obs-bar-label" title="' + esc(c.title) + '">'
            + esc(String(c.title || '').slice(0, 40)) + '</span>'
            + '<span class="obs-bar-num" style="width:auto;text-align:left">'
            + esc(c.kind || '') + '</span></div>').join('')
      : '<div class="obs-empty">' + esc((k && k.reason) || 'no cards advertised yet') + '</div>');

    const mo = d.models || {};
    const rows = [];
    const put = (label, s) => {
      if (!s) { rows.push([label, 'absent', 'no artifact here']); return; }
      rows.push([label,
        s.state || (s.model ? 'loaded' : 'present'),
        s.model ? (s.model + (s.age_days != null ? ' · ' + Math.round(s.age_days) + 'd old' : '')) : '']);
    };
    put('HIVV-NET', mo.hivv_net);
    put('HIVV-PULSE', mo.hivv_pulse);
    setHtml('obs-intel-model-rows', rows.map((r) =>
      '<div class="obs-kv"><span>' + esc(r[0]) + '</span><b>'
      + (r[1] === 'absent' ? '—' : esc(r[1]))
      + (r[2] ? ' <span class="obs-note">' + esc(r[2]) + '</span>' : '')
      + '</b></div>').join('')
      + '<div class="obs-note">absent means no artifact — a state, not a zero.</div>');
  }

  // ── K2.6 · THE MODEL REGISTRY (/api/observatory/models) ────────────────
  // One line per component: status · accuracy · drift · calibration.
  // A field nobody measured renders as — with its REASON in the title
  // (law 8): hovering the dash tells you what would answer it.
  function _fieldCell(v) {
    if (!v || typeof v !== 'object') return { text: '—', title: 'not reported' };
    if (v.state === 'measured') {
      let text;
      if (typeof v.value === 'number') {
        text = (v.metric || v.label || '') + ' ' + v.value;
        if (v.n != null) text += ' (n=' + num(v.n) + ')';
      } else if (v.value && typeof v.value === 'object') {
        text = (v.metric || '') + ' ' + Object.keys(v.value).slice(0, 3).join('/');
      } else if (v.value != null) {
        text = String(v.value).slice(0, 46);
      } else if (v.at != null) {
        text = String(v.at).slice(0, 19);
      } else {
        text = 'measured';
      }
      if (v.note) text += ' · ' + v.note;
      if (v.verdict) text += ' · ' + v.verdict;
      return { text, title: (v.metric || '') + (v.n != null ? ' n=' + v.n : '') };
    }
    if (v.state === 'insufficient_data') {
      return { text: 'n/a', title: 'insufficient data: ' + (v.reason || '') };
    }
    // unknown / not_applicable — the reason IS the content (law 8)
    return { text: '—', title: (v.state || '') + ': ' + (v.reason || 'no reason given') };
  }

  function renderRegistry(d) {
    const box = el('obs-registry-rows');
    if (!box) return;
    if (!d || d.ok !== true || !Array.isArray(d.rows)) {
      setHtml('obs-registry-rows', '<div class="obs-empty">'
        + esc((d && (d.reason || d.error)) || 'registry unavailable') + '</div>');
      return;
    }
    const cell = (v) => {
      const c = _fieldCell(v);
      return '<span title="' + esc(c.title) + '">' + esc(c.text) + '</span>';
    };
    setHtml('obs-registry-rows',
      '<div class="obs-note">accuracy · drift · calibration — every dash carries its reason on hover.</div>'
      + d.rows.map((r) =>
        '<div style="border-bottom:1px solid var(--obs-border,#2a3a52);padding:6px 0">'
        + '<div class="obs-bar-row">'
        + '<b style="min-width:130px">' + esc(r.component) + '</b>'
        + '<span class="obs-chip" title="' + esc((r.status && (r.status.reason || r.status.value)) || '') + '">'
        + esc((r.status && r.status.value) || '—') + '</span>'
        + '</div>'
        + '<div class="obs-note" style="display:flex;flex-wrap:wrap;gap:14px;margin-top:2px">'
        + '<span>accuracy: ' + cell(r.accuracy) + '</span>'
        + '<span>drift: ' + cell(r.drift) + '</span>'
        + '<span>calibration: ' + cell(r.calibration) + '</span>'
        + '<span>latency: ' + cell(r.inference_latency) + '</span>'
        + '<span>last eval: ' + cell(r.last_eval) + '</span>'
        + '</div>'
        + (r.retrieval && r.retrieval.state === 'measured'
            ? '<div class="obs-note">retrieval@' + num(r.retrieval.k) + ': precision '
              + esc(r.retrieval.precision_at_k) + ' · recall ' + esc(r.retrieval.recall_at_k)
              + ' · hit ' + esc(r.retrieval.hit_rate) + ' (n=' + num(r.retrieval.n)
              + (r.retrieval.skipped_missing ? ', ' + num(r.retrieval.skipped_missing) + ' skipped missing' : '')
              + ')</div>'
            : '')
        + (r.serving && r.serving.ok
            ? '<div class="obs-note">graph coverage ' + esc(r.serving.coverage)
              + ' of ' + num(r.serving.n) + ' requests — association only</div>'
            : '')
        + '</div>').join('')
      + '<div class="obs-note" style="margin-top:6px">'
      + esc(d.law || 'predictions inform, never authorize') + '</div>');
  }

  // 6 · CONTROL — /api/observatory/control  (law 6: links, never buttons)
  // ══════════════════════════════════════════════════════════════════════
  function renderControl(d, entry) {
    if (!d || d.ok !== true) { panelError('obs-actions', '/api/observatory/control'); return; }
    clearError('obs-actions');
    markSources('obs-actions', d.sources);
    markSources('obs-policy', d.sources);

    setHtml('obs-action-list', (d.actions || []).length
      ? d.actions.map((a) =>
          '<div class="obs-action">'
          + '<a href="' + esc(a.href) + '">' + esc(a.label) + '</a>'
          + '<span class="req">' + esc(a.requires || 'none') + '</span>'
          + '<span class="why">' + esc(a.why || '') + '</span>'
          + (a.cli ? '<span class="cli">' + esc(a.cli) + '</span>' : '')
          + '</div>').join('')
      : '<div class="obs-empty">no actions registered</div>');

    const st = d.stats;
    if (st && st.ok !== false) {
      // null is "no data" — an error sentinel must never render as a count
      setText('obs-pending', st.pending == null ? '—' : num(st.pending));
      setText('obs-policy-defaults',
        num(st.allow) + ' / ' + num(st.ask) + ' / ' + num(st.deny));
    } else {
      setText('obs-pending', '—');
      setText('obs-policy-defaults', '—');
    }

    const au = d.audit;
    if (au && au.ok !== undefined) {
      setText('obs-audit', au.ok ? 'intact' : 'BROKEN');
      const b = el('obs-audit');
      if (b) b.style.color = au.ok ? 'var(--accent)' : 'var(--red)';
      setText('obs-audit-note', au.ok
        ? num(au.rows_checked) + ' entries verified · head ' + esc(au.head || '')
        : 'broken at row ' + num(au.broken_at) + ' — ' + esc(au.reason || ''));
    } else if (au) {
      setText('obs-audit', '—');
      setText('obs-audit-note', esc(au.reason || 'audit chain unavailable'));
    }

    const caps = d.policy && d.policy.capabilities;
    if (caps && typeof caps === 'object') {
      const rows = Object.entries(caps).slice(0, 8);
      setHtml('obs-policy-caps', rows.length
        ? '<div class="obs-note">defaults, first few</div>' + rows.map(([k, v]) =>
            '<div class="obs-kv"><span>' + esc(k) + '</span><b>' + esc(String(v)) + '</b></div>').join('')
        : '');
    } else {
      setHtml('obs-policy-caps', '');
    }
  }

  // ══════════════════════════════════════════════════════════════════════
  // ════════════════════════════════════════════════════════════════════
  // PRIVACY — /api/observatory/privacy
  //
  // One verdict with the evidence under it. The three doors it draws from
  // (privacy/status, privacy/egress, privacy/audit) each answer one
  // question; a human needs them joined, and an agent needs to know whether
  // this box is safe for company data without joining them by hand.
  //
  // Every row carries the resolver that produced it. A check with no source
  // is indistinguishable from a guess — and a privacy panel full of
  // unattributed PASSes is exactly the marketing this edition exists to avoid.
  const PRIVACY_VERDICT = {
    locked_down: ['🔒', 'locked down'], closed: ['🟢', 'closed'],
    partial: ['🟡', 'partly open'], open: ['🟠', 'open'],
    unknown: ['⚪', 'unknown'],
  };

  function renderCrypto(d, entry) {
    if (!d || d.ok !== true) {
      panelError('obs-crypto-keystore-body', '/api/observatory/crypto');
      return;
    }
    clearError('obs-crypto-keystore-body');
    markSources('obs-crypto-keystore', d.sources);

    const ks = d.keystore || {};
    const pr = d.protection || {};
    setText('obs-crypto-backend', (ks.backend === 'keyring' ? 'KEYRING' : 'FILE FLOOR')
      + (ks.cli ? ' / ' + ks.cli : ''));

    // Keystore: backend + WHY, then the counts. Never a name, path or value.
    let kh = '<div style="display:flex;justify-content:space-between;gap:12px;'
      + 'padding:6px 0;border-bottom:1px solid rgba(255,255,255,.06)">'
      + '<span>backend</span><span style="color:#00ff88">' + esc(ks.backend || 'unknown')
      + '</span></div>';
    kh += '<div style="display:flex;justify-content:space-between;gap:12px;'
      + 'padding:6px 0;border-bottom:1px solid rgba(255,255,255,.06)"'
      + ' title="' + esc(ks.policy || '') + '"><span>why</span>'
      + '<span style="color:#94a3b8;font-size:.82rem;text-align:right">'
      + esc(ks.reason || '') + '</span></div>';
    kh += '<div style="display:flex;justify-content:space-between;gap:12px;'
      + 'padding:6px 0;border-bottom:1px solid rgba(255,255,255,.06)">'
      + '<span>keys in store</span><span title="tracked by secret-store - '
      + 'the signing key is reported under ROTATION, not here">'
      + num(pr.keys) + '</span></div>';
    const fb = Number(pr.fallbacks) || 0;
    kh += '<div style="display:flex;justify-content:space-between;gap:12px;'
      + 'padding:6px 0;border-bottom:1px solid rgba(255,255,255,.06)">'
      + '<span>keyring fallbacks</span><span style="color:'
      + (fb > 0 ? '#ffb020' : '#00ff88') + '">' + num(fb)
      + (fb > 0 ? ' (counted, not hidden)' : '') + '</span></div>';
    if (pr.note) {
      kh += '<div style="color:#ffb020;font-size:.82rem;padding-top:6px">'
        + esc(pr.note) + '</div>';
    }
    if (Array.isArray(ks.excludes) && ks.excludes.length) {
      kh += '<div style="color:#94a3b8;font-size:.78rem;padding-top:6px">omits: '
        + esc(ks.excludes.join(' / ')) + '</div>';
    }
    setHtml('obs-crypto-keystore-body', kh);

    // Algorithms: four rows, each with its evidence.
    const al = d.algorithms || {};
    const rows = [
      ['at rest', al.at_rest, 'payloads'],
      ['key agreement', al.key_agreement, 'session establishment'],
      ['KDF', al.kdf, 'per-task key derivation'],
      ['signatures', al.signatures, 'identities + receipts'],
    ];
    setHtml('obs-crypto-algo-body', rows.map(function (r) {
      if (!r[1]) return '';
      return '<div style="display:flex;justify-content:space-between;gap:10px;'
        + 'padding:6px 0;border-bottom:1px solid rgba(255,255,255,.06)"'
        + ' title="' + esc(al.evidence || '') + '">'
        + '<span style="color:#94a3b8">' + esc(r[0]) + ' / ' + esc(r[2]) + '</span>'
        + '<span style="color:#00ff88">' + esc(r[1]) + '</span></div>';
    }).join('') || mEmpty('no algorithms reported'));

    // Rotation + expiry: the window, the model, the artifact TTL.
    const ro = d.rotation || {};
    const ex = d.expiry || {};
    let rh = '<div style="display:flex;justify-content:space-between;gap:12px;'
      + 'padding:6px 0;border-bottom:1px solid rgba(255,255,255,.06)">'
      + '<span>signing key</span><span style="color:'
      + (ro.key_present === true ? '#00ff88' : '#94a3b8') + '">'
      + (ro.key_present === true ? esc(ro.principal || 'present') : 'not present yet')
      + '</span></div>';
    rh += '<div style="display:flex;justify-content:space-between;gap:12px;'
      + 'padding:6px 0;border-bottom:1px solid rgba(255,255,255,.06)">'
      + '<span>rotation freshness</span><span>' + num(ro.freshness_s) + 's window</span></div>';
    rh += '<div style="display:flex;justify-content:space-between;gap:12px;'
      + 'padding:6px 0;border-bottom:1px solid rgba(255,255,255,.06)"'
      + ' title="' + esc(ro.stale_is || '') + '"><span>model</span>'
      + '<span style="color:#94a3b8;font-size:.82rem">' + esc(ro.model || '') + '</span></div>';
    rh += '<div style="display:flex;justify-content:space-between;gap:12px;'
      + 'padding:6px 0;border-bottom:1px solid rgba(255,255,255,.06)">'
      + '<span>manifest TTL</span><span>' + num(ex.manifest_ttl_ms) + ' ms</span></div>';
    if (ro.note) {
      rh += '<div style="color:#94a3b8;font-size:.8rem;padding-top:6px">'
        + esc(ro.note) + '</div>';
    }
    setHtml('obs-crypto-rotation-body', rh);
  }

  function renderPrivacy(d, entry) {
    if (!d || d.ok !== true) {
      panelError('obs-privacy-gates', '/api/observatory/privacy');
      return;
    }
    clearError('obs-privacy-gates');
    markSources('obs-privacy-gates', d.sources);

    const v = PRIVACY_VERDICT[d.verdict] || PRIVACY_VERDICT.unknown;
    setText('obs-privacy-verdict-badge', v[0] + ' ' + v[1]
      + (d.profile ? ' · ' + d.profile : ''));

    const gates = Array.isArray(d.gates) ? d.gates : [];
    setHtml('obs-privacy-gates', gates.map(function (g) {
      const ok = g.secure === true;
      return '<div style="display:flex;justify-content:space-between;gap:12px;'
        + 'padding:6px 0;border-bottom:1px solid rgba(255,255,255,.06)">'
        + '<span>' + (ok ? '🔒' : '⚠️') + ' ' + esc(g.label) + '</span>'
        + '<span style="color:' + (ok ? '#00ff88' : '#ffb020') + '">'
        + esc(g.detail || (g.allowed ? 'ALLOWED' : 'blocked')) + '</span></div>';
    }).join('') || mEmpty('no privacy posture to report'));

    const eg = d.egress && Array.isArray(d.egress.destinations) ? d.egress.destinations : [];
    setHtml('obs-privacy-dest-body', eg.map(function (x) {
      const yes = x.allowed === true;
      return '<div style="display:flex;justify-content:space-between;gap:10px;'
        + 'padding:5px 0;border-bottom:1px solid rgba(255,255,255,.06)"'
        + ' title="' + esc(x.reason || '') + '">'
        + '<span>' + esc(x.class) + '</span>'
        + '<span style="color:' + (yes ? '#00ff88' : '#ff4d5e') + '">'
        + (yes ? 'ALLOWED' : 'refused') + '</span></div>';
    }).join('') || mEmpty('no destination matrix'));

    const bk = d.blocked || {};
    const rows = Array.isArray(bk.recent) ? bk.recent : [];
    let bh = '<div style="color:#94a3b8;font-size:.82rem;margin-bottom:6px">'
      + 'total blocked: ' + num(bk.total) + '</div>';
    bh += rows.map(function (b) {
      return '<div style="display:flex;justify-content:space-between;gap:10px;'
        + 'padding:4px 0;border-bottom:1px solid rgba(255,255,255,.06)"'
        + ' title="' + esc(b.purpose || '') + ' · ' + esc(b.category || '') + '">'
        + '<span style="color:#ff4d5e">' + esc(b.host) + '</span>'
        + '<span style="color:#94a3b8;font-size:.78rem">' + esc(b.at || '') + '</span></div>';
    }).join('');
    if (!rows.length) bh += mEmpty('nothing has tried to leave — a measured zero, not missing data');
    setHtml('obs-privacy-blocked-body', bh);
  }

  // wiring — tabs, hour switcher, polling
  // ══════════════════════════════════════════════════════════════════════
  let hours = 24;
  const TAB_DOOR = {
    see: 'see', understand: 'understand', predict: 'predict',
    improve: 'improve', measure: 'measure', system: 'system',
    network: 'network', code: 'code',
    workflow: 'workflow', governance: 'governance',
    intelligence: 'intelligence', control: 'control', privacy: 'privacy',
    crypto: 'crypto',
  };

  function showTab(name) {
    if (!TAB_DOOR[name]) return;
    document.querySelectorAll('[data-obs-tabs] button').forEach((b) => {
      b.classList.toggle('on', b.dataset.tab === name);
    });
    document.querySelectorAll('.obs-tabpanel').forEach((p) => {
      p.classList.toggle('on', p.dataset.panel === name);
    });
    // A chart built while its panel was display:none sizes to zero. Re-pull
    // the door so the canvas is recreated while visible.
    // K4: a tab may carry MORE than one door (INTELLIGENCE owns
    // intelligence + models) — pull every entry bound to this tab, not just
    // the first name match.
    const entries = REG.filter((e) => e.name === TAB_DOOR[name] || e.tab === name);
    for (const entry of entries) pull(entry);
    if (global.HIVVLive && typeof global.HIVVLive.start === 'function') {
      try { global.HIVVLive.start(); } catch (_e) { /* defaults stay */ }
    }
  }

  function wireControls() {
    const tabs = document.querySelector('[data-obs-tabs]');
    if (tabs) {
      tabs.addEventListener('click', (ev) => {
        const btn = ev.target.closest('button[data-tab]');
        if (btn) showTab(btn.dataset.tab);
      });
    }
    const group = document.querySelector('[data-obs-hours]');
    if (group) {
      group.addEventListener('click', (ev) => {
        const btn = ev.target.closest('button[data-hours]');
        if (!btn) return;
        hours = Number(btn.getAttribute('data-hours')) || 24;
        group.querySelectorAll('button').forEach((b) => b.classList.toggle('on', b === btn));
        const entry = REG.find((e) => e.name === 'see');
        if (entry) { entry.url = '/api/observatory/see?hours=' + hours; pull(entry); }
      });
    }
  }

  function start() {
    // One door per capability. Intervals follow the manifest's advice:
    // things that twitch poll fast, predictions do not (law 7).
    add('/api/observatory/see?hours=' + hours, 60000, renderSee,
      { target: 'obs-traffic', name: 'see' });
    add('/api/observatory/understand', 120000, renderUnderstand,
      { target: 'obs-guard', name: 'understand' });
    add('/api/observatory/predict?horizon=24', 300000, renderPredict,
      { target: 'obs-pulse', name: 'predict' });
    add('/api/observatory/improve', 120000, renderImprove,
      { target: 'obs-proposals', name: 'improve' });
    // MEASURE carries the numbers every other tab qualitatively shows —
    // one minute is fast enough for a distribution and cheap for the door
    // (two aggregated queries plus in-memory histograms; law 7).
    add('/api/observatory/measure', 60000, renderMeasure,
      { target: 'obs-measure-latency', name: 'measure' });
    // SYSTEM (CENTER A) polls fast — health is the thing that changes under
    // you, and a stale green is worse than no green.
    add('/api/observatory/system', 30000, renderSystem,
      { target: 'obs-sysmap', name: 'system' });
    // PRIVACY sits beside SYSTEM: 'is it healthy?' and 'may anything leave?'
    // are the two questions you ask before putting anything on a machine.
    // 60s — the posture changes when an operator changes config, not when
    // traffic does, so it does not need the 30s SYSTEM cadence.
    add('/api/observatory/privacy', 60000, renderPrivacy,
      { target: 'obs-privacy-gates', name: 'privacy' });
    // C9 — key protection changes when an operator rotates or a keyring
    // refuses a write, not when traffic does: 300s, the slowest cadence
    // here (law 7: a posture panel does not twitch).
    add('/api/observatory/crypto', 300000, renderCrypto,
      { target: 'obs-crypto-keystore-body', name: 'crypto' });
    add('/api/observatory/control', 120000, renderControl,
      { target: 'obs-actions', name: 'control' });
    // The roadmap centres. Health and work twitch fastest; intelligence
    // moves in hours (law 7: predictions do not twitch).
    add('/api/observatory/network', 30000, renderNetwork,
      { target: 'obs-network', name: 'network' });
    add('/api/observatory/code', 60000, renderCode,
      { target: 'obs-code', name: 'code' });
    add('/api/observatory/workflow', 30000, renderWorkflow,
      { target: 'obs-workflow-queue', name: 'workflow' });
    add('/api/observatory/governance', 60000, renderGovernance,
      { target: 'obs-gov-policy', name: 'governance' });
    add('/api/observatory/intelligence', 120000, renderIntelligence,
      { target: 'obs-intel-memory', name: 'intelligence' });
    // K2.6: the registry polls at the manifest's 300s advice (predictions do
    // not twitch), and rides the INTELLIGENCE tab via its `tab` field.
    add('/api/observatory/models', 300000, renderRegistry,
      { target: 'obs-registry-rows', name: 'models', tab: 'intelligence' });

    wireControls();
    wireSystemMap();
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
    showTab,
    _reg: REG,
    _helpers: { num, compact, dur, pct, esc },
  };
})(window);
