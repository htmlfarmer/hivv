// api/lib/leaderboard.js — THE AI LEADERBOARD: nine honest rankings.
//
// The hive measures everything already (perf EWMA, provenance, upgrade
// reviews, the exam battery, honey). This module turns those measurements
// into comparable rankings WITHOUT inventing a single number.
//
// The laws (pinned by tests/test_leaderboard.py):
//   1. EVERY category states its method — a reader can study WHY a row won.
//   2. EVERY row carries `why` — the evidence behind the rank (samples,
//      success rates, counts), so the board teaches instead of asserting.
//   3. null = no data, never 0. An empty category carries a `note` saying
//      exactly what is missing and what would fill it.
//   4. MIN-SAMPLE THRESHOLDS — a 1-sample fluke never tops a board.
//   5. No Math.random, no typed numbers: everything below is computed from
//      measured inputs the hub already keeps.
//
// Pure functions + one gather(): the builders take plain data (unit-testable
// with no database), gather() does the guarded SQL (local-first: pool ===
// null or a missing table degrades a category to its honest note).

// ── thresholds (the anti-fluke law) ─────────────────────────────────────────
const MIN_SAMPLES_FAST = 10;      // direct completions before "fastest" counts
const MIN_ATTEMPTS_RELIABLE = 50; // ok+err attempts before "reliable" counts
const MIN_TOOL_REQUESTS = 10;     // tool-calling requests before "tool user"
const MIN_RESEARCH_CALLS = 3;     // web-tool calls before "researcher" counts
const MIN_REVIEW_VOTES = 10;      // decisive verdicts before "reviewer" counts
const MIN_SAMPLES_MODEL = 50;     // total completions before a model ranks
const MIN_SUCCESSES_VALUE = 10;   // successful tasks before "value" counts
const TOP_N = 8;

// Transport aliases that ride in the model column — not models.
const ALIAS_MODELS = new Set(['local', 'auto', 'openai', 'unknown', 'none', 'relay']);
// Research = the tools that go and FETCH an answer (vs. compute it).
const RESEARCH_TOOLS = new Set(['web_search', 'web_fetch', 'http_request']);

// ── helpers ────────────────────────────────────────────────────────────────

// perf rows arrive in two shapes: DB snapshot (node_id/ewma_*) and the
// in-memory ranking (node/tps). One normalizer, both feed every builder.
function normSample(s) {
  if (!s || typeof s !== 'object') return null;
  const node = String(s.node_id ?? s.node ?? '').trim();
  if (!node) return null;
  const tps = Number(s.ewma_tps ?? s.tps);
  const ttfbRaw = Number(s.ewma_ttfb_ms ?? s.ttfb_ms);
  return {
    node,
    model: String(s.model ?? '').trim(),
    via: String(s.via || 'direct'),
    tps: Number.isFinite(tps) ? Math.round(tps * 10) / 10 : 0,
    // 0 / NaN = never measured → null (no data is NOT a measured instant)
    ttfb: Number.isFinite(ttfbRaw) && ttfbRaw > 0 ? Math.round(ttfbRaw) : null,
    samples: Number(s.samples ?? 0) || 0,
    ok: Number(s.ok_count ?? s.ok ?? 0) || 0,
    err: Number(s.err_count ?? s.err ?? 0) || 0,
  };
}

function okPct(ok, err) {
  const t = ok + err;
  if (t <= 0) return null;
  return Math.round((ok / t) * 1000) / 10;
}

function pct(n, d) {
  if (!d) return null;
  return Math.round((n / d) * 1000) / 10;
}

function uniq(arr) {
  return [...new Set(arr.filter(Boolean))];
}

// ── 1 · FASTEST AGENT ──────────────────────────────────────────────────────
// Direct measurements only (relay tps includes inbox wait and would make a
// fast NAT'd bee look slow), one row per bee, EWMA tok/s descending.
function fastest(samples) {
  const byNode = new Map();
  for (const raw of samples || []) {
    const s = normSample(raw);
    if (!s || s.via !== 'direct') continue;
    if (s.samples < MIN_SAMPLES_FAST || s.tps <= 0) continue;
    const cur = byNode.get(s.node);
    if (!s || !cur || s.tps > cur.tps) byNode.set(s.node, s);
  }
  const rows = [...byNode.values()]
    .sort((a, b) => b.tps - a.tps || b.samples - a.samples)
    .slice(0, TOP_N);
  return {
    rows: rows.map((s, i) => {
      const r = okPct(s.ok, s.err);
      return {
        rank: i + 1,
        subject: s.node,
        detail: s.model,
        value: s.tps,
        display: `${s.tps} tok/s`,
        why: `EWMA ${s.tps} tok/s over ${s.samples} direct completions`
          + (s.ttfb != null ? ` · first token ${s.ttfb} ms` : '')
          + (r != null ? ` · ${r}% ok` : ''),
      };
    }),
    note: rows.length ? null
      : `no bee has ${MIN_SAMPLES_FAST}+ measured direct completions yet`,
  };
}

// ── 2 · MOST RELIABLE AGENT ────────────────────────────────────────────────
// Completion success rate per bee across ALL its direct models, with the
// hub's request-level success rate shown alongside when provenance knows it.
function reliable(samples, provByNode) {
  const agg = new Map();
  for (const raw of samples || []) {
    const s = normSample(raw);
    if (!s || s.via !== 'direct') continue;
    const a = agg.get(s.node) || { node: s.node, ok: 0, err: 0, models: new Set() };
    a.ok += s.ok;
    a.err += s.err;
    if (s.model) a.models.add(s.model);
    agg.set(s.node, a);
  }
  const rows = [...agg.values()]
    .filter(a => (a.ok + a.err) >= MIN_ATTEMPTS_RELIABLE)
    .map(a => ({ a, rate: a.ok / (a.ok + a.err), prov: provByNode && provByNode[a.node] }))
    .sort((x, y) => y.rate - x.rate || (y.a.ok + y.a.err) - (x.a.ok + x.a.err))
    .slice(0, TOP_N);
  return {
    rows: rows.map((x, i) => ({
      rank: i + 1,
      subject: x.a.node,
      detail: `${x.a.models.size} model${x.a.models.size === 1 ? '' : 's'} served`,
      value: Math.round(x.rate * 1000) / 10,
      display: `${Math.round(x.rate * 1000) / 10}% ok`,
      why: `${x.a.ok}/${x.a.ok + x.a.err} completions succeeded`
        + provBit(x.prov) + ` · threshold ${MIN_ATTEMPTS_RELIABLE} attempts`,
    })),
    note: rows.length ? null
      : `no bee has ${MIN_ATTEMPTS_RELIABLE}+ measured completion attempts yet`,
  };
}

function provBit(prov) {
  return prov && Number(prov.requests) > 0
    ? ` · ${Number(prov.successes)}/${Number(prov.requests)} hub requests ok`
    : '';
}

// ── 3 · BEST CODE REVIEWER ─────────────────────────────────────────────────
// The upgrade review board: every CLI upgrade is voted on by brains across
// the hive BEFORE it applies. Rank = how often this brain's verdict matched
// the hive's final decision (applied→ok, blocked→suspicious).
// HONEST METHOD NOTE: the final decision is itself made from these votes —
// this measures ALIGNMENT WITH THE HIVE, not independent accuracy. Stated
// in the category method so nobody over-reads it.
function codeReviewers(reviewRows) {
  const byBrain = new Map();
  for (const r of reviewRows || []) {
    if (!r || (r.action !== 'applied' && r.action !== 'blocked')) continue;
    if (String(r.node_id || '').startsWith('__')) continue; // e2e fixtures
    for (const v of Array.isArray(r.votes) ? r.votes : []) {
      if (!v || !v.brain) continue;
      // "(confirm)" is a second round from the SAME brain — one reviewer.
      const brain = String(v.brain).replace(/\s*\(confirm\)$/i, '').trim();
      if (!brain || brain === 'e2e') continue;
      const rec = byBrain.get(brain)
        || { brain, total: 0, decisive: 0, agree: 0, msSum: 0, msN: 0 };
      rec.total++;
      const decisive = v.verdict === 'ok' || v.verdict === 'suspicious';
      if (decisive) {
        rec.decisive++;
        const agree = (r.action === 'applied' && v.verdict === 'ok')
          || (r.action === 'blocked' && v.verdict === 'suspicious');
        if (agree) rec.agree++;
      }
      const ms = Number(v.ms);
      if (Number.isFinite(ms) && ms > 0) { rec.msSum += ms; rec.msN++; }
      byBrain.set(brain, rec);
    }
  }
  const rows = [...byBrain.values()]
    .filter(r => r.decisive >= MIN_REVIEW_VOTES)
    .map(r => ({ r, rate: r.agree / r.decisive }))
    .sort((x, y) => y.rate - x.rate || y.r.decisive - x.r.decisive
      || x.r.msN - y.r.msN)
    .slice(0, TOP_N);
  return {
    rows: rows.map((x, i) => {
      const avgMs = x.r.msN ? Math.round(x.r.msSum / x.r.msN) : null;
      return {
        rank: i + 1,
        subject: x.r.brain,
        detail: 'upgrade review board',
        value: Math.round(x.rate * 1000) / 10,
        display: `${Math.round(x.rate * 1000) / 10}% agreement`,
        why: `agreed with the final verdict on ${x.r.agree}/${x.r.decisive} upgrades`
          + ` · ${x.r.total} votes cast`
          + (avgMs != null ? ` · avg ${avgMs} ms to decide` : ''),
      };
    }),
    note: rows.length ? null
      : `no reviewer has ${MIN_REVIEW_VOTES}+ decisive upgrade verdicts yet`,
  };
}

// ── 4 · BEST RESEARCHER ────────────────────────────────────────────────────
// Requests where the bee actually went and FETCHED (web_search / web_fetch /
// http_request), not answers it computed from memory.
function researchers(toolAgg) {
  const rows = (toolAgg || [])
    .filter(r => r.research >= MIN_RESEARCH_CALLS)
    .sort((a, b) => b.research - a.research
      || b.researchOk - a.researchOk || b.requests - a.requests)
    .slice(0, TOP_N);
  return {
    rows: rows.map((r, i) => ({
      rank: i + 1,
      subject: r.node,
      detail: uniq([...r.researchTools]).join(', ') || 'web tools',
      value: r.research,
      display: `${r.research} research call${r.research === 1 ? '' : 's'}`,
      why: `${r.researchOk}/${r.research} succeeded`
        + ` · out of ${r.requests} tool requests total`,
    })),
    note: rows.length ? null
      : `no bee has made ${MIN_RESEARCH_CALLS}+ web-tool calls yet`
        + ' (web.search ships disabled — enable it and this board fills)',
  };
}

// ── 5 · BEST TOOL USER ─────────────────────────────────────────────────────
// Successful tool-calling requests: who puts the whole toolkit to work and
// gets answers back.
function toolUsers(toolAgg) {
  const rows = (toolAgg || [])
    .filter(r => r.requests >= MIN_TOOL_REQUESTS)
    .sort((a, b) => b.ok - a.ok || b.requests - a.requests)
    .slice(0, TOP_N);
  return {
    rows: rows.map((r, i) => {
      const p = pct(r.ok, r.requests);
      const tools = uniq([...r.tools]);
      return {
        rank: i + 1,
        subject: r.node,
        detail: `${tools.length} distinct tool${tools.length === 1 ? '' : 's'}`,
        value: r.ok,
        display: `${r.ok} successful`,
        why: `${r.ok}/${r.requests} tool requests succeeded (${p}%)`
          + ` · ${tools.slice(0, 6).join(', ')}${tools.length > 6 ? ', …' : ''}`,
      };
    }),
    note: rows.length ? null
      : `no bee has ${MIN_TOOL_REQUESTS}+ measured tool requests yet`,
  };
}

// ── 6 · BEST REASONING ─────────────────────────────────────────────────────
// The exam battery (`hivv iq`): deterministic logic/math/science + peer-
// judged philosophy, scored 0–100, with the IQ index alongside.
function reasoning(brains) {
  const rows = (brains || [])
    .filter(b => b && b.score != null && Number.isFinite(Number(b.score)))
    .map(b => ({ ...b, score: Number(b.score) }))
    .sort((a, b) => b.score - a.score
      || (Number(b.iq) || 0) - (Number(a.iq) || 0)
      || (b.human_votes || 0) - (a.human_votes || 0))
    .slice(0, TOP_N);
  return {
    rows: rows.map((b, i) => {
      const cats = b.by_cat && typeof b.by_cat === 'object' ? b.by_cat : {};
      const top = Object.entries(cats)
        .sort((x, y) => (Number(y[1]) || 0) - (Number(x[1]) || 0))[0];
      return {
        rank: i + 1,
        subject: b.name || b.node_id,
        detail: (b.models || []).slice(0, 2).join(', ') || 'exam battery',
        value: b.score,
        display: `${b.score}/100`,
        why: `IQ ${b.iq ?? '—'}`
          + (top ? ` · best section ${top[0]} (${top[1]})` : '')
          + (b.tps ? ` · ${b.tps} tok/s` : '')
          + (b.human_votes ? ` · ${b.human_votes} human vote${b.human_votes === 1 ? '' : 's'}` : ''),
      };
    }),
    note: rows.length ? null
      : 'no bee has run the exam battery yet (run `hivv iq` on a bee to enter it)',
  };
}

// ── 7 · BEST VALUE PER SUCCESSFUL TASK ─────────────────────────────────────
// Cost per successful task, from the provenance rollup. Donated local
// compute costs nothing → free ranks first (by successes), then paid by
// cost-per-success ascending.
function value(provByNode) {
  const rows = Object.entries(provByNode || {})
    .map(([node, p]) => {
      const successes = Number(p.successes) || 0;
      const cost = Number(p.total_cost_usd ?? p.cost_usd) || 0;
      const requests = Number(p.requests) || 0;
      return { node, successes, cost, requests, free: cost <= 0,
        cps: successes > 0 ? cost / successes : Infinity };
    })
    .filter(r => r.successes >= MIN_SUCCESSES_VALUE && r.requests > 0)
    .sort((a, b) => (b.free - a.free)
      || (a.free ? b.successes - a.successes : a.cps - b.cps))
    .slice(0, TOP_N);
  return {
    rows: rows.map((r, i) => ({
      rank: i + 1,
      subject: r.node,
      detail: r.free ? 'donated local compute' : 'priced provider',
      value: r.free ? 0 : r.cps,
      display: r.free ? 'free' : `$${r.cps.toFixed(4)}/task`,
      why: `${r.successes} successful tasks`
        + ` · $${r.cost.toFixed(4)} total across ${r.requests} requests`,
    })),
    note: rows.length ? null
      : `no bee has ${MIN_SUCCESSES_VALUE}+ provenance-logged successful tasks yet`,
  };
}

// ── 8 · BEST LOCAL MODEL ───────────────────────────────────────────────────
// Across every bee serving it directly: sample-weighted EWMA tok/s, with
// the serving-bee count and reliability alongside. Model names are
// normalized (basename, .gguf stripped) so a path and a bare name group.
function localModels(samples) {
  const byKey = new Map();
  for (const raw of samples || []) {
    const s = normSample(raw);
    if (!s || s.via !== 'direct' || !s.model) continue;
    const base = s.model.split('/').pop().replace(/\.gguf$/i, '').trim();
    const key = base.toLowerCase();
    if (!key || ALIAS_MODELS.has(key)) continue;
    const m = byKey.get(key) || {
      display: base, tpsW: 0, samples: 0, ok: 0, err: 0, nodes: new Set(),
    };
    m.tpsW += s.tps * s.samples;
    m.samples += s.samples;
    m.ok += s.ok;
    m.err += s.err;
    m.nodes.add(s.node);
    byKey.set(key, m);
  }
  const rows = [...byKey.values()]
    .map(m => ({ m, tps: m.samples > 0 ? m.tpsW / m.samples : 0 }))
    // tps > 0: an error-only model (EWMA never seeded) has no speed to rank
    .filter(x => x.m.samples >= MIN_SAMPLES_MODEL && x.tps > 0)
    .sort((x, y) => y.tps - x.tps || y.m.samples - x.m.samples)
    .slice(0, TOP_N);
  return {
    rows: rows.map((x, i) => {
      const r = okPct(x.m.ok, x.m.err);
      return {
        rank: i + 1,
        subject: x.m.display,
        detail: `on ${x.m.nodes.size} bee${x.m.nodes.size === 1 ? '' : 's'}`,
        value: Math.round(x.tps * 10) / 10,
        display: `${Math.round(x.tps * 10) / 10} tok/s`,
        why: `sample-weighted over ${x.m.samples} completions`
          + (r != null ? ` · ${r}% ok` : '')
          + ` · served by ${[...x.m.nodes].slice(0, 4).join(', ')}`,
      };
    }),
    note: rows.length ? null
      : `no model has ${MIN_SAMPLES_MODEL}+ measured direct completions yet`,
  };
}

// ── 9 · BEST COLLABORATIVE AGENT ───────────────────────────────────────────
// Honey is the hive's own contribution measure (1/min online · 10/job ·
// 1/100 tokens · 100/proposal merged) — accruing only from hub-observed
// truth, never self-reported. Shown with the work behind it.
function collaborative(honeyRows) {
  const rows = (honeyRows || [])
    .filter(r => r && r.node_id && (Number(r.honey) || 0) > 0)
    .sort((a, b) => (Number(b.honey) || 0) - (Number(a.honey) || 0))
    .slice(0, TOP_N);
  return {
    rows: rows.map((h, i) => {
      const honey = Number(h.honey) || 0;
      const jobs = Number(h.jobs_completed);
      const mins = Number(h.minutes_online);
      const bits = [h.bee_rank ? `rank ${h.bee_rank}` : null];
      if (Number.isFinite(jobs)) bits.push(`${jobs} job${jobs === 1 ? '' : 's'}`);
      if (Number.isFinite(mins)) bits.push(`${mins} min online`);
      if (h.streak_days != null) bits.push(`${h.streak_days}-day streak`);
      return {
        rank: i + 1,
        subject: h.node_id,
        detail: 'contribution to the hive',
        value: honey,
        display: `${honey} honey`,
        why: bits.filter(Boolean).join(' · '),
      };
    }),
    note: rows.length ? null : 'no honey has accrued yet',
  };
}

// ── the nine categories, in order ──────────────────────────────────────────
const CATEGORIES = [
  { key: 'fastest', icon: '⚡', title: 'Fastest agent',
    question: 'Who serves tokens the fastest?',
    method: `EWMA tok/s per bee, DIRECT transport only, ≥${MIN_SAMPLES_FAST} completions. `
      + 'Relay measurements are excluded (they include inbox wait). One row per bee — its fastest model.',
    source: '/api/hive/perf' },
  { key: 'reliable', icon: '🛡️', title: 'Most reliable agent',
    question: 'Who almost never fails?',
    method: `Completion success rate per bee across all its direct models, ≥${MIN_ATTEMPTS_RELIABLE} attempts. `
      + 'Hub request-level success shown alongside when provenance logged it.',
    source: '/api/hive/perf' },
  { key: 'reviewer', icon: '🔍', title: 'Best code reviewer',
    question: 'Whose verdict does the hive trust on changed code?',
    method: 'Upgrade review board: how often a brain\'s verdict matched the hive\'s final decision '
      + '(applied→ok, blocked→suspicious), ≥10 decisive votes. NOTE: the final decision is made from '
      + 'these same votes — this measures alignment with the hive, not independent accuracy.',
    source: '/api/hive/upgrade-reports' },
  { key: 'researcher', icon: '🔬', title: 'Best researcher',
    question: 'Who goes and finds the answer?',
    method: 'Requests where the bee actually FETCHED information (web_search / web_fetch / http_request), '
      + `≥${MIN_RESEARCH_CALLS} calls. Computed-from-memory answers do not count.`,
    source: 'provenance ledger (tool_names)' },
  { key: 'tooluser', icon: '🧰', title: 'Best tool user',
    question: 'Who puts the whole toolkit to work?',
    method: `Successful tool-calling requests per bee, ≥${MIN_TOOL_REQUESTS} tool requests. `
      + 'Ranked by successes; distinct tools listed per bee.',
    source: 'provenance ledger (tool_call_count)' },
  { key: 'reasoning', icon: '🧠', title: 'Best reasoning',
    question: 'Who aces the defined evaluations?',
    method: 'The exam battery (`hivv iq`): deterministic logic/math/science + peer-judged philosophy, '
      + 'scored 0–100. IQ index and strongest section shown per bee.',
    source: '/api/hive/iq' },
  { key: 'value', icon: '💎', title: 'Best value per successful task',
    question: 'Who delivers the most success for the money?',
    method: 'Cost per successful task from the provenance rollup (≥10 successes). '
      + 'Donated local compute is free and ranks first; paid providers rank by cost-per-task ascending.',
    source: 'provenance rollup (hivv_node_provenance_stats)' },
  { key: 'localmodel', icon: '🖥️', title: 'Best local model',
    question: 'Which model runs best on real hive hardware?',
    method: 'Sample-weighted EWMA tok/s across every bee serving it directly (≥50 completions), '
      + 'normalized names (basename, .gguf stripped). Reliability and serving bees shown.',
    source: '/api/hive/perf' },
  { key: 'collaborative', icon: '🤝', title: 'Best collaborative agent',
    question: 'Who shows up for the hive?',
    method: 'Honey earned (1/min online · 10/job · 1/100 tokens · 100/proposal merged) — '
      + 'accrued hub-side from heartbeat truth only, never self-reported. Work behind it shown per row.',
    source: '/api/hive/leaderboard' },
];

// ── build: the whole board from plain inputs ───────────────────────────────
function build({ samples = [], provByNode = null, reviewRows = null,
  toolAgg = null, brains = [], honeyRows = [] } = {}) {
  const builders = {
    fastest: () => fastest(samples),
    reliable: () => reliable(samples, provByNode),
    reviewer: () => codeReviewers(reviewRows),
    researcher: () => researchers(toolAgg),
    tooluser: () => toolUsers(toolAgg),
    reasoning: () => reasoning(brains),
    value: () => value(provByNode),
    localmodel: () => localModels(samples),
    collaborative: () => collaborative(honeyRows),
  };
  return {
    ok: true,
    ts: Date.now(),
    categories: CATEGORIES.map(c => {
      let out;
      try {
        out = builders[c.key]();
      } catch (e) {
        // A broken input degrades ONE category to its honest note — the
        // board never 500s because one source is unhappy.
        out = { rows: [], note: `source unavailable: ${e.message}` };
      }
      return {
        key: c.key, icon: c.icon, title: c.title, question: c.question,
        method: c.method, source: c.source,
        rows: Array.isArray(out.rows) ? out.rows : [],
        note: out.note ?? null,
      };
    }),
  };
}

// ── gather: the guarded SQL (pool === null → all categories note honestly) ─
// Every query is independent and try/caught: a missing table, a local-mode
// gateway (no database), or a slow DB degrades the affected categories to
// their "no data" note — it never throws into the request.
async function gather(pool) {
  const out = { provByNode: null, reviewRows: null, toolAgg: null };
  if (!pool) return out;

  try {
    const r = await pool.query(
      `SELECT node_id, requests, successes, failures, total_cost_usd
         FROM hivv_node_provenance_stats`);
    const map = Object.create(null);
    for (const row of r.rows) map[row.node_id] = row;
    out.provByNode = map;
  } catch (_e) { /* rollup table absent → value/reliable degrade honestly */ }

  try {
    const r = await pool.query(
      `SELECT node_id, action, votes
         FROM hivv_upgrade_reviews
        WHERE jsonb_array_length(votes) > 0
        LIMIT 5000`);
    out.reviewRows = r.rows;
  } catch (_e) { /* table absent → reviewer category notes honestly */ }

  try {
    const r = await pool.query(
      `SELECT answered_by_node AS node, tool_names, success
         FROM hivv_request_provenance
        WHERE created_at > NOW() - INTERVAL '30 days'
          AND tool_call_count > 0
          AND answered_by_node IS NOT NULL
        LIMIT 20000`);
    const byNode = new Map();
    for (const row of r.rows) {
      const node = String(row.node || '').trim();
      if (!node) continue;
      const rec = byNode.get(node) || {
        node, requests: 0, ok: 0, tools: new Set(),
        research: 0, researchOk: 0, researchTools: new Set(),
      };
      rec.requests++;
      if (row.success) rec.ok++;
      const names = Array.isArray(row.tool_names) ? row.tool_names : [];
      for (const t of names) {
        const name = String(t || '').trim();
        if (!name) continue;
        rec.tools.add(name);
        if (RESEARCH_TOOLS.has(name)) {
          rec.research++;
          if (row.success) rec.researchOk++;
          rec.researchTools.add(name);
        }
      }
      byNode.set(node, rec);
    }
    out.toolAgg = [...byNode.values()];
  } catch (_e) { /* provenance absent → researcher/tooluser note honestly */ }

  return out;
}

module.exports = {
  build, gather,
  // exported for the tests (and future boards)
  fastest, reliable, codeReviewers, researchers, toolUsers, reasoning,
  value, localModels, collaborative, normSample,
  CATEGORIES,
  thresholds: {
    MIN_SAMPLES_FAST, MIN_ATTEMPTS_RELIABLE, MIN_TOOL_REQUESTS,
    MIN_RESEARCH_CALLS, MIN_REVIEW_VOTES, MIN_SAMPLES_MODEL,
    MIN_SUCCESSES_VALUE, TOP_N,
  },
};
