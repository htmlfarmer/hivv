/**
 * HIVV MODELS — the model discovery hub (/models/).
 *
 * ONE page, FIVE jobs: model cards · an expandable inspection panel · a
 * 2–10 model side-by-side comparison · the HIVV Model Fitness Score (v1) ·
 * a capability radar built from the score's own components.
 *
 * THE LAWS THIS FILE KEEPS
 * ────────────────────────
 *  1  MEASURED OR MARKED. Every NOW-number comes from a door. A value the
 *     doors do not have renders as an em dash — never 0, never an estimate
 *     dressed as a measurement. Catalogue figures (≈150 t/s) are labelled
 *     "catalogue", measurements are labelled "measured", and the two never
 *     share a line without their labels.
 *  2  UNKNOWN ≠ MEASURED. The fitness score fills a missing component with
 *     NEUTRAL 0.5 (route-factors.js law 1) and prints coverage beside the
 *     score, so silence can never read as either failure or achievement.
 *  3  CONSOLE LAW. Every URL below answers an anonymous caller with 200.
 *     Nothing operator-gated is fetched, so no browser ever logs a 401/403
 *     that serves no purpose (AGENTS.md, PR #68).
 *  4  READ-ONLY. GETs only. The page performs nothing.
 *  5  NO INLINE HANDLERS. data-* attributes + ONE delegated listener on the
 *     grid — rebuilt innerHTML can never lose a handler, and no attribute
 *     value can be cut short by a quote (the database.html lesson).
 *  6  ESCAPE EVERYTHING. Model names, providers and descriptions are data
 *     from doors; they are printed through esc(), never trusted.
 *
 * Usage:  <script src="/js/models.js"></script>
 *         <script>ModelsHub.start();</script>
 * The IIFE exports window.ModelsHub on purpose — inline handlers and tests
 * both need to reach what a closure would hide (the hivv-dashboard lesson).
 */
(function (global) {
  'use strict';

  // ── the doors (law 3: each one answers an anonymous caller) ──────────────
  var DOORS = {
    catalog: '/api/models',
    registry: '/api/free/models',
    partner: '/api/partner/models',
    nodes: '/api/control/nodes',
    perf: '/api/hive/perf',
    costs: '/api/control/costs/summary',
    workload: '/api/provenance/by-model?view=public&days=7',
    pools: '/v1/free/observatory/models',
    dryrun: '/api/capabilities/route/dry-run',
    // THE QUALITY LEDGER — measured benchmark results per model. This is
    // what fills the rows that used to say "HIVV records no coding
    // benchmark": a real pass rate from hivv_eval_runs, not an opinion.
    evalBoard: '/api/eval/board'
  };

  var MODES = ['balanced', 'quality', 'fast', 'cost', 'private', 'trusted'];
  var MAX_COMPARE = 10;          // the comparison is capped — law, not a hint
  var NEUTRAL = 0.5;             // route-factors.js: no data is never 0

  // ── the HIVV Model Fitness Score v1 ──────────────────────────────────────
  // score = 100 · Σ(wᵢ · fᵢ) / Σ(wᵢ).  Weights sum to 1.00. A component with
  // no data contributes NEUTRAL · w — it is neither dropped (which would let
  // one lucky measurement decide the whole score) nor zeroed (which would
  // punish a model the hive has simply never run).
  var FITNESS = {
    version: 'v1',
    formula: 'score = 100 · Σ(wᵢ · fᵢ) / Σ(wᵢ)',
    weights: {
      speed: 0.25,
      latency: 0.15,
      reliability: 0.20,
      cost: 0.15,
      context: 0.10,
      capability: 0.15
    },
    rawFrom: {
      speed: '/api/hive/perf — measured EWMA tokens/s',
      latency: '/api/hive/perf — measured TTFT (completion latency as fallback)',
      reliability: '/api/hive/perf — ok / (ok + err) over every recorded sample',
      cost: 'donated · /api/free/models access · /api/control/costs/summary unit price',
      context: '/api/free/models · /api/models · the bee\'s own ctx_slot',
      capability: '/api/free/models capabilities · /api/models function_calling + vision'
    },
    normalisers: {
      speed: 'f = tps / (tps + 30)      · unknown → 0.5',
      latency: 'f = 1000 / (1000 + ms)   · unknown → 0.5',
      reliability: 'f = 0.25 + 0.75 · rate² · unknown → 0.5',
      cost: 'free/donated → 1 · priced → 1/(1 + 200·usd) · unknown → 0.5',
      context: 'f = clamp(log₁₀(ctx) / 6, 0, 1) · unknown → 0.5',
      capability: 'f = mean(tools, vision, reasoning) · unknown leg → 0.5'
    }
  };

  var COLORS = ['#5ad1ff', '#ffd166', '#7bffb2', '#ff7b9c', '#c792ea',
    '#82aaff', '#f78c6c', '#89ddff', '#c3e88d', '#ffcb6b'];

  var state = {
    models: [],
    byKey: {},
    compare: [],
    open: null,
    details: {},
    filter: 'all',
    q: '',
    sort: 'fitness',
    modes: {},
    doorStatus: {},
    loaded: false
  };

  // ── helpers ──────────────────────────────────────────────────────────────
  function $(id) { return document.getElementById(id); }

  /** escape anything a door handed us before it reaches markup or an attribute */
  function esc(s) {
    if (s === null || s === undefined) return '';
    return String(s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  /** null / undefined / NaN → — (a measured 0 still prints 0) */
  function num(v, digits) {
    if (v === null || v === undefined || v === '') return '—';
    var n = Number(v);
    if (!isFinite(n)) return '—';
    return n.toLocaleString('en-US', { maximumFractionDigits: digits === undefined ? 0 : digits });
  }

  function ms(v) {
    if (v === null || v === undefined || !isFinite(Number(v))) return '—';
    var n = Number(v);
    if (n < 1000) return Math.round(n) + ' ms';
    if (n < 60000) return (n / 1000).toFixed(1) + ' s';
    return Math.floor(n / 60000) + 'm ' + Math.round((n % 60000) / 1000) + 's';
  }

  function ago(ts) {
    if (!ts) return '—';
    var t = new Date(ts).getTime();
    if (!isFinite(t)) return '—';
    var s = Math.max(0, (Date.now() - t) / 1000);
    if (s < 60) return Math.round(s) + 's ago';
    if (s < 3600) return Math.round(s / 60) + 'm ago';
    if (s < 86400) return Math.round(s / 3600) + 'h ago';
    return Math.round(s / 86400) + 'd ago';
  }

  function pct(v, digits) {
    if (v === null || v === undefined || !isFinite(Number(v))) return '—';
    var n = Number(v) * 100;
    return n.toFixed(digits === undefined ? (n < 10 ? 1 : 0) : digits) + '%';
  }

  /** input → output, derived from the doors that declare it (never typed) */
  function modalityLabel(m) {
    var caps = (m.registry && m.registry.capabilities) || [];
    var out = caps.indexOf('embeddings') !== -1 ? 'vectors' : 'text';
    var inp = m.modality || (/speech|transcri/i.test(m.desc || '') ? 'audio' : 'text');
    return inp + ' → ' + out + (m.vision === true ? ' + image in' : '');
  }

  function tag(text, cls) {
    return '<span class="md-tag ' + (cls || 'mut') + '">' + esc(text) + '</span>';
  }

  function kv(k, v, title) {
    return '<div class="md-kv"' + (title ? ' title="' + esc(title) + '"' : '') + '>'
      + '<span class="k">' + esc(k) + '</span><span class="v">' + v + '</span></div>';
  }

  /** safe fetch: never throws, carries status so the page degrades honestly */
  async function get(url) {
    try {
      var r = await fetch(url, { cache: 'no-store' });
      var text = await r.text();
      var data = null;
      try { data = JSON.parse(text); } catch (_e) { data = null; }
      if (!r.ok) return { error: true, status: r.status, data: data, url: url };
      return { data: data, status: r.status, url: url };
    } catch (_e) {
      return { error: true, status: 0, data: null, url: url };
    }
  }

  // ── model identity ───────────────────────────────────────────────────────
  // Four doors name the same model four ways ("/home/x/gemma.gguf",
  // "gemma-4-E2B-it-Q4_K_M.gguf", "unsloth/gemma-4-E2B-it-GGUF"). Key on the
  // lower-cased basename without the container suffix — and ONLY that: an
  // over-clever normaliser would quietly merge two different quants.
  function keyOf(s) {
    var v = String(s === null || s === undefined ? '' : s).toLowerCase().replace(/\\/g, '/');
    var base = v.split('/').pop();
    if (base.slice(-5) === '.gguf') base = base.slice(0, -5);
    return base.trim();
  }

  function addSource(m, s) {
    if (m.sources.indexOf(s) === -1) m.sources.push(s);
  }

  function blank(key, name) {
    return {
      key: key, name: name || key, provider: null, sources: [],
      catalog: null, registry: null, partnerSource: null,
      bees: [], perfRows: [], perf: null, workload: null, pool: null,
      modes: [], ctx: null, ctxSource: null,
      fc: null, vision: null, reasoning: null, coding: null,
      evalGroups: [],   // measured benchmark rows (hivv_eval_runs) — see build()
      license: null, licenseSource: null, open: null, access: null, quality: null,
      size: null, desc: null, speedApprox: null, modality: null,
      cloudOk: false, cost: null, score: null, components: null, measured: 0
    };
  }

  // ── assembly ─────────────────────────────────────────────────────────────
  function build(d) {
    var map = {};
    function rec(id, name) {
      var k = keyOf(id);
      if (!k) return null;
      if (!map[k]) map[k] = blank(k, name || id);
      return map[k];
    }

    // 1 · the gateway catalogue (name, provider, ctx, tool-calling, ≈speed)
    (d.catalog || []).forEach(function (c) {
      var m = rec(c.id, c.name);
      if (!m) return;
      addSource(m, 'catalogue');
      if (!m.provider && c.provider) m.provider = c.provider;
      m.catalog = c;
    });

    // 2 · the free-pool registry (licence, capabilities, quality, access)
    (d.registry || []).forEach(function (r) {
      var m = rec(r.id, r.display_name);
      if (!m) return;
      addSource(m, 'registry');
      if (!m.provider && r.provider_id) m.provider = r.provider_id;
      m.registry = r;
    });

    // 3 · what this gateway can serve right now.
    // The CLOUD half of /api/partner/models lists PROVIDERS, not models
    // ("openai", "vllm", "Self-Hosted" are engines) — turning those into
    // cards would invent models the hive never heard of. They are kept as
    // LICENCE HINTS for the models that name them as provider. The LOCAL
    // half mixes both: a probed endpoint reads "llamacpp @ 8090", an engine
    // reads "LM Studio". Only the probed ones are models.
    d.providerHints = {};
    (d.partner || []).forEach(function (p) {
      if (p.source === 'cloud') {
        if (p.id && (p.license_hint || (p.open !== null && p.open !== undefined))) {
          d.providerHints[p.id] = {
            license: p.license_hint || null,
            open: (p.open === null || p.open === undefined ? null : p.open)
          };
        }
        return;
      }
      var dn = String(p.display_name || '');
      var at = dn.lastIndexOf(' @ ');
      var tail = at === -1 ? '' : dn.slice(at + 3);
      var probed = at > 0 && tail.length > 0 && /^[0-9]+$/.test(tail);
      if (!probed) return;
      var m = rec(p.id, p.id);
      if (!m) return;
      addSource(m, 'serving-now');
      m.partnerSource = 'local';
      if (!m.provider && p.owned_by) m.provider = p.owned_by;
      if (p.license_hint && !m.license) {
        m.license = p.license_hint;
        m.licenseSource = '/api/partner/models license_hint';
      }
      if (p.open !== null && p.open !== undefined && m.open === null) m.open = p.open;
    });

    // 4 · the bees — the only source that says WHERE a model actually runs
    (d.nodes || []).forEach(function (n) {
      (n.local_models || []).forEach(function (lm) {
        var m = rec(lm.model, lm.model);
        if (!m) return;
        addSource(m, 'bee');
        m.bees.push({
          node: n.name || n.node_id, status: n.status || 'unknown',
          provider: lm.provider || null, port: lm.port || null,
          ctx: (lm.ctx_slot === undefined ? null : lm.ctx_slot),
          loaded: lm.loaded === true, slots: (lm.slots === undefined ? null : lm.slots)
        });
      });
    });

    // 5 · measured performance — keyed by model, direct rows preferred
    var perfByKey = {};
    (d.perf || []).forEach(function (p) {
      var k = keyOf(p.model);
      if (!k) return;
      if (!perfByKey[k]) perfByKey[k] = [];
      perfByKey[k].push(p);
    });

    // 6 · the 7-day workload ledger (aggregated by the by-model door)
    (d.workload || []).forEach(function (w) {
      var m = rec(w.model, w.model);
      if (!m) return;
      addSource(m, 'workload');
      m.workload = w;
    });

    // 7 · free-pool probe health
    (d.pools || []).forEach(function (p) {
      var m = rec(p.model_id, p.model_id);
      if (!m) return;
      addSource(m, 'pool-probe');
      m.pool = p;
    });

    // 8 · THE QUALITY LEDGER — measured benchmark results per model.
    // m.coding above is a CLAIM from the free-pool registry ("advertises
    // coding"); this is a MEASUREMENT ("was scored getting coding
    // questions right"). Two different truths — both kept, never merged,
    // because a model that claims well and measures badly is exactly the
    // gap this column exists to show.
    (d.evalBoard || []).forEach(function (g) {
      if (!g || !g.subject) return;
      var m = rec(g.subject, g.subject);
      if (!m) return;
      addSource(m, 'benchmark');
      m.evalGroups.push(g);
    });

    Object.keys(map).forEach(function (k) {
      var m = map[k];
      m.perfRows = perfByKey[k] || [];
      finalize(m, d);
    });

    return Object.keys(map).map(function (k) { return map[k]; });
  }

  function mergeBool(a, b) {
    if (a === true || b === true) return true;
    if (a === false || b === false) return false;
    return null;
  }

  function finalize(m, d) {
    var cat = m.catalog, reg = m.registry;

    // provider: registry wins (it is the pool that would actually answer)
    if (!m.provider && reg && reg.provider_id) m.provider = reg.provider_id;
    if (!m.provider && cat && cat.provider) m.provider = cat.provider;

    // capabilities — a registry claim beats a catalogue description, but a
    // true anywhere wins over false nowhere (two doors, one model).
    m.fc = mergeBool(reg ? !!reg.tool_calling : null, cat ? !!cat.function_calling : null);
    m.vision = mergeBool(reg ? !!reg.vision : null, cat ? !!cat.vision : null);
    var caps = (reg && reg.capabilities) || [];
    var desc = (cat && cat.desc) || '';
    m.reasoning = caps.indexOf('reasoning') !== -1 || /reasoning/i.test(desc) ? true
      : (caps.length || desc ? false : null);
    m.coding = caps.indexOf('coding') !== -1 || /coding/i.test(desc) ? true
      : (caps.length || desc ? false : null);
    m.modality = (reg && reg.modality) || null;
    m.quality = (reg && typeof reg.quality === 'number') ? reg.quality : null;
    m.access = (reg && reg.access_type) || null;
    if (!m.license && reg && reg.license) {
      m.license = reg.license;
      m.licenseSource = '/api/free/models license';
    }
    // provider-level hint from the partner door — a HINT, never a verdict
    var hint = m.provider && d.providerHints ? d.providerHints[m.provider] : null;
    if (!m.license && hint && hint.license) {
      m.license = hint.license;
      m.licenseSource = '/api/partner/models licence hint for provider ' + m.provider;
    }
    if (m.open === null && hint && hint.open !== null && hint.open !== undefined) m.open = hint.open;
    if (m.open === null && m.license) m.open = OPEN_LICENSES[m.license.toLowerCase()] === true;
    m.size = (cat && cat.model_size) || null;
    m.desc = desc;
    m.speedApprox = (cat && cat.speed) || null;

    // context window: what a bee actually serves beats what a list claims
    var beeCtx = null;
    m.bees.forEach(function (b) {
      if (b.ctx && (!beeCtx || b.ctx > beeCtx)) beeCtx = b.ctx;
    });
    if (beeCtx) { m.ctx = beeCtx; m.ctxSource = 'bee ctx_slot'; }
    else if (reg && reg.context_length) { m.ctx = reg.context_length; m.ctxSource = 'registry'; }
    else if (cat && cat.context_window) { m.ctx = cat.context_window; m.ctxSource = 'catalogue'; }

    m.perf = aggPerf(m.perfRows);
    m.cost = costOf(m, d.unitPrices);
    m.cloudOk = isCloudOk(m, d);
    m.modes = modesOf(m, d);
    m.score = fitness(m);
    m.measured = m.score.components.filter(function (c) { return c.known; }).length;
  }

  // Licences the repo already calls OPEN (api/lib/licenses.js stance: copyleft
  // or permissive — modifiable and studied). Anything else with a licence
  // string is source-available or under a custom terms set, never "open".
  var OPEN_LICENSES = {
    'open-weight': true, 'apache-2.0': true, 'mit': true, 'bsd': true,
    'bsd-3-clause': true, 'apache 2.0': true
  };

  // ── measured performance, aggregated across bees ─────────────────────────
  function aggPerf(rows) {
    if (!rows || !rows.length) return null;
    var direct = rows.filter(function (r) { return (r.via || 'direct') === 'direct'; });
    var timing = direct.length ? direct : rows;   // relay tps includes queue wait
    var wSum = 0, tps = 0, lat = 0, ttft = 0, ttftW = 0;
    var ok = 0, err = 0, n = 0, best = null, latest = null;
    rows.forEach(function (r) {
      var s = Number(r.samples) || 0;
      ok += Number(r.ok_count !== undefined ? r.ok_count : r.ok) || 0;
      err += Number(r.err_count !== undefined ? r.err_count : r.err) || 0;
      n += s;
      if (r.updated_at && (!latest || r.updated_at > latest)) latest = r.updated_at;
    });
    timing.forEach(function (r) {
      var s = Number(r.samples) || 0;
      var t = Number(r.ewma_tps !== undefined ? r.ewma_tps : r.tps) || 0;
      var l = Number(r.ewma_latency_ms !== undefined ? r.ewma_latency_ms : r.latency_ms) || 0;
      var f = Number(r.ewma_ttfb_ms !== undefined ? r.ewma_ttfb_ms : r.ttfb_ms) || 0;
      if (t > 0) { tps += t * s; wSum += s; }
      if (l > 0) lat += l * s;
      if (f > 0) { ttft += f * s; ttftW += s; }
      if (t > 0 && (!best || t > best.tps)) {
        best = { node: r.node_id || r.node, via: r.via || 'direct', tps: t };
      }
    });
    return {
      rows: rows,
      tps: wSum > 0 ? tps / wSum : null,
      latency: wSum > 0 && lat > 0 ? lat / wSum : null,
      ttft: ttftW > 0 && ttft > 0 ? ttft / ttftW : null,
      ok: ok, err: err, samples: n,
      bees: timing.length, best: best, updated_at: latest,
      relayOnly: !direct.length
    };
  }

  // ── cost ─────────────────────────────────────────────────────────────────
  function costOf(m, unitPrices) {
    // donated compute first: a bee's own silicon is free, full stop.
    if (m.bees.length || m.partnerSource === 'local') {
      return { kind: 'donated', f: 1, label: 'community-hosted (donated)', usd: 0,
        source: '/api/control/nodes + /api/partner/models (served by the hive)' };
    }
    if (m.access === 'free') {
      return { kind: 'free', f: 1, label: 'free tier', usd: 0,
        source: '/api/free/models access_type=free' };
    }
    var prov = m.provider;
    // The door serves unit_prices as the FLAT default map today; accept the
    // nested {providers: …} shape too — never assume one shape forever.
    var priceMap = unitPrices
      ? (unitPrices.providers && typeof unitPrices.providers === 'object'
        ? unitPrices.providers : unitPrices)
      : null;
    var p = priceMap && prov ? priceMap[prov] : null;
    if (p && (p.input !== undefined || p.output !== undefined)) {
      var usd = ((Number(p.input) || 0) * 256 + (Number(p.output) || 0) * 512) / 1e6;
      return { kind: 'priced', f: 1 / (1 + 200 * usd), usd: usd,
        label: '$' + num(p.input, 2) + ' in / $' + num(p.output, 2) + ' out per Mtok',
        source: '/api/control/costs/summary unit_prices.' + prov };
    }
    if (m.catalog && m.catalog.size === 'free tier') {
      return { kind: 'free', f: 1, label: 'free tier', usd: 0, source: '/api/models model_size' };
    }
    if (m.access === 'trial') {
      return { kind: 'trial', f: NEUTRAL, label: 'trial', usd: null,
        source: '/api/free/models access_type=trial' };
    }
    return { kind: 'unknown', f: NEUTRAL, label: null, usd: null, source: null };
  }

  // ── routing modes (measured: the router's own dry-run, once per mode) ────
  function isCloudOk(m, d) {
    var list = d.cloudByMode && d.cloudByMode.balanced;
    return !!(m.provider && list && list.indexOf(m.provider) !== -1);
  }

  function modesOf(m, d) {
    var out = [];
    MODES.forEach(function (mode) {
      var run = d.dryruns && d.dryruns[mode];
      if (!run) return;
      var direct = run.direct || [];
      var hit = null;
      for (var i = 0; i < direct.length; i++) {
        if (keyOf(direct[i].model) === m.key) { hit = { rank: i + 1, score: direct[i].score }; break; }
      }
      if (hit) { out.push({ mode: mode, kind: 'ranked', rank: hit.rank, score: hit.score }); return; }
      var cloud = (d.cloudByMode && d.cloudByMode[mode]) || [];
      if (m.provider && cloud.indexOf(m.provider) !== -1) {
        out.push({ mode: mode, kind: 'cloud', rank: null, score: null });
      }
    });
    return out;
  }

  // ── the fitness score ────────────────────────────────────────────────────
  function fitness(m) {
    var comps = [];
    function push(name, known, raw, f, rawLabel) {
      comps.push({
        name: name, known: !!known, raw: known ? raw : null,
        f: known ? f : NEUTRAL, rawLabel: rawLabel || null,
        weight: FITNESS.weights[name],
        contribution: (known ? f : NEUTRAL) * FITNESS.weights[name]
      });
    }

    // speed — measured tokens/s. tps 0 means "never a successful sample",
    // which is no measurement at all, not a measurement of zero.
    var tps = m.perf ? m.perf.tps : null;
    push('speed', tps !== null && tps > 0, tps,
      tps !== null && tps > 0 ? tps / (tps + 30) : NEUTRAL, 'tokens/s (measured EWMA)');

    // latency — TTFT first; the whole-completion latency always overstates
    // the wait, so it is a labelled fallback, never a silent substitute.
    var lat = m.perf ? m.perf.ttft : null;
    var latLabel = 'TTFT (measured)';
    if (!(lat > 0) && m.perf && m.perf.latency > 0) { lat = m.perf.latency; latLabel = 'completion latency (measured, overstates the wait)'; }
    push('latency', lat > 0, lat, lat > 0 ? 1000 / (1000 + lat) : NEUTRAL, latLabel);

    // reliability — the shape route-factors.js carries over unchanged
    var ok = m.perf ? m.perf.ok : 0, err = m.perf ? m.perf.err : 0;
    var rate = (ok + err) > 0 ? ok / (ok + err) : null;
    push('reliability', rate !== null, rate,
      rate !== null ? 0.25 + 0.75 * rate * rate : NEUTRAL, 'ok / (ok + err)');

    // cost
    push('cost', m.cost && m.cost.kind !== 'unknown', m.cost ? m.cost.label : null,
      m.cost ? m.cost.f : NEUTRAL, m.cost ? m.cost.source : null);

    // context — log scale: 4k → 0.65, 128k → 0.85, 1M → 1.0
    var ctx = m.ctx;
    var ctxOk = ctx !== null && ctx !== undefined && Number(ctx) > 0;
    push('context', ctxOk, ctx,
      ctxOk ? Math.max(0, Math.min(1, Math.log(Number(ctx)) / Math.LN10 / 6)) : NEUTRAL,
      m.ctxSource ? 'context window (' + m.ctxSource + ')' : 'context window');

    // capability — three legs, each measured or unknown on its own
    var legs = [m.fc, m.vision, m.reasoning];
    var known = legs.filter(function (v) { return v !== null && v !== undefined; });
    var cap = known.length
      ? legs.reduce(function (s, v) { return s + (v === null || v === undefined ? NEUTRAL : (v ? 1 : 0)); }, 0) / 3
      : NEUTRAL;
    push('capability', known.length > 0,
      'tools ' + tri(m.fc) + ' · vision ' + tri(m.vision) + ' · reasoning ' + tri(m.reasoning),
      cap, 'tool-calling / vision / reasoning');

    var wSum = 0, total = 0;
    comps.forEach(function (c) { wSum += c.weight; total += c.contribution; });
    return { score: wSum > 0 ? (100 * total) / wSum : null, components: comps, weightTotal: wSum };
  }

  function tri(v) { return v === true ? 'yes' : v === false ? 'no' : 'unknown'; }

  // ── availability ─────────────────────────────────────────────────────────
  function availability(m) {
    var online = m.bees.filter(function (b) { return b.status === 'online'; });
    var offline = m.bees.length - online.length;
    var bits = [];
    if (online.length) bits.push(online.length + ' bee' + (online.length > 1 ? 's' : '') + ' online');
    if (offline) bits.push(offline + ' offline');
    if (m.partnerSource === 'local') bits.push('this gateway now');
    if (m.cloudOk) bits.push('cloud transport');
    if (m.pool && m.pool.status) bits.push('pool ' + m.pool.status);
    if (!bits.length) return null;
    return bits.join(' · ');
  }

  function isServed(m) {
    return m.bees.length > 0 || m.partnerSource === 'local' || m.cloudOk;
  }

  function isOpen(m) { return m.open === true; }
  function isFree(m) { return m.cost && (m.cost.kind === 'free' || m.cost.kind === 'donated'); }
  function isMeasured(m) { return !!(m.perf || m.workload); }

  // ── last successful test ─────────────────────────────────────────────────
  function lastSuccess(m) {
    var cands = [];
    if (m.workload && m.workload.last_success_at) {
      var wt = Date.parse(m.workload.last_success_at);
      if (isFinite(wt)) cands.push({ t: wt, src: '/api/provenance/by-model (successful request)' });
    }
    if (m.pool && m.pool.last_ok_at) {
      var pt = Number(m.pool.last_ok_at);
      if (isFinite(pt)) cands.push({ t: pt, src: '/v1/free/observatory/models (pool probe ok)' });
    }
    if (!cands.length) return null;
    cands.sort(function (a, b) { return b.t - a.t; });
    return cands[0];
  }

  // ══════════════════════════════════════════════════════════════════════
  // rendering
  // ══════════════════════════════════════════════════════════════════════

  function cardHtml(m) {
    var open = state.open === m.key;
    var sel = state.compare.indexOf(m.key) !== -1;
    var badges = [];
    badges.push(m.open === true ? tag('open weights', 'ok')
      : m.open === false ? tag('not open', 'warn')
        : tag('licence unknown', 'mut'));
    if (m.license) badges.push(tag(m.license, 'mut'));
    badges.push(m.cost && m.cost.kind !== 'unknown'
      ? tag(m.cost.label, (m.cost.kind === 'free' || m.cost.kind === 'donated') ? 'ok' : 'warn')
      : tag('cost unknown', 'mut'));
    badges.push(m.fc === true ? tag('tools', 'ok') : m.fc === false ? tag('no tools', 'mut') : tag('tools ?', 'mut'));
    badges.push(tag(modalityLabel(m), 'mut'));
    badges.push(m.vision === true ? tag('vision', 'acc') : null);
    badges.push(m.reasoning === true ? tag('reasoning', 'acc') : null);
    badges = badges.filter(Boolean);

    var avail = availability(m);

    var speed = '<div class="md-speedline">';
    if (m.speedApprox) speed += '<span class="approx" title="source: /api/models speed — a catalogue figure, not a measurement">≈ ' + esc(m.speedApprox) + ' (catalogue)</span>';
    if (m.perf && m.perf.tps > 0) {
      speed += '<span class="meas" title="source: /api/hive/perf — sample-weighted EWMA across ' + m.perf.bees + ' measured (node, model) row(s)">'
        + num(m.perf.tps, 1) + ' t/s measured</span>';
    } else {
      speed += '<span class="approx" title="source: /api/hive/perf — no successful sample recorded for this model">no measurement</span>';
    }
    speed += '</div>';

    var modes = m.modes.length
      ? m.modes.map(function (x) { return x.kind === 'ranked' ? x.mode + '#' + x.rank : x.mode; }).join(' · ')
      : '—';

    var ls = lastSuccess(m);
    var meta = '<div class="md-speedline">'
      + '<span title="source: ' + esc(m.ctxSource
        ? 'context window from the ' + m.ctxSource
        : 'no door reports a context window for this model') + '">'
      + 'ctx ' + (m.ctx ? esc(num(m.ctx)) : '—')
      + (m.ctxSource ? ' <span class="approx">(' + esc(m.ctxSource) + ')</span>' : '')
      + '</span>'
      + '<span title="source: ' + esc(ls ? ls.src
        : 'no successful request or probe recorded in the window') + '">'
      + 'last success ' + (ls ? esc(ago(ls.t)) : '—') + '</span>'
      + '</div>';

    return '<article class="md-card' + (open ? ' open' : '') + '" data-key="' + esc(m.key) + '">'
      + '<div class="md-card-head" data-md-toggle="' + esc(m.key) + '" role="button" tabindex="0"'
      + ' aria-expanded="' + (open ? 'true' : 'false') + '">'
      + '<span class="md-name">' + esc(m.name) + '</span>'
      + '<span class="md-prov">' + esc(m.provider || 'unknown provider') + ' · ' + esc(m.sources.join(' · ')) + '</span>'
      + '<div class="md-badges">' + badges.join('') + '</div>'
      + speed
      + '<div class="md-scoreline" title="HIVV Model Fitness Score ' + FITNESS.version
      + ' — unknown components score neutral 0.5, never 0">'
      + '<span class="n">' + (m.score.score === null ? '—' : num(m.score.score, 0)) + '</span>'
      + '<span class="l">fitness</span>'
      + '<span class="cov">' + m.measured + '/6 measured</span>'
      + '</div>'
      + '<div class="md-speedline"><span title="source: ' + esc(avail ? 'bees + gateway + router' : 'no door reports this model as reachable') + '">'
      + (avail ? esc(avail) : 'not currently served') + '</span>'
      + '<span title="source: /api/capabilities/route/dry-run (one run per mode)">modes: ' + esc(modes) + '</span></div>'
      + '</div>'
      + meta
      + '<div class="md-card-actions">'
      + '<button type="button" data-md-compare="' + esc(m.key) + '"' + (sel ? ' class="on"' : '') + '>'
      + (sel ? '✓ in comparison' : '＋ compare') + '</button>'
      + '<span class="md-modes">' + (open ? 'click the header to collapse' : 'click the header to inspect') + '</span>'
      + '</div>'
      + '<div class="md-detail" data-detail="' + esc(m.key) + '"' + (open ? '' : ' hidden') + '>'
      + (open ? detailHtml(m) : '')
      + '</div>'
      + '</article>';
  }

  function detailHtml(m) {
    var f = m.score;
    var rows = '';

    // ── identity ───────────────────────────────────────────────────────
    var ident = kv('provider', esc(m.provider || '—'))
      + kv('sources', esc(m.sources.join(' · ')))
      + kv('licence', m.license ? esc(m.license) : '—',
          'source: ' + (m.licenseSource || 'no door reports a licence for this model'))
      + kv('open weights', m.open === true ? 'yes' : m.open === false ? 'no' : '—')
      + kv('access', m.access ? esc(m.access) : '—', 'source: /api/free/models access_type')
      + kv('privacy tier', (m.registry && m.registry.privacy_tier) ? esc(m.registry.privacy_tier) : '—',
          'source: /api/free/models privacy_tier')
      + kv('quality (registry 5–10)', m.quality === null ? '—' : num(m.quality),
          'source: /api/free/models quality')
      + kv('model size', m.size ? esc(m.size) : '—', 'source: /api/models model_size')
      + kv('description', m.desc ? esc(m.desc) : '—', 'source: /api/models description');

    // ── shape ──────────────────────────────────────────────────────────
    var shape = kv('context window', m.ctx ? num(m.ctx) + ' <span class="md-src">(' + esc(m.ctxSource) + ')</span>' : '—')
      + kv('max output tokens', (m.registry && m.registry.max_output_tokens) ? num(m.registry.max_output_tokens) : '—',
          'source: /api/free/models max_output_tokens')
      + kv('input/output', esc(modalityLabel(m)),
          'source: /api/free/models modality + capabilities · /api/models vision')
      + kv('tool-calling', tri(m.fc), 'source: /api/free/models tool_calling · /api/models function_calling')
      + kv('reasoning', tri(m.reasoning))
      + kv('coding', tri(m.coding))
      + kv('streaming', (m.registry && m.registry.streaming !== undefined) ? (m.registry.streaming ? 'yes' : 'no') : '—')
      + kv('catalogue speed', m.speedApprox ? esc(m.speedApprox) : '—',
          'source: /api/models speed — catalogue figure, never a measurement');

    // ── measured ───────────────────────────────────────────────────────
    var meas = '';
    if (m.perf) {
      meas += kv('measured speed', m.perf.tps > 0 ? num(m.perf.tps, 1) + ' t/s' : '—',
          'source: /api/hive/perf — sample-weighted EWMA, direct rows preferred')
        + kv('measured TTFT', m.perf.ttft > 0 ? ms(m.perf.ttft) : '—', 'source: /api/hive/perf ewma_ttfb_ms')
        + kv('measured latency', m.perf.latency > 0 ? ms(m.perf.latency) : '—',
            'source: /api/hive/perf ewma_latency_ms — whole completion')
        + kv('success', num(m.perf.ok) + ' ok / ' + num(m.perf.err) + ' err',
            'source: /api/hive/perf ok_count + err_count')
        + kv('samples', num(m.perf.samples), 'source: /api/hive/perf samples')
        + kv('last measurement', ago(m.perf.updated_at),
            'source: /api/hive/perf updated_at — when a sample was last recorded (not proof of success)')
        + (m.perf.relayOnly ? kv('transport', '<span class="md-degraded">relay only — tps includes queue wait</span>') : '');
    } else {
      meas += doorNote('perf',
        '<div class="md-empty" title="source: /api/hive/perf">no measurement recorded for this model</div>');
    }

    var ls = lastSuccess(m);
    meas += kv('last successful test', ls ? ago(ls.t) : '—',
        ls ? 'source: ' + ls.src : 'source: /api/provenance/by-model + /v1/free/observatory/models — no success recorded in the window');

    if (m.workload) {
      var w = m.workload;
      var rate = (w.requests > 0) ? (Number(w.successes) / Number(w.requests)) : null;
      meas += kv('HIVV requests (7d)', num(w.requests), 'source: /api/provenance/by-model')
        + kv('workload success', rate === null ? '—' : pct(rate), 'source: /api/provenance/by-model successes / requests')
        + kv('avg duration', w.avg_duration_ms !== null && w.avg_duration_ms !== undefined ? ms(w.avg_duration_ms) : '—',
            'source: /api/provenance/by-model avg(duration_ms) — nulls skipped')
        + kv('avg TTFT', w.avg_ttfb_ms !== null && w.avg_ttfb_ms !== undefined ? ms(w.avg_ttfb_ms) : '—',
            'source: /api/provenance/by-model avg(ttfb_ms) — non-stream replies have none')
        + kv('avg tokens/s', w.avg_tokens_per_sec !== null && w.avg_tokens_per_sec !== undefined ? num(w.avg_tokens_per_sec, 1) : '—',
            'source: /api/provenance/by-model avg(tokens_per_sec)')
        + kv('tool-call success', toolRate(w), 'source: /api/provenance/by-model tool_call_count > 0')
        + kv('tokens in / out', num(w.input_tokens) + ' / ' + num(w.output_tokens))
        + kv('cost recorded', Number(w.cost_usd) ? '$' + Number(w.cost_usd).toFixed(6) : '$0',
            'source: /api/provenance/by-model sum(cost_usd)');
    } else {
      meas += doorNote('workload',
        '<div class="md-empty" title="source: /api/provenance/by-model?view=public&days=7">'
        + 'no request in the 7-day window — workload is unknown, not zero</div>');
    }

    // ── per-bee availability ───────────────────────────────────────────
    var beeHtml;
    if (m.bees.length) {
      beeHtml = '<table class="md-mini"><thead><tr><th>bee</th><th>status</th><th>server</th><th class="n">ctx</th><th>loaded</th></tr></thead><tbody>'
        + m.bees.map(function (b) {
            return '<tr><td>' + esc(b.node) + '</td><td>' + esc(b.status) + '</td><td>'
              + esc(b.provider || '—') + (b.port ? ':' + esc(b.port) : '') + '</td><td class="n">'
              + (b.ctx ? num(b.ctx) : '—') + '</td><td>' + (b.loaded ? 'yes' : 'no') + '</td></tr>';
          }).join('')
        + '</tbody></table>'
        + '<div class="md-src">source: /api/control/nodes local_models + heartbeat status</div>';
    } else {
      beeHtml = '<div class="md-empty" title="source: /api/control/nodes">no bee in the roster serves this model</div>';
    }

    // ── measured per (node, model) row ─────────────────────────────────
    var perfHtml;
    if (m.perfRows.length) {
      perfHtml = '<table class="md-mini"><thead><tr><th>bee</th><th>via</th><th class="n">t/s</th><th class="n">lat</th><th class="n">TTFT</th><th class="n">n</th><th class="n">ok/err</th></tr></thead><tbody>'
        + m.perfRows.map(function (r) {
            var t = Number(r.ewma_tps !== undefined ? r.ewma_tps : r.tps);
            var l = Number(r.ewma_latency_ms !== undefined ? r.ewma_latency_ms : r.latency_ms);
            var f = Number(r.ewma_ttfb_ms !== undefined ? r.ewma_ttfb_ms : r.ttfb_ms);
            var o = Number(r.ok_count !== undefined ? r.ok_count : r.ok);
            var e = Number(r.err_count !== undefined ? r.err_count : r.err);
            return '<tr><td>' + esc(r.node_id || r.node || '—') + '</td><td>' + esc(r.via || 'direct') + '</td>'
              + '<td class="n">' + (t > 0 ? num(t, 1) : '—') + '</td>'
              + '<td class="n">' + (l > 0 ? ms(l) : '—') + '</td>'
              + '<td class="n">' + (f > 0 ? ms(f) : '—') + '</td>'
              + '<td class="n">' + num(r.samples) + '</td>'
              + '<td class="n">' + num(o) + '/' + num(e) + '</td></tr>';
          }).join('')
        + '</tbody></table>'
        + '<div class="md-src">source: /api/hive/perf — one row per (bee, model, transport)</div>';
    } else {
      perfHtml = '<div class="md-empty">no perf row</div>';
    }

    // ── fitness breakdown: every raw value, every weight ───────────────
    var fit = '<table class="md-mini"><thead><tr><th>component</th><th class="n">w</th><th>raw value</th><th class="n">f</th><th class="n">w·f</th></tr></thead><tbody>'
      + f.components.map(function (c) {
          return '<tr><td>' + esc(c.name) + '</td><td class="n">' + c.weight.toFixed(2) + '</td>'
            + '<td' + (c.known ? '' : ' class="md-degraded"') + '>'
            + (c.known ? esc(c.raw === null ? '—' : String(c.raw)) : 'unknown → neutral 0.5')
            + (c.rawLabel ? '<span class="sub md-src"> ' + esc(c.rawLabel) + '</span>' : '')
            + '</td><td class="n">' + c.f.toFixed(3) + '</td><td class="n">' + c.contribution.toFixed(3) + '</td></tr>';
        }).join('')
      + '</tbody></table>'
      + '<div class="md-src">' + esc(FITNESS.formula) + ' · Σw = ' + f.weightTotal.toFixed(2)
      + ' · score = <b>' + num(f.score, 1) + '</b> · ' + m.measured + '/6 components measured</div>';

    // ── routing modes ──────────────────────────────────────────────────
    var modeHtml = m.modes.length
      ? '<div class="md-badges">' + m.modes.map(function (x) {
          return tag(x.kind === 'ranked'
            ? x.mode + ' · rank #' + x.rank + (x.score !== null ? ' · score ' + x.score : '')
            : x.mode + ' · cloud transport', x.kind === 'ranked' ? 'ok' : 'acc');
        }).join('') + '</div>'
        + '<div class="md-src">source: /api/capabilities/route/dry-run — one run per mode; '
        + '"rank #" means the model was in that mode\'s top candidates, "cloud transport" means its provider was offered. '
        + 'private mode hard-filters to the hive, so a cloud model is absent there by gate, not by score.</div>'
      : '<div class="md-empty" title="source: /api/capabilities/route/dry-run">not among the current top candidates in any mode</div>';

    return '<div class="md-dgrid">'
      + '<div class="md-dsec"><h3>identity &amp; licence</h3>' + ident + '</div>'
      + '<div class="md-dsec"><h3>shape &amp; capabilities</h3>' + shape + '</div>'
      + '<div class="md-dsec"><h3>measured on HIVV</h3>' + meas + '</div>'
      + '<div class="md-dsec"><h3>per-bee availability</h3>' + beeHtml + '</div>'
      + '<div class="md-dsec"><h3>performance rows</h3>' + perfHtml + '</div>'
      + '<div class="md-dsec"><h3>fitness breakdown (' + FITNESS.version + ')</h3>' + fit + '</div>'
      + '<div class="md-dsec" style="grid-column:1/-1"><h3>supported routing modes</h3>' + modeHtml + '</div>'
      + '</div>';
  }

  /** a door that did not answer is named — never mistaken for "no data" */
  function doorNote(key, fallback) {
    var s = state.doorStatus[key];
    if (s && s !== 'ok') {
      return '<div class="md-degraded">source ' + esc(String(DOORS[key]).split('?')[0])
        + ' did not answer (' + esc(s) + ') — unknown, not zero</div>';
    }
    return fallback;
  }

  function toolRate(w) {
    var tr = Number(w.tool_requests) || 0;
    if (tr === 0) return '— <span class="md-src">no tool-call request in the window</span>';
    var ts = Number(w.tool_successes) || 0;
    return num(ts) + '/' + num(tr) + ' <span class="md-src">(' + pct(ts / tr) + ')</span>';
  }

  // ── grid ─────────────────────────────────────────────────────────────────
  function visible() {
    var q = state.q.trim().toLowerCase();
    var list = state.models.filter(function (m) {
      if (q && (m.name + ' ' + (m.provider || '') + ' ' + m.key).toLowerCase().indexOf(q) === -1) return false;
      if (state.filter === 'served') return isServed(m);
      if (state.filter === 'measured') return isMeasured(m);
      if (state.filter === 'open') return isOpen(m);
      if (state.filter === 'free') return isFree(m);
      return true;
    });
    var s = state.sort;
    list.sort(function (a, b) {
      if (s === 'name') return a.name.localeCompare(b.name);
      if (s === 'speed') return (b.perf && b.perf.tps || 0) - (a.perf && a.perf.tps || 0);
      if (s === 'ctx') return (b.ctx || 0) - (a.ctx || 0);
      if (s === 'requests') return ((b.workload && b.workload.requests) || 0) - ((a.workload && a.workload.requests) || 0);
      return (b.score.score || 0) - (a.score.score || 0);
    });
    return list;
  }

  function renderGrid() {
    var grid = $('md-grid');
    if (!grid) return;
    var list = visible();
    if (!list.length) {
      grid.innerHTML = '<div class="md-empty">no model matches this filter</div>';
    } else {
      grid.innerHTML = list.map(cardHtml).join('');
    }
    var c = $('md-count');
    if (c) c.textContent = list.length + ' of ' + state.models.length + ' models';
  }

  // ── the benchmark slice ──────────────────────────────────────────────────
  // Pool a model's measured benchmark rows for a set of categories.
  // Returns null when NOTHING was measured — the caller renders that as an
  // em dash with a reason, never a 0 (an unmeasured model did not score
  // zero, it was not asked). 'rate' is null when every case was skipped,
  // which is the same truth at a smaller grain.
  function evalSlice(m, cats) {
    var gs = (m && m.evalGroups) || [];
    var pass = 0, total = 0, skipped = 0, runs = 0, any = false;
    var suites = {};
    for (var i = 0; i < gs.length; i++) {
      var g = gs[i];
      if (cats && cats.indexOf(g.category) === -1) continue;
      any = true;
      pass += Number(g.pass) || 0;
      total += Number(g.total) || 0;
      skipped += Number(g.skipped) || 0;
      runs += Number(g.runs) || 0;
      if (g.suite) suites[g.suite] = 1;
    }
    if (!any) return null;
    var ran = total - skipped;
    return {
      pass: pass, total: total, skipped: skipped, runs: runs,
      rate: ran > 0 ? pass / ran : null,
      suites: Object.keys(suites)
    };
  }

  // One row shape for every benchmark column, so the three read alike.
  function evalRow(m, cats, notMeasured) {
    var s = evalSlice(m, cats);
    if (!s) return { v: '\u2014', sub: notMeasured };
    if (s.rate === null) {
      return { v: '\u2014',
        sub: 'all ' + s.total + ' cases skipped — not asked, not 0' };
    }
    var sub = s.pass + '/' + s.total + ' cases \u00b7 ' + s.runs
      + ' run' + (s.runs === 1 ? '' : 's');
    if (s.suites.length) sub += ' \u00b7 ' + s.suites.join(', ');
    if (s.skipped) sub += ' \u00b7 ' + s.skipped + ' skipped';
    return { v: pct(s.rate), sub: sub };
  }

  // ── comparison ───────────────────────────────────────────────────────────
  var ROWS = [
    { label: 'Fitness score (' + FITNESS.version + ')', best: 'max',
      get: function (m) {
        return { v: m.score.score === null ? '—' : num(m.score.score, 1),
          sub: m.measured + '/6 components measured' };
      } },
    { label: 'Response latency', best: 'min',
      get: function (m) {
        return { v: m.perf && m.perf.latency > 0 ? ms(m.perf.latency) : '—',
          sub: 'measured EWMA, direct rows' };
      } },
    { label: 'Time to first token', best: 'min',
      get: function (m) {
        return { v: m.perf && m.perf.ttft > 0 ? ms(m.perf.ttft) : '—', sub: 'measured EWMA' };
      } },
    { label: 'Tokens / second', best: 'max',
      get: function (m) {
        return { v: m.perf && m.perf.tps > 0 ? num(m.perf.tps, 1) : '—', sub: 'measured EWMA' };
      } },
    { label: 'Success rate', best: 'max',
      get: function (m) {
        if (!m.perf || (m.perf.ok + m.perf.err) === 0) return { v: '—', sub: 'no sample recorded' };
        return { v: pct(m.perf.ok / (m.perf.ok + m.perf.err)),
          sub: num(m.perf.ok) + ' ok / ' + num(m.perf.err) + ' err' };
      } },
    { label: 'Context capacity', best: 'max',
      get: function (m) {
        return { v: m.ctx ? num(m.ctx) : '—', sub: m.ctxSource || 'no door reports one' };
      } },
    { label: 'Cost per 1M tokens', best: null,
      get: function (m) {
        return { v: m.cost && m.cost.label ? m.cost.label : '—',
          sub: m.cost && m.cost.source ? m.cost.source : 'no unit price for this provider' };
      } },
    { label: 'Tool-call success (7d)', best: 'max',
      get: function (m) {
        if (!m.workload) return { v: '—', sub: 'no request in the window' };
        var tr = Number(m.workload.tool_requests) || 0;
        if (!tr) return { v: '—', sub: 'no tool-call request in the window' };
        var ts = Number(m.workload.tool_successes) || 0;
        return { v: pct(ts / tr), sub: ts + '/' + tr + ' tool-call requests' };
      } },
    // THE BENCHMARK COLUMNS — measured pass rates from hivv_eval_runs.
    // 'best: max' lets the compare view mark a winner; every cell prints
    // its evidence (cases, runs, suites) so a 100% over 2 cases reads as
    // thin rather than impressive.
    { label: 'Reasoning benchmark', best: 'max',
      get: function (m) {
        return evalRow(m, ['knowledge', 'math', 'reasoning', 'canaries'],
          'not measured yet — run `hivv eval run --suite math --report`');
      } },
    { label: 'Coding benchmark', best: 'max',
      get: function (m) {
        return evalRow(m, ['coding', 'json'],
          'not measured yet — run `hivv eval run --suite coding --report`');
      } },
    { label: 'Benchmark (all suites)', best: 'max',
      get: function (m) {
        return evalRow(m, null,
          'no benchmark run recorded for this model yet');
      } },
    { label: 'HIVV workload (7d)', best: null,
      get: function (m) {
        if (!m.workload) return { v: '—', sub: 'no request in the window — unknown, not 0' };
        var w = m.workload;
        var rate = w.requests > 0 ? pct(Number(w.successes) / Number(w.requests)) : '—';
        return { v: num(w.requests) + ' req · ' + rate + ' ok',
          sub: 'avg ' + (w.avg_duration_ms !== null && w.avg_duration_ms !== undefined ? ms(w.avg_duration_ms) : '—')
            + ' · avg ' + (w.avg_tokens_per_sec !== null && w.avg_tokens_per_sec !== undefined ? num(w.avg_tokens_per_sec, 1) + ' t/s' : '—') };
      } },
    { label: 'Supported routing modes', best: null,
      get: function (m) {
        if (!m.modes.length) return { v: '—', sub: 'not in the current top candidates' };
        return { v: m.modes.map(function (x) { return x.kind === 'ranked' ? x.mode + '#' + x.rank : x.mode; }).join(' · '),
          sub: 'source: /api/capabilities/route/dry-run' };
      } },
    { label: 'Availability', best: null,
      get: function (m) {
        var a = availability(m);
        return { v: a || '—', sub: a ? 'bees + gateway + router' : 'no door reports it as reachable' };
      } }
  ];

  function renderCompare() {
    var sel = state.compare.map(function (k) { return state.byKey[k]; }).filter(Boolean);
    var count = $('md-cmp-count');
    if (count) count.textContent = sel.length + ' / ' + MAX_COMPARE + ' selected';
    var empty = $('md-cmp-empty');
    var body = $('md-cmp-body');
    if (!body) return;
    if (sel.length < 2) {
      if (empty) empty.hidden = false;
      body.hidden = true;
      if (empty) {
        empty.textContent = sel.length === 1
          ? 'one more model and the table opens — pick between 2 and ' + MAX_COMPARE
          : 'nothing selected yet';
      }
      destroyRadar();
      return;
    }
    if (empty) empty.hidden = true;
    body.hidden = false;

    var head = '<thead><tr><th></th>'
      + sel.map(function (m, i) {
          return '<th style="color:' + COLORS[i % COLORS.length] + '">' + esc(m.name) + '</th>';
        }).join('')
      + '</tr></thead>';

    var bodyRows = ROWS.map(function (row) {
      var vals = sel.map(row.get);
      var nums = vals.map(function (v) {
        var n = parseFloat(String(v.v).replace(/[^0-9.\-]/g, ''));
        return isFinite(n) ? n : null;
      });
      var bestIdx = -1;
      if (row.best) {
        var known = nums.map(function (n, i) { return { n: n, i: i }; }).filter(function (x) { return x.n !== null; });
        if (known.length > 1) {
          known.sort(function (a, b) { return row.best === 'min' ? a.n - b.n : b.n - a.n; });
          bestIdx = known[0].i;
        }
      }
      return '<tr><th>' + esc(row.label) + '</th>'
        + vals.map(function (v, i) {
            return '<td' + (i === bestIdx ? ' class="best"' : '') + ' title="' + esc(v.sub) + '">'
              + esc(v.v) + '<span class="sub">' + esc(v.sub) + '</span></td>';
          }).join('')
        + '</tr>';
    }).join('');

    var tbl = $('md-cmp-table');
    if (tbl) tbl.innerHTML = head + '<tbody>' + bodyRows + '</tbody>';

    var legend = $('md-cmp-legend');
    if (legend) {
      legend.innerHTML = sel.map(function (m, i) {
        return '<span><i style="background:' + COLORS[i % COLORS.length] + '"></i>' + esc(m.name) + '</span>';
      }).join('');
    }
    renderRadar(sel);
  }

  // ── the radar: the score's own six components, 0–100 ─────────────────────
  var radar = null;
  function destroyRadar() {
    if (radar) { try { radar.destroy(); } catch (_e) { /* gone */ } radar = null; }
  }

  function renderRadar(sel) {
    var canvas = $('md-radar');
    if (!canvas || !global.Chart) return;      // no lib → the table still shows
    destroyRadar();
    var labels = ['speed', 'latency', 'reliability', 'cost', 'context', 'capability'];
    radar = new global.Chart(canvas.getContext('2d'), {
      type: 'radar',
      data: {
        labels: labels,
        datasets: sel.map(function (m, i) {
          var byName = {};
          m.score.components.forEach(function (c) { byName[c.name] = c; });
          return {
            label: m.name,
            data: labels.map(function (l) { return Math.round((byName[l] ? byName[l].f : NEUTRAL) * 100); }),
            borderColor: COLORS[i % COLORS.length],
            backgroundColor: hexAlpha(COLORS[i % COLORS.length], 0.10),
            pointBackgroundColor: COLORS[i % COLORS.length],
            borderWidth: 2, pointRadius: 3
          };
        })
      },
      options: {
        responsive: true, maintainAspectRatio: false,
        animation: false,               // reduced motion honoured by construction
        plugins: { legend: { labels: { color: '#9db2c8', boxWidth: 10, font: { size: 10 } } } },
        scales: {
          r: {
            min: 0, max: 100,
            ticks: { display: false, stepSize: 25 },
            grid: { color: 'rgba(120,140,170,.14)' },
            angleLines: { color: 'rgba(120,140,170,.14)' },
            pointLabels: { color: '#9db2c8', font: { size: 11 } }
          }
        }
      }
    });
  }

  function hexAlpha(hex, a) {
    var h = String(hex).replace('#', '');
    if (h.length !== 6) return 'rgba(120,140,170,' + a + ')';
    var r = parseInt(h.slice(0, 2), 16), g = parseInt(h.slice(2, 4), 16), b = parseInt(h.slice(4, 6), 16);
    return 'rgba(' + r + ',' + g + ',' + b + ',' + a + ')';
  }

  // ── the weights table (rendered from FITNESS, never typed twice) ─────────
  function renderWeights() {
    var tb = document.querySelector('#md-weights tbody');
    if (!tb) return;
    tb.innerHTML = Object.keys(FITNESS.weights).map(function (k) {
      return '<tr><td>' + esc(k) + '</td><td class="n">' + FITNESS.weights[k].toFixed(2) + '</td>'
        + '<td>' + esc(FITNESS.rawFrom[k]) + '</td>'
        + '<td><code>' + esc(FITNESS.normalisers[k]) + '</code></td></tr>';
    }).join('');
    var sum = 0;
    Object.keys(FITNESS.weights).forEach(function (k) { sum += FITNESS.weights[k]; });
    var note = $('md-weights-sum');
    if (note) {
      note.innerHTML = 'Σw = <b>' + sum.toFixed(2) + '</b> · unknown component → <b>NEUTRAL 0.5</b>, '
        + 'never 0 and never dropped · the score is <b>advisory only</b> — routing, cost and privacy '
        + 'gates are untouched by it (the policy gate is the only door).';
    }
  }

  // ── loading ──────────────────────────────────────────────────────────────
  async function loadAll() {
    var live = $('md-live');
    var pairs = await Promise.all(Object.keys(DOORS).map(async function (k) {
      if (k === 'dryrun') return [k, null];
      return [k, await get(DOORS[k])];
    }));
    var res = {};
    pairs.forEach(function (p) { res[p[0]] = p[1]; });

    // the six dry-runs — measured routing modes, one per mode, in parallel
    var runs = await Promise.all(MODES.map(function (mode) {
      return get(DOORS.dryrun + '?capability=reasoning&mode=' + mode);
    }));
    var dryruns = {}, cloudByMode = {};
    runs.forEach(function (r, i) {
      var mode = MODES[i];
      if (r.data && r.data.transports) {
        dryruns[mode] = { direct: r.data.transports.direct || [] };
        cloudByMode[mode] = (r.data.transports.cloud || []).map(function (c) { return c.provider; });
      }
    });

    var d = {
      catalog: res.catalog && res.catalog.data && res.catalog.data.models,
      registry: res.registry && res.registry.data && res.registry.data.models,
      partner: res.partner && res.partner.data && res.partner.data.models,
      nodes: res.nodes && res.nodes.data && res.nodes.data.nodes,
      perf: res.perf && res.perf.data && res.perf.data.samples,
      unitPrices: res.costs && res.costs.data && res.costs.data.unit_prices,
      workload: res.workload && res.workload.data && res.workload.data.rows,
      pools: res.pools && res.pools.data && res.pools.data.data,
      // one row per (model, suite) with pass/total ALREADY pooled by the hub
      evalBoard: res.evalBoard && res.evalBoard.data && res.evalBoard.data.groups,
      dryruns: dryruns, cloudByMode: cloudByMode
    };

    state.models = build(d);
    state.byKey = {};
    state.models.forEach(function (m) { state.byKey[m.key] = m; });
    state.loaded = true;

    renderWeights();
    renderGrid();
    renderCompare();

    var counted = Object.keys(DOORS).filter(function (k) { return k !== 'dryrun'; });
    counted.forEach(function (k) {
      state.doorStatus[k] = !res[k] ? 'no response'
        : (res[k].error ? ('HTTP ' + (res[k].status || 0)) : 'ok');
    });
    var okCount = counted.filter(function (k) { return state.doorStatus[k] === 'ok'; }).length;
    var total = counted.length;
    if (live) {
      live.setAttribute('data-live', okCount === total ? '1' : '0');
      live.textContent = okCount === total
        ? total + ' doors · ' + MODES.length + ' route dry-runs · updated ' + new Date().toTimeString().slice(0, 5)
        : (total - okCount) + ' door(s) unreachable — dashes below are honest';
    }
  }

  // ── one delegated listener over the grid (law 5) ─────────────────────────
  function onGridClick(e) {
    var cmp = e.target && e.target.closest ? e.target.closest('[data-md-compare]') : null;
    if (cmp) { toggleCompare(cmp.getAttribute('data-md-compare')); return; }
    var head = e.target && e.target.closest ? e.target.closest('[data-md-toggle]') : null;
    if (head) { toggleOpen(head.getAttribute('data-md-toggle')); return; }
  }

  function onGridKey(e) {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    var head = e.target && e.target.closest ? e.target.closest('[data-md-toggle]') : null;
    if (!head) return;
    e.preventDefault();
    toggleOpen(head.getAttribute('data-md-toggle'));
  }

  function toggleOpen(key) {
    state.open = state.open === key ? null : key;
    renderGrid();
    var grid = $('md-grid');
    if (grid && state.open) {
      var card = grid.querySelector('[data-key="' + cssEsc(state.open) + '"]');
      if (card && card.scrollIntoView) {
        var reduce = global.matchMedia && global.matchMedia('(prefers-reduced-motion: reduce)').matches;
        try { card.scrollIntoView({ block: 'nearest', behavior: reduce ? 'auto' : 'smooth' }); }
        catch (_e) { /* older browser */ }
      }
    }
  }

  function cssEsc(s) { return String(s).replace(/["\\]/g, '\\$&'); }

  function toggleCompare(key) {
    if (!state.byKey[key]) return;
    var i = state.compare.indexOf(key);
    var note = $('md-cmp-note');
    if (i !== -1) {
      state.compare.splice(i, 1);
      if (note) note.innerHTML = 'pick <b>2 to 10</b> models with the <b>compare</b> button on a card. Every cell names its source; a cell with no data prints <b>—</b>, never 0.';
    } else {
      if (state.compare.length >= MAX_COMPARE) {
        if (note) note.innerHTML = '<b>comparison is capped at ' + MAX_COMPARE
          + ' models</b> — remove one before adding another (a table nobody can read compares nothing).';
        return;
      }
      state.compare.push(key);
    }
    renderGrid();
    renderCompare();
  }

  function onToolsClick(e) {
    var b = e.target && e.target.closest ? e.target.closest('[data-filter]') : null;
    if (!b) return;
    state.filter = b.getAttribute('data-filter');
    var box = document.querySelector('[data-md-filters]');
    if (box) {
      Array.prototype.forEach.call(box.querySelectorAll('button'), function (x) {
        x.className = x.getAttribute('data-filter') === state.filter ? 'on' : '';
      });
    }
    renderGrid();
  }

  // ── start ────────────────────────────────────────────────────────────────
  function start() {
    if (global.HIVVLive && typeof global.HIVVLive.start === 'function') {
      try { global.HIVVLive.start(); } catch (_e) { /* the tiles keep their defaults */ }
    }
    renderWeights();

    var grid = $('md-grid');
    if (grid) {
      grid.addEventListener('click', onGridClick);
      grid.addEventListener('keydown', onGridKey);
    }
    var tools = document.querySelector('[data-md-filters]');
    if (tools) tools.addEventListener('click', onToolsClick);

    var search = $('md-search');
    if (search) {
      var t = null;
      search.addEventListener('input', function () {
        if (t) clearTimeout(t);
        t = setTimeout(function () { state.q = search.value || ''; renderGrid(); }, 140);
      });
    }
    var sortSel = document.querySelector('[data-md-sort]');
    if (sortSel) {
      sortSel.addEventListener('change', function () {
        state.sort = sortSel.value || 'fitness';
        renderGrid();
      });
    }

    loadAll().catch(function () {
      var live = $('md-live');
      if (live) { live.setAttribute('data-live', '0'); live.textContent = 'doors unreachable'; }
      var g = $('md-grid');
      if (g) g.innerHTML = '<div class="md-empty md-degraded">the model doors did not answer — nothing here is invented to fill the gap</div>';
    });
  }

  global.ModelsHub = {
    start: start,
    _helpers: {
      esc: esc, num: num, ms: ms, ago: ago, pct: pct,
      keyOf: keyOf, fitness: fitness, costOf: costOf, availability: availability,
      lastSuccess: lastSuccess, aggPerf: aggPerf, build: build,
      cardHtml: cardHtml, detailHtml: detailHtml,
      FITNESS: FITNESS, MAX_COMPARE: MAX_COMPARE, NEUTRAL: NEUTRAL,
      MODES: MODES, DOORS: DOORS, ROWS: ROWS, state: state
    }
  };
})(typeof window !== 'undefined' ? window : global);
