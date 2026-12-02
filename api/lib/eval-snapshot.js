// api/lib/eval-snapshot.js — the eval ledger as the ROUTER sees it.
//
// WHY A SNAPSHOT AND NOT A QUERY: routing is the hottest path in the gateway
// (every request walks every candidate). Waiting on hivv_eval_runs per
// request would put the database in that loop for a number that changes
// twice an hour. So the ledger is read ONCE into a map and served from
// memory for 60s, with a background refresh when it goes stale — the same
// shape perf.js uses to seed its EWMA.
//
// WHAT IT PRODUCES: model -> WILSON LOWER BOUND of its pooled eval pass
// rate, or null. Three laws it keeps so the router and /leaderboard/ can
// never disagree about what "measured quality" means:
//
//   1. THE SAME STATISTIC. The board ranks quality on the Wilson lower
//      bound (2/2 = 0.342 must never outrank 40/45 = 0.765). This module
//      calls model-board's own wilsonLower() — one implementation, not two.
//   2. THE SAME FLOOR. Below model-board's MIN_EVAL_CASES pooled cases the
//      model is ABSENT (null), never a low number: a 3-case run is noise
//      and noise must not move traffic.
//   3. POOLED, NOT AVERAGED. aggregate() returns one row per (model,
//      suite_hash); a model measured under three suites is summed to one
//      (pass, total) and bounded ONCE. Averaging per-suite bounds would let
//      a 2-case suite weigh like a 40-case one.
//
// ABSENT MEANS ABSENT: an unknown model, an unmeasured model and a model
// below the floor all read null, and route-factors turns null into "leave
// the prior alone". No data is never a zero here.

'use strict';

const evalRuns = require('./eval-runs');
const modelBoard = require('./model-board');

const TTL_MS = 60 * 1000;
const MIN_CASES = modelBoard.thresholds.MIN_EVAL_CASES;

let pool = null;
let byModel = new Map();     // model key (lower) -> Wilson bound in [0,1]
let refreshedAt = 0;
let inflight = null;         // one refresh at a time — no stampede

function init(pgPool) {
  pool = pgPool || null;
  byModel = new Map();
  refreshedAt = 0;
  inflight = null;
}

/** Test seam — never used in production code. */
function _reset() { init(null); }

/**
 * Rebuild the map from the ledger. Never throws: a missing table or a local
 * gateway leaves the previous map in place (and an empty one on first run),
 * which route-factors reads as "no evidence" — the inert case.
 */
async function refresh() {
  if (inflight) return inflight;
  inflight = (async () => {
    try {
      const agg = await evalRuns.aggregate({ days: 30, group_by: 'model' });
      if (agg && agg.ok) {
        const next = new Map();
        for (const g of agg.groups || []) {
          const key = modelBoard.modelOf(g.subject);
          if (!key) continue;
          const k = key.toLowerCase();
          const ran = (Number(g.total) || 0) - (Number(g.skipped) || 0);
          if (ran < MIN_CASES) continue;            // law 2: below the floor
          const bound = modelBoard.wilsonLower(Number(g.pass) || 0, ran);
          if (bound == null) continue;
          // law 3: pool across suites before bounding — one (pass, total)
          // per model, bounded once.
          const prev = next.get(k);
          if (prev) {
            prev.pass += Number(g.pass) || 0;
            prev.ran += ran;
          } else {
            next.set(k, { pass: Number(g.pass) || 0, ran, subjects: new Set() });
          }
          if (g.subject) next.get(k).subjects.add(String(g.subject));
        }
        const out = new Map();
        for (const [k, v] of next) {
          const b = modelBoard.wilsonLower(v.pass, v.ran);
          if (b != null) out.set(k, b);
        }
        byModel = out;
        refreshedAt = Date.now();
      }
    } catch (_e) {
      // keep whatever we had — a failed refresh must not blank the map and
      // silently demote every measured model back to its prior
    } finally {
      inflight = null;
    }
  })();
  return inflight;
}

/**
 * The Wilson lower bound for this model, or null when there is no evidence.
 *
 * Synchronous by design: route-factors runs inside the candidate loop and
 * must never await. A stale map triggers a background refresh — the current
 * request is served from the last good reading, which for a number that
 * moves twice an hour is both correct and free.
 */
function get(model) {
  const key = modelBoard.modelOf(model);
  if (!key) return null;
  if (Date.now() - refreshedAt > TTL_MS && !inflight) {
    refresh().catch(() => { /* already handled inside */ });
  }
  const v = byModel.get(key.toLowerCase());
  return v == null ? null : v;
}

/** What the map holds — for the dry-run block and tests. Never null. */
function dump() {
  const out = [];
  for (const [k, v] of byModel) out.push({ model: k, wilson: v });
  out.sort((a, b) => b.wilson - a.wilson);
  return { models: out, refreshedAt, age_ms: Date.now() - refreshedAt, ttl_ms: TTL_MS };
}

module.exports = { init, _reset, refresh, get, dump, TTL_MS, MIN_CASES };
