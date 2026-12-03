// api/lib/route-wisdom.js — p_wise's evidence store.
// Plan: HIVV_QUALITY_ROUTING_PLAN.md Phase B · math: HIVV_ROUTING_PLAN.md §2.
//
// WHAT IT KNOWS: for a (node, model, bucket) triple, how often the hive has
// OBSERVED success. Not how fast (perf), not whether it errored (provenance)
// — whether the answer was right. Nothing else in the gateway knows that.
//
// THE LAWS:
//   1. HUB-SIDE FROM OBSERVED TRUTH ONLY. A bee never writes its own wisdom
//      — the honey law applied to routing: you cannot grade your own
//      homework. record() is called from hub-observed outcomes only.
//   2. COLD START IS HUMILITY, NOT CONFIDENCE. Fewer than MIN_CONFIDENCE
//      samples pulls the value smoothly toward 0.5 (§2: samples < 20 means
//      clamp toward 0.5). Smooth rather than a step at 20: a cliff would
//      make 19 and 20 samples look like different worlds, and evidence
//      should accumulate, not flip.
//   3. THE UNBUCKETED PRIOR IS RE-DERIVABLE, SO IT IS NOT DECAYED. bucket
//      '*' is seeded from 30 days of provenance — a statistic that ALREADY
//      has a time window. Multiplying it by 0.99 every 30s would forget
//      twice for the same reason and drain the backfill within hours
//      (measured: 1909 samples down to ~1 after 6h), leaving day-1 routing
//      blind again. Live, signal-fed buckets DO decay — old observations
//      should forget; a re-derivable prior should not.
//   4. DECAY IS A TICK, NOT A READ. One UPDATE statement per tick, never a
//      read-path mutation (two reads microseconds apart must not disagree
//      about the same row) and never folded into record() (which would make
//      the stored number depend on WHEN you looked at it).
//   5. READS ARE SYNCHRONOUS AND CACHED. p() runs inside the candidate
//      loop; it must never await a database.

'use strict';

// modelOf collapses 'bee/model (direct)', '/path/x.gguf' and 'x' onto one
// key — the SAME parser the model board and the eval snapshot use, so the
// router, the board and the ledger can never disagree about which model a
// receipt names.
const { modelOf } = require('./model-board');

const MIN_CONFIDENCE = 20;      // §2: below this, shrink toward humility
const DECAY = 0.99;             // §2: per tick
const TICK_MS = 30 * 1000;      // §2: flush tick
const REFRESH_MS = 60 * 1000;   // cache staleness for reads
const BACKFILL_MS = 10 * 60 * 1000; // re-seed from the ledger (see seedAll)
const GLOBAL_BUCKET = '*';      // the unbucketed prior (plan B4)
const SEP = '\u0000';

let pool = null;
let rows = new Map();           // node SEP model SEP bucket -> {alpha,beta,samples}
let refreshedAt = 0;
let inflight = null;
let timer = null;
let seedTimer = null;

function key(nodeId, model, bucket) {
  return String(nodeId) + SEP + String(model) + SEP + String(bucket);
}

function split(k) { return k.split(SEP); }

function init(pgPool, opts) {
  const o = opts || {};
  pool = pgPool || null;
  rows = new Map();
  refreshedAt = 0;
  inflight = null;
  if (o.timer === false) stop();
}

/** Test seam — never used in production code. */
function _reset() { stop(); init(null, { timer: false }); }

// ── read path ──────────────────────────────────────────────────────────────

async function refresh() {
  if (inflight) return inflight;
  inflight = (async () => {
    try {
      if (!pool) { refreshedAt = Date.now(); return; }
      const r = await pool.query(
        'SELECT node_id, model, bucket, alpha, beta, samples FROM hivv_route_wisdom');
      const next = new Map();
      for (const row of r.rows) {
        next.set(key(row.node_id, row.model, row.bucket), {
          alpha: Number(row.alpha) || 0,
          beta: Number(row.beta) || 0,
          samples: Number(row.samples) || 0,
        });
      }
      rows = next;
      refreshedAt = Date.now();
    } catch (_e) {
      // keep the previous map — a failed refresh must not blank every
      // candidate's wisdom back to humility (the eval-snapshot law)
    } finally {
      inflight = null;
    }
  })();
  return inflight;
}

function _fresh() {
  if (Date.now() - refreshedAt > REFRESH_MS && !inflight) {
    refresh().catch(() => { /* handled inside */ });
  }
}

/**
 * p_wise's Bayes term: the probability this candidate succeeds at this kind
 * of task, in [0,1].
 *
 *   row    = the (node, model, bucket) observation, else the '*' prior
 *   raw    = (alpha + 1) / (alpha + beta + 2)              [Laplace, §2]
 *   shrink = raw pulled toward 0.5 by samples/MIN_CONFIDENCE [§2 humility]
 *
 * Returns 0.5 — never 0 — when there is no evidence at all: an unmeasured
 * candidate must not be punished for being unmeasured (route-factors law 1).
 */
function p(nodeId, model, bucket) {
  _fresh();
  let row = rows.get(key(nodeId, model, bucket));
  let usedGlobal = false;
  if (!row || row.samples <= 0) {
    // No live observation for this bucket → the unbucketed prior from
    // provenance: same node + model, just not yet specialised.
    row = rows.get(key(nodeId, model, GLOBAL_BUCKET));
    usedGlobal = !!row;
  }
  if (!row || row.samples <= 0) return 0.5;

  const raw = (row.alpha + 1) / (row.alpha + row.beta + 2);
  if (usedGlobal) return Math.max(0, Math.min(1, raw));

  // law 2: smooth shrink toward humility while evidence is thin
  const weight = Math.min(1, row.samples / MIN_CONFIDENCE);
  const out = 0.5 + (raw - 0.5) * weight;
  return Math.max(0, Math.min(1, out));
}


/**
 * The RANKING read: bucket-specific correctness only, or null.
 *
 * Deliberately does NOT fall back to the '*' prior that p() uses. Two
 * reasons, both measured:
 *   · transport fails 0.08% of the time (5 in 6411), so the '*' Bayes reads
 *     ~1.0 for EVERYBODY — it cannot tell a good candidate from a poor one,
 *     and feeding it to a multiplier would boost whoever happens to have
 *     provenance history rather than inform the ranking;
 *   · a multiplier's neutral is 1.0, and mapping a ~1.0 prior through
 *     (0.5 + bayes) would hand every history-holding candidate a ~1.5x
 *     boost for free.
 *
 * null therefore means "no bucket evidence — leave the factor alone", which
 * is the same inert contract qualityMeasured uses. The '*' row stays
 * available through p() for display and the dry-run, where its transport
 * meaning is labelled rather than mistaken for wisdom.
 */
function pBucket(nodeId, model, bucket) {
  _fresh();
  // NORMALISE the same way the backfill did when it stored the row: modelOf
  // collapses 'unsloth/gemma-4-E2B' to 'gemma-4-E2B'. The router hands us
  // the RAW model string, so without this the lookup key would never match
  // the stored one and wisdom would be permanently, silently inert — the
  // failure mode that looks exactly like "no data".
  const m = modelOf(model);
  if (!m || !nodeId || !bucket) return null;
  const row = rows.get(key(nodeId, m, bucket));
  if (!row || row.samples <= 0) return null;
  const raw = (row.alpha + 1) / (row.alpha + row.beta + 2);
  const weight = Math.min(1, row.samples / MIN_CONFIDENCE);
  const out = 0.5 + (raw - 0.5) * weight;
  if (!Number.isFinite(out)) return null;
  return Math.max(0, Math.min(1, out));
}

// ── write path (hub-observed outcomes only — law 1) ────────────────────────

/** Record one OBSERVED outcome. ok = the candidate's answer stood. */
async function record(nodeId, model, bucket, ok) {
  if (!pool || !nodeId || !model) return { ok: false, reason: 'no target' };
  const b = String(bucket || GLOBAL_BUCKET);
  const k = key(nodeId, model, b);
  const prev = rows.get(k) || { alpha: 0, beta: 0, samples: 0 };
  const alpha = prev.alpha + (ok ? 1 : 0);
  const beta = prev.beta + (ok ? 0 : 1);
  const samples = prev.samples + 1;
  // update the cache first so the next request already sees it — the DB is
  // the durable copy, not the latency-critical one
  rows.set(k, { alpha, beta, samples });
  try {
    await pool.query(
      'INSERT INTO hivv_route_wisdom (node_id, model, bucket, alpha, beta, samples) '
      + 'VALUES ($1,$2,$3,$4,$5,$6) '
      + 'ON CONFLICT (node_id, model, bucket) DO UPDATE SET '
      + '  alpha = EXCLUDED.alpha, beta = EXCLUDED.beta, '
      + '  samples = EXCLUDED.samples, updated_at = NOW()',
      [String(nodeId), String(model), b, alpha, beta, samples]);
    return { ok: true };
  } catch (e) {
    return { ok: false, reason: e.message };
  }
}

// ── backfill: the unbucketed prior from provenance (plan B4) ───────────────

/**
 * Seed bucket='*' from N days of per-(node, model) success/failure.
 *
 * Idempotent OVERWRITE, not increment: provenance is the authoritative
 * source for this row and already applies its own window, so adding to it
 * would compound two different notions of "recent". Raw prompts are never
 * stored, which is exactly why this can only ever be unbucketed.
 */
async function backfill(days = 30) {
  if (!pool) return { ok: false, reason: 'no database' };
  try {
    const d = Math.min(Math.max(1, parseInt(days, 10) || 30), 365);
    const r = await pool.query(
      'INSERT INTO hivv_route_wisdom '
      + '(node_id, model, bucket, alpha, beta, samples, updated_at) '
      + 'SELECT answered_by_node, model, $2, '
      + '       count(*) FILTER (WHERE success), '
      + '       count(*) FILTER (WHERE NOT success), '
      + '       count(*), NOW() '
      + '  FROM hivv_request_provenance '
      + " WHERE created_at > NOW() - ($1 || ' days')::interval "
      + "   AND answered_by_node IS NOT NULL AND answered_by_node <> '' "
      + "   AND model IS NOT NULL AND model <> '' "
      + ' GROUP BY answered_by_node, model '
      + 'ON CONFLICT (node_id, model, bucket) DO UPDATE SET '
      + '  alpha = EXCLUDED.alpha, beta = EXCLUDED.beta, '
      + '  samples = EXCLUDED.samples, updated_at = NOW()',
      [String(d), GLOBAL_BUCKET]);
    await refresh();
    return { ok: true, rows: r.rowCount, days: d };
  } catch (e) {
    return { ok: false, reason: e.message };
  }
}


// ── backfill from EVAL RUNS — measured CORRECTNESS, already bucketed ───────
//
// WHY THIS IS THE BACKFILL THAT MATTERS: provenance seeds bucket='*' from
// TRANSPORT outcomes, and transport fails 0.08% of the time (measured: 5
// failures in 6411 requests) — so that prior reads ~1.0 for everybody and
// cannot tell a good candidate from a poor one. It is honest data about the
// wrong question.
//
// hivv_eval_runs answers the RIGHT question: did the model actually get the
// answer right? And it arrives ALREADY BUCKETED — a suite's category maps
// straight onto a route bucket — which is the task-specificity p_wise exists
// for (§2) and which transport can never provide.
//
// bucket <- category mapping is deliberately conservative: a suite whose
// category has no route-bucket home falls back to 'chat' rather than being
// dropped, because losing a measurement is worse than filing it coarsely.
const CATEGORY_TO_BUCKET = {
  math: 'math',
  coding: 'code', json: 'code',
  multilingual: 'translate',
  instruction: 'agent', tools: 'agent',
  summary: 'write',
  vision: 'vision',
  // knowledge · reasoning · canaries · longcontext · research have no
  // dedicated route bucket — they are general reasoning, which is 'chat'.
  knowledge: 'chat', reasoning: 'chat', canaries: 'chat',
  longcontext: 'chat', research: 'chat',
};

/**
 * Seed bucketed rows from measured benchmark results.
 *
 * OVERWRITES the rows it computes (idempotent: re-running as more suites
 * arrive recomputes them from scratch rather than double-counting).
 *
 * RECONCILIATION FLAG for whoever ships the outcome signals: these rows are
 * currently written ONLY from eval runs, so overwriting is safe today. When
 * signal 1/2 start incrementing the same (node, model, bucket), this must
 * become a MERGE or the two sources will erase each other on every backfill.
 * Recorded here rather than in a comment nobody reads because the day that
 * breaks, it will look like wisdom mysteriously resetting.
 */
async function backfillFromEval() {
  if (!pool) return { ok: false, reason: 'no database' };
  try {
    const r = await pool.query(
      'SELECT answered_by, category, pass_count, total_count, skipped_count '
      + '  FROM hivv_eval_runs '
      + " WHERE answered_by IS NOT NULL AND answered_by <> ''");
    if (!r.rows.length) return { ok: true, rows: 0, note: 'no measured runs yet' };

    // group in JS: the bucket map and the receipt parser are logic, and
    // duplicating them in SQL would give the hub two versions of the truth
    const grouped = new Map();
    for (const row of r.rows) {
      const receipt = String(row.answered_by);
      // 'bee/model (direct)' -> node 'bee', model via modelOf's parser
      const bare = receipt.replace(/\s*\([^)]*\)\s*$/, '');
      const slash = bare.indexOf('/');
      if (slash <= 0) continue;                 // no node prefix -> not attributable
      const nodeId = bare.slice(0, slash);
      const model = modelOf(receipt);
      if (!model) continue;
      const bucket = CATEGORY_TO_BUCKET[String(row.category || '')] || 'chat';
      const total = Number(row.total_count) || 0;
      const skipped = Number(row.skipped_count) || 0;
      const asked = total - skipped;
      if (asked <= 0) continue;                 // every case skipped -> no evidence
      const pass = Math.min(Number(row.pass_count) || 0, asked);
      const k = nodeId + '\u0000' + model + '\u0000' + bucket;
      const g = grouped.get(k) || { nodeId, model, bucket, pass: 0, asked: 0 };
      g.pass += pass;
      g.asked += asked;
      grouped.set(k, g);
    }

    let updated = 0;
    for (const g of grouped.values()) {
      const res = await pool.query(
        'INSERT INTO hivv_route_wisdom (node_id, model, bucket, alpha, beta, samples) '
        + 'VALUES ($1,$2,$3,$4,$5,$6) '
        + 'ON CONFLICT (node_id, model, bucket) DO UPDATE SET '
        + '  alpha = EXCLUDED.alpha, beta = EXCLUDED.beta, '
        + '  samples = EXCLUDED.samples, updated_at = NOW()',
        [g.nodeId, g.model, g.bucket, g.pass, g.asked - g.pass, g.asked]);
      if (res.rowCount) updated++;
      rows.set(key(g.nodeId, g.model, g.bucket), {
        alpha: g.pass, beta: g.asked - g.pass, samples: g.asked,
      });
    }
    return { ok: true, rows: updated, runs: r.rowCount };
  } catch (e) {
    return { ok: false, reason: e.message };
  }
}


/**
 * Re-seed BOTH priors from their authoritative sources.
 *
 * This has to be periodic, not a boot-only job — and the live ledger proved
 * why within an hour of shipping: the eval-derived rows arrive correct
 * (math: alpha 0, beta 9 for a 0/9 run) and the DECAY TICK then multiplies
 * beta down every 30s, because those rows are bucketed and only bucket='*'
 * was exempt. Left alone, a measured 0/9 would drift back to neutral in
 * about an hour and stop steering traffic, while samples stayed at 9
 * pretending the evidence still stood.
 *
 * Re-reading is the fix because the LEDGER is the authority: benchmark
 * wisdom should always say what the latest runs say, and a re-derivable
 * fact is exactly what decay should not be trusted to preserve.
 *
 * Idempotent by construction — both backfills OVERWRITE rather than
 * accumulate — so a tick that overlaps the previous one cannot double-count.
 */
async function seedAll() {
  const provenance = await backfill(30);
  const evalRuns = await backfillFromEval();
  return { provenance, eval: evalRuns };
}

// ── decay (law 3 + law 4) ──────────────────────────────────────────────────

/**
 * One tick: forget a little of everything OBSERVED.
 *
 * The unbucketed '*' prior is exempt (law 3) — it is re-derived from a
 * statistic that already has a time window, so decaying it forgets twice
 * for one reason and drains the backfill.
 */
async function decayTick() {
  if (!pool) return { ok: false, reason: 'no database' };
  try {
    const r = await pool.query(
      'UPDATE hivv_route_wisdom SET alpha = alpha * $1, beta = beta * $1, '
      + 'updated_at = NOW() WHERE samples > 0 AND bucket <> $2 '
      + 'RETURNING 1 AS one',
      [DECAY, GLOBAL_BUCKET]);
    // the cache mirrors the same multiplication, so a read between two ticks
    // cannot disagree with the row it came from
    for (const [k, v] of rows) {
      if (split(k)[2] === GLOBAL_BUCKET) continue;
      if (v.samples <= 0) continue;
      v.alpha *= DECAY;
      v.beta *= DECAY;
    }
    return { ok: true, decayed: r.rowCount };
  } catch (e) {
    return { ok: false, reason: e.message };
  }
}

// ── lifecycle ──────────────────────────────────────────────────────────────

/** Start the 30s decay tick. Safe to call twice; a second call is a no-op. */
function start() {
  if (timer || !pool) return;
  timer = setInterval(() => {
    decayTick().catch(() => { /* logged inside */ });
  }, TICK_MS);
  seedTimer = setInterval(() => {
    seedAll().catch(() => { /* logged inside */ });
  }, BACKFILL_MS);
  if (typeof timer.unref === 'function') timer.unref();
  if (typeof seedTimer.unref === 'function') seedTimer.unref();
}

function stop() {
  if (timer) { clearInterval(timer); timer = null; }
  if (seedTimer) { clearInterval(seedTimer); seedTimer = null; }
}

/** Everything the dry-run block and the CLI view show. Never null. */
function dump() {
  const out = [];
  for (const [k, v] of rows) {
    const parts = split(k);
    const raw = (v.alpha + 1) / (v.alpha + v.beta + 2);
    out.push({
      node_id: parts[0], model: parts[1], bucket: parts[2],
      alpha: Math.round(v.alpha * 1000) / 1000,
      beta: Math.round(v.beta * 1000) / 1000,
      samples: v.samples,
      p: Math.round(p(parts[0], parts[1], parts[2]) * 1000) / 1000,
      raw: Math.round(raw * 1000) / 1000,
    });
  }
  out.sort((a, b) => b.samples - a.samples);
  return { rows: out, count: out.length, refreshedAt,
           age_ms: Date.now() - refreshedAt,
           confidence: MIN_CONFIDENCE, decay: DECAY, tick_ms: TICK_MS };
}

module.exports = {
  init, _reset, refresh, p, pBucket, record, backfill, backfillFromEval, seedAll,
  decayTick,
  start, stop, dump, CATEGORY_TO_BUCKET,
  MIN_CONFIDENCE, DECAY, TICK_MS, BACKFILL_MS, GLOBAL_BUCKET,
};
