/**
 * HIVVnodeDetail — "tell me about THAT bee" — one drawer, every page.
 * ---------------------------------------------------------------------------
 * WHY: `/nodes.html` shows a card with six numbers and three buttons; the hub
 * already knows forty facts about that machine. `/live/` shows a roster row.
 * `/track/` shows fifteen metrics. Every one of them ends at the same wall —
 * there was nowhere to click.
 *
 * THE LAWS
 *   * It fetches ONLY public doors, and it fetches them all in parallel with
 *     Promise.allSettled. One dead door costs ONE section, never the drawer,
 *     and never a console error that can only ever fail in a browser (the
 *     console law: do not fire a request that cannot succeed).
 *     Public by construction: /api/control/nodes/:id strips credentials,
 *     /api/identity/trust/:id and /api/hive/honey/:id are published reads,
 *     /api/capabilities/node/:id and /api/telemetry/tasks are open doors.
 *   * Every value goes through HIVVdrawer, which writes with textContent.
 *   * No data renders as an em dash — a missing fact is never printed as 0.
 *   * The CLI command travels WITH the details, so "show me this in the
 *     terminal" is one click from the thing you are already looking at.
 *
 * Usage:
 *   HIVVnodeDetail.open('masjid');                 // from a card / a row
 *   HIVVnodeDetail.open('masjid', { title: 'Masjid' });
 *   HIVVnodeDetail.sections('masjid').then(...)    // for tests
 */
(function (global) {
  'use strict';

  // HIVVtime is a sibling file; if a page forgot it, degrade to em dashes
  // rather than throwing inside a detail view (the site's law: degrade, never break).
  var FALLBACK = {
    clock: function () { return '\u2014'; },
    stamp: function () { return '\u2014'; },
    stampAgo: function () { return '\u2014'; },
    full: function () { return '\u2014'; },
    utc: function () { return '\u2014'; },
    ago: function () { return '\u2014'; },
    duration: function () { return '\u2014'; },
    day: function () { return '\u2014'; },
  };
  function T() { return global.HIVVtime || FALLBACK; }

  function j(url) {
    if (typeof fetch !== 'function') return Promise.resolve(null);
    return fetch(url, { cache: 'no-store' }).then(function (r) {
      if (!r || !r.ok) return null;
      var ct = (r.headers && r.headers.get) ? r.headers.get('content-type') : '';
      if (ct && ct.indexOf('json') === -1) return null;   // an HTML 404 page
      return r.json();
    }).catch(function () { return null; });               // degrade, never throw
  }

  function n(v) {
    var x = Number(v);
    return isFinite(x) ? x : null;
  }

  function pct(v) {
    var x = n(v);
    return x == null ? null : Math.round(x) + '%';
  }

  function bytes(mb) {
    var x = n(mb);
    if (x == null) return null;
    if (x >= 1024) return (x / 1024).toFixed(1) + ' GB';
    return Math.round(x) + ' MB';
  }

  // ── the sections ────────────────────────────────────────────────────────

  function statusSection(node, raw) {
    var t = T();
    var hb = raw.last_heartbeat;
    var rows = [
      ['State', node.status || null, node.status === 'online' ? 'ok'
        : node.status ? 'warn' : 'dim'],
      ['Last heartbeat', hb ? t.full(hb) + ' \u00b7 ' + t.ago(hb) : null,
        hb && raw.heartbeat_age_s > 180 ? 'warn' : ''],
      ['Registered', raw.registered_at ? t.full(raw.registered_at) : null],
      // the label object above is only {id,name,status} — every real fact
      // lives on raw, the un-stripped roster record.
      ['Version', [raw.version, raw.version_date ? '(' + raw.version_date + ')' : '']
        .filter(Boolean).join(' ') || null, '', true],
      ['Volunteering', raw.volunteer],
      ['Work status', raw.work_status || null],
      ['Circuit breakers', (raw.circuit_breakers || []).length
        ? raw.circuit_breakers.join(', ') : 'none open'],
    ];
    if (raw.quarantined) rows.splice(1, 0, ['Quarantined', 'yes', 'bad']);
    return { h: 'Status', rows: rows };
  }

  function reachSection(node, raw) {
    var loc = raw.location || {};
    var where = [loc.city, loc.region, loc.country].filter(Boolean).join(', ');
    return {
      h: 'Reach',
      rows: [
        ['Hostname', raw.hostname || raw.name || node.id],
        ['LAN', raw.lan_ip || raw.ip || null, '', true],
        ['Tailscale', raw.tailscale_ip || null, raw.tailscale_ip ? '' : 'dim', true],
        ['Public', raw.public_ip || null, '', true],
        ['Location', where || null],
        ['ISP / org', [loc.isp, loc.org].filter(Boolean).join(' \u00b7 ') || null],
        ['Coordinates', loc.lat != null && loc.lon != null
          ? Number(loc.lat).toFixed(4) + ', ' + Number(loc.lon).toFixed(4) : null, '', true],
      ],
    };
  }

  function hardwareSection(node, raw) {
    var t = T();
    var sys = raw.system || {};
    var m = raw.metrics || {};
    var rows = [
      ['CPU', raw.cpu_model || null],
      ['Cores', sys.cpu_physical ? sys.cpu_physical + ' physical'
        + (sys.cpus ? ' / ' + sys.cpus + ' logical' : '') : (sys.cpus || null)],
      ['Clock', sys.cpu_freq_mhz ? Math.round(sys.cpu_freq_mhz / 100) / 10 + ' GHz' : null],
      ['OS', [sys.distro, sys.kernel].filter(Boolean).join(' \u00b7 ') || sys.platform || null],
      ['Arch', sys.arch || null],
      ['Python', sys.python || (raw.metrics && raw.metrics.python) || null],
      ['Memory', (m.mem_total_mb || raw.total_mem_mb)
        ? bytes(m.mem_used_mb != null ? m.mem_used_mb
              : (m.mem_total_mb - ((raw.metrics && raw.metrics.mem_avail_mb) || 0)))
        + ' used of ' + bytes(m.mem_total_mb || raw.total_mem_mb)
        + ' (' + pct(m.mem_percent != null ? m.mem_percent : raw.total_mem_percent) + ')'
        : null],
      ['CPU now', pct(raw.total_cpu_percent != null ? raw.total_cpu_percent : m.cpu_percent)],
      ['Uptime', t ? t.duration(raw.uptime_seconds) : null],
      ['Active jobs', raw.active_tasks != null ? raw.active_tasks
        + ' / ' + (raw.max_concurrent_jobs || 0) + ' slots' : null],
    ];
    var gpus = raw.gpus || [];
    for (var i = 0; i < gpus.length; i++) {
      var g = gpus[i];
      rows.push(['GPU ' + (g.index != null ? g.index : i),
        [g.name, bytes(g.mem_used_mb) + ' / ' + bytes(g.mem_total_mb),
          'util ' + pct(g.util_pct), g.temp_c != null ? g.temp_c + '\u00b0C' : null]
          .filter(Boolean).join(' \u00b7 ')]);
    }
    return { h: 'Hardware', rows: rows };
  }

  function modelsSection(node, raw) {
    var list = raw.local_models || node.local_models || [];
    if (!list.length) return { h: 'Models', rows: [['Local models', null]] };
    return {
      h: 'Models (' + list.length + ')',
      rows: list.map(function (m) {
        return [m.model || m.provider || 'model',
          [m.provider, (m.port != null && String(m.provider || '').indexOf(':' + m.port) === -1)
            ? ':\u2009' + m.port : null,
            m.ctx_slot ? Math.round(m.ctx_slot / 1024) + 'k ctx' : null,
            m.slots ? m.slots + (m.slots > 1 ? ' slots' : ' slot') : null,
            m.loaded === false ? 'not loaded' : null].filter(Boolean).join(' \u00b7 '),
          m.loaded === false ? 'warn' : ''];
      }),
    };
  }

  /** first non-null across the shapes the roster has used over time. */
  function pick() {
    for (var i = 0; i < arguments.length; i++) {
      if (arguments[i] !== undefined && arguments[i] !== null) return arguments[i];
    }
    return null;
  }

  function servedSection(node, raw) {
    var s = raw.stats || {};
    var cum = raw.cum || {};
    // `routed_*` is what the roster publishes for this bee (servedCounters).
    // `tasks_completed` on the RAW record is the job-dispatch counter the
    // chat path never writes — it reads 0 on a bee that served 3,553, which
    // is exactly the kind of number a detail view must not lead with.
    var done = pick(s.routed_requests, s.tasks_completed, raw.tasks_completed,
      cum.tasks_completed);
    var failed = pick(s.tasks_failed, raw.tasks_failed, cum.failed);
    var tokens = pick(s.routed_tokens, s.total_tokens_processed,
      raw.total_tokens_processed, cum.tokens_processed);
    var cost = pick(s.total_cost, raw.total_cost, cum.cost);
    var tps = pick(raw.tokens_per_sec, s.tokens_per_sec);
    return {
      h: 'Served by this bee',
      rows: [
        ['Requests', done],
        ['Failed', failed, (Number(failed) || 0) > 0 ? 'warn' : ''],
        ['Tokens', tokens != null ? Number(tokens).toLocaleString() : null],
        ['Tokens/sec', tps ? Number(tps).toFixed(1) : null],
        ['Cost', cost == null ? null
          : (Number(cost) === 0 ? '$0.00 (donated)' : '$' + Number(cost).toFixed(4))],
        ['Last served', raw.last_served_at ? T().full(raw.last_served_at) : null],
        // no "requests today" row: this door's requests_today is the job-
        // dispatch counter (1), not the 3,554 the roster publishes. A window
        // that cannot be told honestly is better left to `hivv stats`.
      ],
    };
  }

  function issuesSection(raw) {
    var issues = raw.llm_issues || [];
    if (!issues.length) return null;
    return {
      h: 'Detected problems (' + issues.length + ')',
      rows: issues.map(function (i) {
        var msg = typeof i === 'string' ? i
          : [i.problem || i.issue || i.message, i.fix].filter(Boolean).join(' \u2014 ');
        return ['Issue', msg, 'bad'];
      }),
    };
  }

  function trustSection(tr) {
    if (!tr) return null;
    var d = tr.dimensions || {};
    var rows = [['Overall', tr.overall != null ? tr.overall + ' / 100' : null,
      tr.overall == null ? 'dim' : tr.overall >= 80 ? 'ok' : tr.overall >= 50 ? 'warn' : 'bad']];
    Object.keys(d).forEach(function (k) {
      rows.push([k.charAt(0).toUpperCase() + k.slice(1),
        d[k] == null ? null : d[k] + ' / 100', d[k] == null ? 'dim' : '']);
    });
    if (tr.honey_rank) rows.push(['Honey rank', tr.honey_rank]);
    if (tr.evidence && tr.evidence.identity) {
      var e = tr.evidence.identity;
      rows.push(['Identity bound', e.bound ? (e.bound_via || 'yes') : 'no',
        e.bound ? 'ok' : 'bad']);
      if (e.signed_manifest_seq != null) rows.push(['Signed manifest', '#' + e.signed_manifest_seq]);
    }
    if (tr.evidence && tr.evidence.reliability && tr.evidence.reliability.heartbeat_age_s != null) {
      rows.push(['Heartbeat evidence',
        T().ago(Date.now() - tr.evidence.reliability.heartbeat_age_s * 1000)]);
    }
    return { h: 'Trust (measured)', rows: rows };
  }

  function honeySection(h) {
    if (!h) return null;
    return {
      h: 'Honey',
      rows: [
        ['Honey', Number(h.honey || 0).toLocaleString()],
        ['Rank', h.rank || null],
        ['Position', h.position != null ? '#' + h.position : null],
        ['Streak', h.streak_days != null ? h.streak_days + ' days'
          + (h.best_streak_days ? ' (best ' + h.best_streak_days + ')' : '') : null],
        ['Online', h.minutes_online != null
          ? Math.round(h.minutes_online / 60).toLocaleString() + ' h' : null],
        ['Jobs', h.jobs_completed != null ? h.jobs_completed : null],
        ['Tokens served', h.tokens_served != null
          ? Number(h.tokens_served).toLocaleString() : null],
        ['This week', h.week_honey != null ? Number(h.week_honey).toLocaleString() : null],
        // first_seen_at is an ISO string; Number() of it is NaN, which would
        // render the bee's own origin as an em dash.
        ['First seen', h.first_seen_at ? T().full(Date.parse(h.first_seen_at)) : null],
      ],
    };
  }

  function capsSection(c) {
    if (!c) return null;
    return {
      h: 'Capabilities',
      rows: [
        ['Can do', (c.capabilities || []).join(', ') || null],
        ['Tools', (c.tools || []).join(', ') || null],
        ['Serves', (c.local_models || []).join(', ') || null],
        ['Privacy tier', c.privacy_tier || null],
        ['Volunteer', c.volunteer],
      ],
    };
  }

  function perfSection(p, id) {
    if (!p || !p.samples) return null;
    var mine = p.samples.filter(function (s) { return s.node_id === id; });
    if (!mine.length) return null;
    return {
      h: 'Measured speed (' + mine.length + ' model' + (mine.length > 1 ? 's' : '') + ')',
      rows: mine.map(function (s) {
        var okRate = (s.ok_count && s.samples)
          ? Math.round(100 * s.ok_count / s.samples) + '% ok' : null;
        return [s.model,
          [(s.ewma_tps != null ? s.ewma_tps.toFixed(1) + ' tok/s' : null),
            // a 0 here means "never measured", not "instant" — printing it
            // would claim a speed the hive does not have.
            (s.ewma_ttfb_ms > 0 ? 'first token ' + Math.round(s.ewma_ttfb_ms) + 'ms' : null),
            (s.ewma_latency_ms > 0 ? 'reply ' + Math.round(s.ewma_latency_ms) + 'ms' : null),
            okRate,
            (s.samples != null ? s.samples.toLocaleString() + ' samples' : null),
            (s.updated_at ? 'as of ' + T().ago(Date.parse(s.updated_at)) : null)]
            .filter(Boolean).join(' \u00b7 '),
          s.err_count > 0 && s.samples && s.err_count / s.samples > 0.1 ? 'warn' : ''];
      }),
    };
  }

  function tasksSection(tk) {
    if (!tk) return null;
    var list = tk.tasks || [];
    if (!list.length) {
      return {
        h: 'Live tasks',
        rows: [['In flight', 'none right now', 'dim']],
      };
    }
    return {
      h: 'Live tasks (' + list.length + ')',
      rows: list.slice(0, 12).map(function (t) {
        var dur = t.duration_ms != null ? t.duration_ms + 'ms'
          : (t.started_at_ms ? 'running ' + T().duration((Date.now() - t.started_at_ms) / 1000) : null);
        return [t.kind || 'task',
          [t.state, dur, t.attempts ? 'attempt ' + t.attempts + '/' + t.max_attempts : null,
            t.lease_worker ? 'leased \u203a ' + t.lease_worker : null]
            .filter(Boolean).join(' \u00b7 '),
          t.state === 'failed' ? 'bad' : t.state === 'running' ? 'ok' : ''];
      }),
    };
  }

  // ── assemble ────────────────────────────────────────────────────────────

  function build(id, data) {
    var raw = data.raw || {};
    var node = {
      id: id,
      name: raw.name || id,
      status: raw.status,
      local_models: raw.local_models,
    };
    var out = [];
    var push = function (s) { if (s) out.push(s); };
    push(statusSection(node, raw));
    push(reachSection(node, raw));
    push(hardwareSection(node, raw));
    push(modelsSection(node, raw));
    push(servedSection(node, raw));
    push(issuesSection(raw));
    push(trustSection(data.trust));
    push(honeySection(data.honey));
    push(capsSection(data.caps));
    push(perfSection(data.perf, id));
    push(tasksSection(data.tasks));
    return out;
  }

  var HIVVnodeDetail = {
    /** Every door, in parallel. Never rejects; a dead door is a null. */
    fetch: function (id) {
      var enc = encodeURIComponent(id);
      return Promise.all([
        j('/api/control/nodes/' + enc),
        j('/api/identity/trust/' + enc),
        j('/api/hive/honey/' + enc),
        j('/api/capabilities/node/' + enc),
        j('/api/hive/perf'),
        j('/api/telemetry/tasks?worker=' + enc + '&limit=20'),
      ]).then(function (r) {
        return {
          raw: r[0], trust: r[1], honey: r[2], caps: r[3], perf: r[4], tasks: r[5],
        };
      });
    },

    /** The sections for one bee — the testable half. */
    sections: function (id) {
      return HIVVnodeDetail.fetch(id).then(function (d) {
        return { sections: build(id, d), data: d };
      });
    },

    /** Open the drawer with this bee in it. */
    open: function (id, opts) {
      opts = opts || {};
      if (!global.HIVVdrawer) return Promise.resolve(null);
      var t = T();
      var cmd = opts.command || ('hivv node ' + id);
      global.HIVVdrawer.loading({
        kicker: opts.kicker || 'BEE',
        title: opts.title || id,
        sub: 'fetching every public fact about this bee\u2026',
        command: cmd,
        commandWhy: 'the same bee, in your terminal',
      });
      return HIVVnodeDetail.sections(id).then(function (r) {
        var raw = r.data.raw;
        if (!raw) {
          global.HIVVdrawer.set({
            sub: 'this bee is not on the roster right now (the hub answered, or it never registered)',
            sections: [{ h: 'Status', rows: [['Known', 'no', 'warn']] }],
            command: cmd,
            note: 'a bee that has never heartbeated has nothing to show \u2014 that is the truth, not a failure',
          });
          return r;
        }
        var hb = raw.last_heartbeat;
        var sub = [raw.status || 'unknown',
          hb && t ? 'heartbeat ' + t.ago(hb) : 'never heartbeated',
          t && hb ? '\u00b7 ' + t.full(hb) : null].filter(Boolean).join(' \u00b7 ');
        global.HIVVdrawer.set({
          kicker: opts.kicker || 'BEE',
          title: opts.title || raw.name || id,
          sub: sub,
          command: cmd,
          commandWhy: 'the same bee, in your terminal',
          sections: r.sections,
          note: 'public facts only \u2014 no prompts, no credentials, no IPs beyond '
            + 'the addresses the roster already publishes.',
        });
        return r;
      });
    },
  };

  global.HIVVnodeDetail = HIVVnodeDetail;
})(typeof window !== 'undefined' ? window : this);
