// api/lib/model-board.js — NINE HONEST RANKINGS OF MODELS.
//
// leaderboard.js ranks the hive's BEES (fastest agent, best researcher...).
// This ranks the MODELS they serve, from three measured sources:
//
//   hivv_eval_runs            — did the model answer CORRECTLY? (quality)
//   hivv_request_provenance   — did it answer at all, and at what cost?
//   hivv_model_perf           — how fast, on which hardware?      (speed)
//
// THE LAWS (the same spirit as leaderboard.js, plus two of its own):
//   1. Every category states its method; every row carries its evidence,
//      so a reader can study WHY a row won.
//   2. null = no data, never 0. An empty category carries a note saying
//      exactly what is missing and what would fill it.
//   3. ANTI-FLUKE BY CONSTRUCTION: quality ranks on the WILSON LOWER
//      BOUND of the pooled pass rate, not the raw rate. 2/2 (bound 0.34)
//      can never outrank 40/45 (bound 0.77) — uncertainty is part of the
//      score instead of a threshold bolted on afterwards. The raw rate is
//   4. SPEC HONESTY: every row lists the suites it was measured under and
//      how many DISTINCT suite_hash values that is. A suite that changed
//      spec mid-board is flagged, never blended silently.
//   5. No Math.random, no typed numbers — everything is computed from
//      measured inputs the hub already keeps.
//
// Why a second array instead of extending leaderboard's nine: a test pins
// those nine keys in order (the bee board's contract), and a reader looking
// for 'who is fastest' should not have to scroll past model quality to
// find it. Same payload, two boards, one page.

const evalRuns = require('./eval-runs');
const leaderboard = require('./leaderboard');

// ── thresholds (the anti-fluke law, applied per board) ─────────────────────
const MIN_EVAL_CASES = 6;      // pooled cases before a model ranks on quality
const MIN_EVAL_RUNS = 1;       // one honest run is evidence; Wilson handles depth
const MIN_PROVIDER_ATTEMPTS = 50;  // before 'reliable provider' counts
const MIN_SPEED_SAMPLES = 50;  // before a local model's tok/s counts

// Transport aliases that ride in the model column — not models. Same set
// leaderboard.js refuses, so the two boards can never disagree about what
// counts as a model.
const ALIAS_MODELS = new Set([
  'local', 'auto', 'openai', 'unknown', 'none', 'relay', 'unpinned',
  'cloud', 'hub', 'default', '',
]);

// ── the statistic (law 3) ──────────────────────────────────────────────────
/**
 * Wilson score interval lower bound at 95% confidence.
 * Returns null when there is nothing to bound — null is not zero.
 */
function wilsonLower(pass, total) {
  const n = Number(total) || 0;
  if (n <= 0) return null;
  const p = (Number(pass) || 0) / n;
  const z = 1.96;
  const z2 = z * z;
  const term = (p * (1 - p)) / n + z2 / (4 * n * n);
  const lower = (p + z2 / (2 * n) - z * Math.sqrt(term)) / (1 + z2 / n);
  if (!Number.isFinite(lower)) return null;
  return Math.max(0, Math.min(1, lower));
}

// ── name normalisation (shared with leaderboard.localModels) ───────────────
// Two jobs: recover a model from a receipt ('bee/model (direct)') and
// collapse 'path/to/x.gguf' and 'x' into one key. A path and a bare name
// are the same model; a node name is not part of it.
function modelOf(subject) {
  let s = String(subject == null ? '' : subject).trim();
  if (!s) return null;
  let fromReceipt = false;
  const paren = s.indexOf(' (');
  if (paren !== -1 && s.charAt(s.length - 1) === ')') {
    s = s.slice(0, paren).trim();
    fromReceipt = true;
  }
  // A receipt is 'node/model'; drop the node. A bare pin keeps going.
  if (fromReceipt) {
    const sl = s.indexOf('/');
    if (sl !== -1) s = s.slice(sl + 1).trim();
  }
  const sl2 = s.lastIndexOf('/');
  if (sl2 !== -1) s = s.slice(sl2 + 1).trim();
  s = s.replace(/\.gguf$/i, '').trim();
  return s || null;
}

function keyOf(name) { return String(name || '').trim().toLowerCase(); }

// ── pool eval groups into per-model totals for a set of categories ─────────
// Input rows come from evalRuns.aggregate(): one row per (model, suite_hash)
// with pass/total ALREADY summed across runs. Pooling across suites inside a
// hash, two specs of the same suite stay visible instead of merging.
function poolQuality(groups, cats) {
  const byModel = new Map();
  for (const g of groups || []) {
    if (!g) continue;
    if (cats && cats.indexOf(g.category) === -1) continue;
    const full = modelOf(g.subject);
    if (!full) continue;
    const key = keyOf(full);
    if (ALIAS_MODELS.has(key)) continue;
    let a = byModel.get(key);
    if (!a) {
      a = { key: key, display: full, subjects: new Set(),
            pass: 0, total: 0, skipped: 0, runs: 0,
            msW: 0, msN: 0, suites: new Set(), specs: new Set(),
            suiteHashes: new Map(), contributors: 0, last: 0 };
      byModel.set(key, a);
    }
    a.subjects.add(g.subject);
    a.pass += Number(g.pass) || 0;
    a.total += Number(g.total) || 0;
    a.skipped += Number(g.skipped) || 0;
    a.runs += Number(g.runs) || 0;
    if (g.avg_ms != null && Number.isFinite(Number(g.avg_ms))) {
      const w = Number(g.runs) || 1;
      a.msW += Number(g.avg_ms) * w;
      a.msN += w;
    }
    if (g.suite) {
      a.suites.add(g.suite);
      const set = a.suiteHashes.get(g.suite) || new Set();
      if (g.suite_hash) set.add(g.suite_hash);
      a.suiteHashes.set(g.suite, set);
    }
    if (g.suite_hash) a.specs.add(g.suite_hash);
    a.contributors = Math.max(a.contributors, Number(g.contributors) || 0);
    const at = Number(g.last_at) || 0;
    if (at > a.last) a.last = at;
  }
  return byModel;
}

// Evidence line shared by every quality row: pooled rate, the bound that
// actually sorted it, depth, and the specs it came from (law 1 + law 4).
function qualityWhy(a) {
  const ran = a.total - a.skipped;
  const rate = ran > 0 ? a.pass / ran : null;
  const bound = wilsonLower(a.pass, ran);
  const parts = [];
  parts.push(a.pass + '/' + ran + ' cases');
  if (bound != null) parts.push('wilson ' + Math.round(bound * 1000) / 10 + '%');
  parts.push(a.runs + ' run' + (a.runs === 1 ? '' : 's'));
  parts.push(a.suites.size + ' suite' + (a.suites.size === 1 ? '' : 's'));
  if (a.msN) parts.push(Math.round(a.msW / a.msN) + ' ms avg');
  if (a.contributors > 1) parts.push(a.contributors + ' contributors');
  // Law 4: a suite that moved spec under this name is flagged, not blended.
  let drift = null;
  for (const [suite, hashes] of a.suiteHashes) {
    if (hashes.size > 1) { drift = suite; break; }
  }
  if (drift) parts.push('SPEC CHANGED for ' + drift);
  return parts.join(' · ');
}

function qualitySort(list) {
  list.sort((a, b) =>
    ((b.bound == null ? -1 : b.bound) - (a.bound == null ? -1 : a.bound)) ||
    (b.total - a.total) ||
    (b.runs - a.runs) ||
    a.display.localeCompare(b.display));
  return list;
}

function toQualityRows(byModel) {
  const rows = [];
  for (const a of byModel.values()) {
    const ran = a.total - a.skipped;
    if (a.runs < MIN_EVAL_RUNS || ran < MIN_EVAL_CASES) continue;
    const rate = ran > 0 ? a.pass / ran : null;
    if (rate == null) continue;
    rows.push({
      subject: a.display,
      detail: (a.subjects.size > 1)
        ? Array.from(a.subjects).slice(0, 2).join(' / ')
        : Array.from(a.suites).slice(0, 3).join(', '),
      value: Math.round(wilsonLower(a.pass, ran) * 1000) / 10,
      display: Math.round(rate * 1000) / 10 + '% pass',
      why: qualityWhy(a),
      bound: wilsonLower(a.pass, ran),
      total: a.total,
      runs: a.runs,
      rate: rate,
      _a: a,
    });
  }
  return qualitySort(rows).map((r, i) => {
    r.rank = i + 1;
    delete r.bound;
    delete r._a;
    return r;
  });
}

function emptyNote(what, hint) {
  return 'no model has ' + MIN_EVAL_CASES + '+ measured cases in ' + what
    + ' yet — ' + hint;
}

// ── the categories ─────────────────────────────────────────────────────────
// Every method string is single-line-concatenated on purpose: a method that
// reads as one sentence is a method a reader will actually read.
const CATEGORIES = [
  { key: 'm_reasoning', icon: '\ud83e\udde0', title: 'Best reasoning model',
    question: 'Which model actually gets the answers right?',
    method: 'Pooled eval pass rate across the knowledge, math, reasoning and '
      + 'canary suites, ranked by the WILSON LOWER BOUND of that rate so a '
      + 'lucky short run cannot top a well-evidenced one. The raw pass rate '
      + 'is printed beside it; both come from hivv_eval_runs.',
    source: '/api/eval/board (hivv_eval_runs)',
    cats: ['knowledge', 'math', 'reasoning', 'canaries'],
    what: 'knowledge/math/reasoning' },
  { key: 'm_coding', icon: '\ud83d\udcbb', title: 'Best coding model',
    question: 'Which model writes code that behaves?',
    method: 'Pooled eval pass rate over the coding and json-output suites '
      + '(language semantics, output prediction, structured documents), '
      + 'ranked by Wilson lower bound. Deterministic graders only — no model '
      + 'judges a model here.',
    source: '/api/eval/board (hivv_eval_runs)',
    cats: ['coding', 'json'],
    what: 'coding/json' },
  { key: 'm_multilingual', icon: '\ud83c\udf10', title: 'Best multilingual model',
    question: 'Which model carries meaning across languages?',
    method: 'Pooled eval pass rate over the multilingual translation suite — '
      + 'exact-word checks where the answer is unambiguous, regex where '
      + 'scripts vary (Urdu, Japanese, Bangla) — ranked by Wilson lower bound.',
    source: '/api/eval/board (hivv_eval_runs)',
    cats: ['multilingual'],
    what: 'multilingual' },
  { key: 'm_instruction', icon: '\ud83d\udcdd', title: 'Best instruction follower',
    question: 'Which model does exactly what it was asked to do?',
    method: 'Pooled eval pass rate over the instruction-following, '
      + 'tool-calling and summarization suites — exact text, exact casing, '
      + 'exact counts, real tool use — ranked by Wilson lower bound.',
    source: '/api/eval/board (hivv_eval_runs)',
    cats: ['instruction', 'tools', 'summary'],
    what: 'instruction/tools/summary' },
  { key: 'm_overall', icon: '\u2b50', title: 'Best model overall',
    question: 'Across everything the hive has measured, who is best?',
    method: 'Pooled eval pass rate across EVERY recorded suite category, '
      + 'ranked by Wilson lower bound. A model is only listed with '
      + MIN_EVAL_CASES + '+ pooled cases, and its row names every suite it '
      + 'was measured under.',
    source: '/api/eval/board (hivv_eval_runs)',
    cats: null,   // null = every category, including unlabelled runs
    what: 'any suite' },
  { key: 'm_free', icon: '\ud83e\udd1f', title: 'Best free model',
    question: 'What is the best model that costs nothing?',
    method: 'Models whose serving cost is a MEASURED zero (donated local '
      + 'compute or a zero-priced provider), ranked by Wilson-bounded eval '
      + 'pass rate. Unknown cost is NOT free — a model with no cost data is '
      + 'excluded rather than assumed complimentary.',
    source: '/api/eval/board + /api/provenance (by-model)',
    freeOnly: true,
    what: 'free models with eval data' },
  { key: 'm_dollar', icon: '\ud83d\udcb0', title: 'Best model per dollar',
    question: 'Where does a dollar buy the most correct answers?',
    method: 'Eval pass rate divided by serving cost per 1K requests '
      + '(provenance, 30d). Free and donated models rank first by pass rate, '
      + 'consistent with the bee board value law; paid models follow by '
      + 'quality-per-dollar. Models with no cost measurement are excluded — '
      + 'unknown is not zero.',
    source: '/api/eval/board + /api/provenance (by-model)',
    what: 'models with both eval and cost data' },
  { key: 'm_reliable', icon: '\ud83d\udee1\ufe0f', title: 'Most reliable provider',
    question: 'Which provider almost never fails?',
    method: 'Request-level success rate per provider from the provenance '
      + 'ledger over 30 days, needing ' + MIN_PROVIDER_ATTEMPTS + '+ attempts '
      + 'before a provider counts — a provider that answered twice and '
      + 'succeeded twice is not reliable, it is untested.',
    source: '/api/provenance (hivv_request_provenance)',
    what: 'providers with ' + MIN_PROVIDER_ATTEMPTS + '+ attempts' },
  { key: 'm_small', icon: '\ud83d\udda5\ufe0f', title: 'Best on modest hardware',
    question: 'Which model is worth running on a small computer?',
    method: 'Models a bee actually serves directly (hivv_model_perf, direct '
      + 'transport only, ' + MIN_SPEED_SAMPLES + '+ completions) that ALSO '
      + 'carry eval quality — ranked by Wilson-bounded pass rate, with the '
      + 'measured tok/s alongside. Local and fast but wrong loses to local '
      + 'and right.',
    source: '/api/eval/board + /api/hive/perf',
    what: 'locally served models with eval data' },
];

// ── builders that need cost / provider / speed inputs ──────────────────────

function provIndex(provByModel) {
  const m = new Map();
  for (const row of provByModel || []) {
    const full = modelOf(row.model);
    if (!full) continue;
    const key = keyOf(full);
    if (ALIAS_MODELS.has(key)) continue;
    const prev = m.get(key);
    const req = Number(row.requests) || 0;
    const cost = Number(row.cost_usd) || 0;
    if (!prev) {
      m.set(key, { requests: req, cost: cost,
                   successes: Number(row.successes) || 0 });
    } else {
      prev.requests += req;
      prev.cost += cost;
      prev.successes += Number(row.successes) || 0;
    }
  }
  return m;
}

function localSpeed(samples) {
  const byKey = new Map();
  for (const raw of samples || []) {
    const s = leaderboard.normSample(raw);
    if (!s || s.via !== 'direct' || !s.model) continue;
    const full = modelOf(s.model);
    if (!full) continue;
    const key = keyOf(full);
    if (ALIAS_MODELS.has(key)) continue;
    let m = byKey.get(key);
    if (!m) { m = { tpsW: 0, samples: 0, ok: 0, err: 0, display: full };
               byKey.set(key, m); }
    m.tpsW += s.tps * s.samples;
    m.samples += s.samples;
    m.ok += s.ok;
    m.err += s.err;
  }
  return byKey;
}

// ── build: the whole model board from plain inputs ─────────────────────────
function build(data) {
  const d = data || {};
  const groups = d.evalGroups || [];
  const prov = provIndex(d.provByModel);
  const speed = localSpeed(d.samples);
  const providers = d.provByProvider || null;
  const hint = 'run `hivv eval run --report` on a bee, or POST /api/eval/runs';

  const builders = {
    m_reasoning: () => qualityBoard(groups, CATEGORIES[0].cats, hint),
    m_coding: () => qualityBoard(groups, CATEGORIES[1].cats, hint),
    m_multilingual: () => qualityBoard(groups, CATEGORIES[2].cats, hint),
    m_instruction: () => qualityBoard(groups, CATEGORIES[3].cats, hint),
    m_overall: () => qualityBoard(groups, null, hint),
    m_free: () => freeBoard(groups, prov, speed, hint),
    m_dollar: () => dollarBoard(groups, prov, hint),
    m_reliable: () => providerBoard(providers),
    m_small: () => smallBoard(groups, speed, hint),
  };

  return {
    ok: true,
    ts: Date.now(),
    categories: CATEGORIES.map(c => {
      let out;
      try {
        out = builders[c.key]();
      } catch (e) {
        // One unhappy source degrades ONE category to its honest note —
        // the board never 500s because one table is missing.
        out = { rows: [], note: 'source unavailable: ' + e.message };
      }
      return {
        key: c.key, icon: c.icon, title: c.title, question: c.question,
        method: c.method, source: c.source,
        rows: Array.isArray(out.rows) ? out.rows : [],
        note: out.note == null ? null : out.note,
      };
    }),
  };
}

function qualityBoard(groups, cats, hint) {
  const rows = toQualityRows(poolQuality(groups, cats));
  const what = (CATEGORIES.find(c => c.cats === cats) || {}).what || 'this board';
  return {
    rows: rows.slice(0, leaderboard.thresholds.TOP_N),
    note: rows.length ? null : emptyNote(what, hint),
  };
}

function freeBoard(groups, prov, speed, hint) {
  const pooled = poolQuality(groups, null);
  const rows = [];
  for (const a of pooled.values()) {
    const ran = a.total - a.skipped;
    if (a.runs < MIN_EVAL_RUNS || ran < MIN_EVAL_CASES) continue;
    const p = prov.get(a.key);
    const local = speed.get(a.key);
    const measuredZero = p != null && p.requests > 0 && p.cost <= 0;
    const donated = !!local;   // a bee serving it IS donated compute
    if (!measuredZero && !donated) continue;   // unknown cost is not free
    const rate = a.pass / ran;
    rows.push({
      subject: a.display,
      detail: donated ? 'donated local compute' : 'zero-priced provider',
      value: Math.round(wilsonLower(a.pass, ran) * 1000) / 10,
      display: Math.round(rate * 1000) / 10 + '% pass',
      // A donated model may ALSO appear in paid provenance (the same name
      // served both ways) — quoting that cost beside 'free' reads as a
      // contradiction, so the free row cites the free evidence instead.
      why: qualityWhy(a) + (donated ? ''
            : (p ? ' \u00b7 $' + p.cost.toFixed(4) + ' total' : '')),
      bound: wilsonLower(a.pass, ran), total: a.total, runs: a.runs,
    });
  }
  qualitySort(rows);
  const top = rows.slice(0, leaderboard.thresholds.TOP_N)
    .map((r, i) => { r.rank = i + 1; delete r.bound; return r; });
  return { rows: top,
           note: top.length ? null : emptyNote('free models', hint) };
}

function dollarBoard(groups, prov, hint) {
  const pooled = poolQuality(groups, null);
  const rows = [];
  for (const a of pooled.values()) {
    const ran = a.total - a.skipped;
    if (a.runs < MIN_EVAL_RUNS || ran < MIN_EVAL_CASES) continue;
    const p = prov.get(a.key);
    // Law 2: no cost measurement -> not ranked here at all. Guessing a
    // price would invent the very number the board exists to measure.
    if (!p || p.requests <= 0) continue;
    const rate = a.pass / ran;
    const costPer1k = (p.cost / p.requests) * 1000;
    const free = p.cost <= 0;
    const score = free ? Infinity : rate / costPer1k;
    rows.push({
      subject: a.display,
      detail: free ? 'free' : '$' + costPer1k.toFixed(3) + '/1K requests',
      value: free ? Math.round(rate * 1000) / 10
                  : Math.round(score * 1000) / 1000,
      display: free
        ? Math.round(rate * 1000) / 10 + '% pass \u00b7 free'
        : Math.round(rate * 1000) / 10 + '% pass \u00b7 $'
          + costPer1k.toFixed(3) + '/1K',
      why: qualityWhy(a) + ' \u00b7 cost measured over ' + p.requests
           + ' requests',
      free: free, score: score, total: a.total, runs: a.runs,
    });
  }
  rows.sort((a, b) =>
    ((b.free - a.free)) ||
    ((b.score === Infinity ? 1e9 : b.score) -
     (a.score === Infinity ? 1e9 : a.score)) ||
    (b.total - a.total));
  const top = rows.slice(0, leaderboard.thresholds.TOP_N)
    .map((r, i) => { r.rank = i + 1; delete r.free; delete r.score;
                     return r; });
  return { rows: top,
           note: top.length ? null
             : emptyNote('models with both eval and cost data', hint) };
}

function providerBoard(providers) {
  const rows = [];
  for (const p of providers || []) {
    const name = String(p.provider || '').trim();
    if (!name) continue;
    const attempts = (Number(p.successes) || 0) + (Number(p.failures) || 0);
    if (attempts < MIN_PROVIDER_ATTEMPTS) continue;
    const rate = (Number(p.successes) || 0) / attempts;
    rows.push({
      subject: name,
      detail: (Number(p.requests) || 0).toLocaleString('en-US') + ' requests',
      value: Math.round(rate * 1000) / 10,
      display: Math.round(rate * 1000) / 10 + '% ok',
      why: (Number(p.successes) || 0) + '/' + attempts + ' attempts succeeded'
           + (p.cost_usd != null
              ? ' \u00b7 $' + (Number(p.cost_usd) || 0).toFixed(4) + ' total'
              : ''),
      total: attempts, runs: 1,
    });
  }
  rows.sort((a, b) => (b.value - a.value) || (b.total - a.total));
  const top = rows.slice(0, leaderboard.thresholds.TOP_N)
    .map((r, i) => { r.rank = i + 1; return r; });
  return {
    rows: top,
    note: top.length ? null
      : 'no provider has ' + MIN_PROVIDER_ATTEMPTS + '+ attempts in the '
        + '30-day provenance window yet',
  };
}

function smallBoard(groups, speed, hint) {
  const pooled = poolQuality(groups, null);
  const rows = [];
  for (const a of pooled.values()) {
    const ran = a.total - a.skipped;
    if (a.runs < MIN_EVAL_RUNS || ran < MIN_EVAL_CASES) continue;
    const sp = speed.get(a.key);
    // Law 2: a model nobody's bee serves is NOT a small-computer model —
    // it just has eval data. Excluded with the note doing the explaining.
    if (!sp || sp.samples < MIN_SPEED_SAMPLES) continue;
    const rate = a.pass / ran;
    const tps = Math.round((sp.tpsW / sp.samples) * 10) / 10;
    const okPct = (sp.ok + sp.err) > 0
      ? Math.round((sp.ok / (sp.ok + sp.err)) * 1000) / 10 : null;
    rows.push({
      subject: a.display,
      detail: tps + ' tok/s local',
      value: Math.round(wilsonLower(a.pass, ran) * 1000) / 10,
      display: Math.round(rate * 1000) / 10 + '% pass \u00b7 ' + tps + ' t/s',
      why: qualityWhy(a) + ' \u00b7 ' + sp.samples + ' direct completions'
           + (okPct != null ? ' \u00b7 ' + okPct + '% ok' : ''),
      bound: wilsonLower(a.pass, ran), total: a.total, runs: a.runs,
    });
  }
  qualitySort(rows);
  const top = rows.slice(0, leaderboard.thresholds.TOP_N)
    .map((r, i) => { r.rank = i + 1; delete r.bound; return r; });
  return { rows: top,
           note: top.length ? null
             : emptyNote('locally served models', hint) };
}

// ── gather: the guarded SQL (pool === null → every category notes honestly) ─
// Each source is independent and try/caught: a missing table, local-mode
// (no database), or a slow DB degrades the affected categories to their
async function gather(pool) {
  const out = { evalGroups: [], provByModel: null, provByProvider: null };

  // The quality source. init(pool) is idempotent and keeps the ring, so
  // calling it here makes this module self-sufficient even if the eval
  // routes were never injected (a local gateway reading its own runs).
  try {
    evalRuns.init(pool);
    const agg = await evalRuns.aggregate({ days: 30, group_by: 'model' });
    if (agg && agg.ok) out.evalGroups = agg.groups || [];
  } catch (_e) { /* no runs yet → quality categories note honestly */ }

  if (!pool) return out;

  try {
    const r = await pool.query(
      'SELECT model, count(*)::int AS requests, ' +
      '       count(*) FILTER (WHERE success = TRUE)::int AS successes, ' +
      '       count(*) FILTER (WHERE success = FALSE)::int AS failures, ' +
      '       COALESCE(sum(cost_usd),0)::numeric AS cost_usd ' +
      '  FROM hivv_request_provenance ' +
      " WHERE created_at > NOW() - INTERVAL '30 days' " +
      '   AND model IS NOT NULL AND model <> ' + "''" +
      ' GROUP BY model LIMIT 500');
    out.provByModel = r.rows;
  } catch (_e) { /* provenance absent → free/dollar note honestly */ }

  try {
    const r = await pool.query(
      'SELECT provider, ' +
      '       count(*)::int AS requests, ' +
      '       count(*) FILTER (WHERE success = TRUE)::int AS successes, ' +
      '       count(*) FILTER (WHERE success = FALSE)::int AS failures, ' +
      '       COALESCE(sum(cost_usd),0)::numeric AS cost_usd ' +
      '  FROM hivv_request_provenance ' +
      " WHERE created_at > NOW() - INTERVAL '30 days' " +
      '   AND provider IS NOT NULL AND provider <> ' + "''" +
      ' GROUP BY provider LIMIT 200');
    out.provByProvider = r.rows;
  } catch (_e) { /* provider column absent → reliable notes honestly */ }

  return out;
}

module.exports = {
  build, gather, CATEGORIES, wilsonLower, modelOf, poolQuality,
  thresholds: { MIN_EVAL_CASES, MIN_EVAL_RUNS, MIN_PROVIDER_ATTEMPTS,
                MIN_SPEED_SAMPLES },
};
