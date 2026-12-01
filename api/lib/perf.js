// api/lib/perf.js — measured model performance (EWMA) per node+model+transport.
// Plan: HIVV_PLAN.md #7 + HIVV_CAPABILITY_POLICY_PLAN.md §2 data honesty.
// The router records one sample per completion (tps + latency + ok/err); relay
// measurements are kept SEPARATE from direct ones — relay "tps" includes inbox
// queue + poll wait and would otherwise make fast-but-NAT'd bees look slow.
// Consumers (routing, CLI lottery, dashboard) prefer direct rows.

let pool = null;
let timer = null;
const ALPHA = 0.3;

// ── AGING — evidence is not a lifetime ledger ────────────────────────────────
//
// `ok`/`err` answer ONE question: *how has this pair done lately?* They are
// NOT the ledger — the ledger is `hivv_model_perf.ok_count/err_count`, which
// never decays and is what GUARD's `capability_mismatch` detector reads.
//
// Before this, they were lifetime totals, and a lifetime total never forgets.
// Measured live: yalla served 16 requests and was aborted by OUR OWN 15s cap
// 39 times — most of them back in September, on different hardware at a
// different IP. 16/(16+39) = 0.29 → reliability 0.31 → ranked 4th of 6 →
// the failover loop reached it only when everything above it had failed →
// it served nothing for nine days → the counters never moved → 0.29 forever.
// A bee that cannot be tried cannot improve the number that keeps it from
// being tried.
//
// So evidence AGES. Each new observation discounts everything remembered
// before it by 0.5^(Δt / half-life): a busy pair hears from itself every few
// seconds and keeps essentially its whole recent history, while a pair that
// has been silent for a week arrives with a clean slate. Discounting is
// SYMMETRIC (it scales ok and err together, so on its own it changes no
// ratio) — what changes the ratio is the NEW, one-sided sample landing on
// top of it. That is the whole mechanism: silence thins the old verdict,
// a fresh attempt rewrites it.
//
// The floor matters as much as the decay. Without it, aged evidence shrinks
// to nothing and a single failure reads as 0/(0+1) = 0 → the 0.25 floor → a
// one-sample lockout, which is the same bug wearing the opposite shoe. Below
// MIN_EVIDENCE we simply stop discounting: thin evidence stays put rather
// than evaporating into a verdict we cannot support.
const HALF_LIFE_MS = 2 * 60 * 60 * 1000;   // 2 hours of silence
const MIN_EVIDENCE = 2;                    // never discount below this

function _age(s, now) {
  if (!s.lastAt) { s.lastAt = now; return; }
  const dt = now - s.lastAt;
  s.lastAt = now;
  if (dt <= 0) return;
  if ((s.ok + s.err) <= MIN_EVIDENCE) return;   // floor — see above
  const f = Math.pow(0.5, dt / HALF_LIFE_MS);
  s.ok *= f;
  s.err *= f;
}

// key: `${node_id}::${model}::${via}` -> { tps, lat, samples, ok, err, dirty }
const mem = new Map();

function _key(nodeId, model, via) { return `${nodeId}::${model || 'unknown'}::${via || 'direct'}`; }

function record({ node, model, tps = 0, latencyMs = 0, ok = true, via = 'direct',
                  promptTps = 0, ttfbMs = 0, timeout = false,
                  promptTokens = 0, cachedTokens = 0, probe = false }) {
  if (!node) return;
  const k = _key(node, model, via);
  let s = mem.get(k);
  // f* = cumulative counters already flushed to DB (flush ships DELTAS, not totals).
  // dbOk/dbErr are the MONOTONIC half: `ok`/`err` are discounted by _age()
  // and would go backwards, and a negative delta in an ADDITIVE upsert would
  // quietly un-count history in the ledger.
  if (!s) {
    // cacheHit starts NULL, not 0: 0 means "measured as nothing cached" and
    // must not be confused with "never measured", because a NULL seeds the
    // first real sample directly while a 0 would EWMA up from nothing and
    // report a third of the truth for the first several requests.
    s = { tps: 0, lat: 0, ptps: 0, ttfb: 0, cacheHit: null, samples: 0, ok: 0, err: 0, to: 0,
          lastAt: Date.now(), dbOk: 0, dbErr: 0, dbTo: 0,
          dirty: 0, fSamples: 0, fOk: 0, fErr: 0, fTo: 0 };
    mem.set(k, s);
  }
  _age(s, Date.now());

  // ── PREFIX measurements — shared by real answers and warm-up probes ────────
  // Both measure the same hardware and the same cache; splitting them would
  // mean the adaptive timeout only ever learns about warmth from traffic that
  // is already warm.
  if (promptTokens > 0) {
    const hit = Math.min(1, Math.max(0, (Number(cachedTokens) || 0) / promptTokens));
    s.cacheHit = (s.cacheHit == null) ? hit : (1 - ALPHA) * s.cacheHit + ALPHA * hit;
  }
  // prompt_tps is a rate over the tokens llama.cpp ACTUALLY PROCESSED, so it
  // is comparable warm and cold — but only when it processed enough of them
  // for the ratio to mean anything (2 tokens in 76ms is noise, and it would
  // drag the budget's rate estimate around for no reason).
  // The size guard applies only when the caller TOLD us the size: an unknown
  // promptTokens means "trust the rate I am handing you", while a llama.cpp
  // response that processed 2 uncached tokens does not get to move the budget.
  const processed = promptTokens > 0 ? (promptTokens - (Number(cachedTokens) || 0)) : 32;
  if (promptTps > 0 && processed >= 32) {
    s.ptps = s.ptps > 0 ? (1 - ALPHA) * s.ptps + ALPHA * promptTps : promptTps;
  }

  if (probe) {
    // A warm-up is an OBSERVATION, not a delivery. It updates the prefix
    // measurements above and ages whatever evidence is already there — and
    // touches nothing else. Feeding ok/err would let a bee that answers
    // probes but fails real prompts look reliable; feeding latency would
    // price a 4-token generation against a real one.
    s.samples++;
    s.dirty++;
    return;
  }

  if (ok) {
    // seed on first SUCCESS (s.ok===0), not first sample — an earlier error
    // must not drag the EWMA toward 0 (0 tps / 0 ms would poison fast-mode routing)
    if (tps > 0) s.tps = s.ok === 0 ? tps : (1 - ALPHA) * s.tps + ALPHA * tps;
    s.lat = s.ok === 0 ? latencyMs : (1 - ALPHA) * s.lat + ALPHA * latencyMs;
    // TTFT (time to first token) — what the user actually waits on. latencyMs
    // is the WHOLE completion, so it always overstates the wait; routing's
    // latency factor prefers this whenever it exists.
    if (ttfbMs > 0) s.ttfb = s.ok === 0 ? ttfbMs : (1 - ALPHA) * s.ttfb + ALPHA * ttfbMs;
    s.ok++;
    s.dbOk++;
    s.toStreak = 0;   // one success ends the ladder — we learned its real rate
  } else {
    s.err++;
    s.dbErr++;
    // A TIMEOUT IS NOT A CRASH, and reporting the two as one number is how
    // yalla spent nine days looking "broken" when it was slow. It still
    // counts as NOT-DELIVERED (it goes to `err` — a bee that never finishes
    // is not reliable), but it is kept apart so the reason is readable:
    // "39 of 40 failures were our budget" and "39 of 40 were refusals" are
    // different diagnoses with different fixes, and only one of them is a
    // fix on the bee.
    //
    // Persisted as timeout_count (migration 047) so the diagnosis survives
    // the restart that would otherwise erase the only evidence of it.
    if (timeout) {
      s.to = (s.to || 0) + 1;
      s.dbTo = (s.dbTo || 0) + 1;
      // CONSECUTIVE timeouts since the last success — the rung counter for the
      // adaptive timeout's probe ladder. Deliberately NOT `timeout_count`:
      // that is a lifetime ledger (yalla carries 39 and always will), and a
      // lifetime count would pin a bee at the top rung forever.
      s.toStreak = (s.toStreak || 0) + 1;
      // "At least this long" is a real observation of latency, and it is the
      // only one a timeout ever produces. Feeding it in keeps the latency
      // factor honest about a pair that keeps exceeding the cap; a later
      // SUCCESS re-seeds the EWMA (s.ok === 0), so one bad attempt cannot
      // pin a bee's speed forever.
      if (latencyMs > 0) s.lat = s.lat > 0 ? (1 - ALPHA) * s.lat + ALPHA * latencyMs : latencyMs;
    }
  }
  s.samples++;
  s.dirty++;
}

// ── SCHEMA TIERS ─────────────────────────────────────────────────────────────
// Richest column set first; step down on a missing-column error and remember
// which one worked, so the hive pays the probe once instead of on every flush.
// A missing column degrades the SCHEMA, never the measurements (the 030 law).
const COL_TIERS = [
  // 048 — cache hit ratio (what makes a warm prompt cheap and a cold one not)
  'node_id, model, via, ewma_tps, ewma_latency_ms, ewma_ttfb_ms, ewma_prompt_tps, timeout_count, ewma_cache_hit, samples, ok_count, err_count, updated_at',
  // 047 — prompt throughput (the adaptive timeout's input) + our own timeouts
  'node_id, model, via, ewma_tps, ewma_latency_ms, ewma_ttfb_ms, ewma_prompt_tps, timeout_count, samples, ok_count, err_count, updated_at',
  // 030 — TTFT
  'node_id, model, via, ewma_tps, ewma_latency_ms, ewma_ttfb_ms, samples, ok_count, err_count, updated_at',
  // original
  'node_id, model, via, ewma_tps, ewma_latency_ms, samples, ok_count, err_count, updated_at',
];
let tier = 0;

// Step the tier down when the database says a column is not there. Returns
// true when the caller should RETRY at the new tier, false for anything else
// (an unrelated failure must be reported once, not retried into a loop).
function _degrade(msg) {
  const m = String(msg || '');
  if (/ewma_cache_hit/.test(m)) {
    if (tier < 1) {
      tier = 1;
      console.warn('[PERF] migration 048 not applied — run 048_hivv_model_perf_cache_hit.sql (warm/cold split stays in-memory)');
      return true;
    }
    return false;
  }
  if (/ewma_prompt_tps|timeout_count/.test(m)) {
    if (tier < 2) {
      tier = 2;
      console.warn('[PERF] migration 047 not applied — run 047_hivv_model_perf_prompt_tps.sql (prompt tps + timeout counts stay in-memory)');
      return true;
    }
    return false;
  }
  if (/ewma_ttfb_ms/.test(m)) {
    if (tier < 3) {
      tier = 3;
      console.warn('[PERF] ewma_ttfb_ms column missing — run migration 030_perf_ttfb.sql (TTFT stays in-memory until then)');
      return true;
    }
    return false;
  }
  return false;
}

// The additive upsert for the current tier. `timeout_count` and the ledger
// counters are ADDED (they only ever grow); the EWMAs are REPLACED (they are
// the current estimate, not a sum).
function _insertSql() {
  const ledger = `
           ok_count = hivv_model_perf.ok_count + $7,
           err_count = hivv_model_perf.err_count + $8,
           updated_at = NOW()`;
  if (tier === 0) {
    return `INSERT INTO hivv_model_perf
       (node_id, model, via, ewma_tps, ewma_latency_ms, ewma_ttfb_ms,
        ewma_prompt_tps, timeout_count, ewma_cache_hit,
        samples, ok_count, err_count, updated_at)
     VALUES ($1, $2, $3, $4, $5, $9, $10, $11, $12, $6, $7, $8, NOW())
     ON CONFLICT (node_id, model, via) DO UPDATE SET
           ewma_tps = EXCLUDED.ewma_tps,
           ewma_latency_ms = EXCLUDED.ewma_latency_ms,
           ewma_ttfb_ms = EXCLUDED.ewma_ttfb_ms,
           ewma_prompt_tps = EXCLUDED.ewma_prompt_tps,
           timeout_count = hivv_model_perf.timeout_count + $11,
           ewma_cache_hit = EXCLUDED.ewma_cache_hit,
           samples = hivv_model_perf.samples + $6,${ledger}`;
  }
  if (tier === 1) {
    return `INSERT INTO hivv_model_perf
       (node_id, model, via, ewma_tps, ewma_latency_ms, ewma_ttfb_ms,
        samples, ok_count, err_count, updated_at)
     VALUES ($1, $2, $3, $4, $5, $9, $6, $7, $8, NOW())
     ON CONFLICT (node_id, model, via) DO UPDATE SET
           ewma_tps = EXCLUDED.ewma_tps,
           ewma_latency_ms = EXCLUDED.ewma_latency_ms,
           ewma_ttfb_ms = EXCLUDED.ewma_ttfb_ms,
           samples = hivv_model_perf.samples + $6,${ledger}`;
  }
  return `INSERT INTO hivv_model_perf
     (node_id, model, via, ewma_tps, ewma_latency_ms,
      samples, ok_count, err_count, updated_at)
   VALUES ($1, $2, $3, $4, $5, $6, $7, $8, NOW())
   ON CONFLICT (node_id, model, via) DO UPDATE SET
         ewma_tps = EXCLUDED.ewma_tps,
         ewma_latency_ms = EXCLUDED.ewma_latency_ms,
         samples = hivv_model_perf.samples + $6,${ledger}`;
}

async function flush() {
  if (!pool) return;
  const dirty = [...mem.entries()].filter(([, s]) => s.dirty > 0);
  for (const [k, s] of dirty) {
    s.dirty = 0;
    // ship only what changed since the last flush — the upsert ADDS these to the
    // stored totals, so sending cumulative counters would inflate them every 30s.
    const dSamples = s.samples - s.fSamples;
    // The LEDGER ships the monotonic counters. `s.ok`/`s.err` are discounted
    // by _age() every time a new sample lands, so they move BACKWARDS — and
    // a negative delta in an additive upsert would silently un-count history
    // in ok_count/err_count, which is the number GUARD reads. Same for `to`.
    const dOk = Math.max(0, (s.dbOk ?? s.ok) - s.fOk);
    const dErr = Math.max(0, (s.dbErr ?? s.err) - s.fErr);
    const dTo = Math.max(0, (s.dbTo ?? 0) - s.fTo);
    s.fSamples = s.samples; s.fOk = s.dbOk ?? s.ok; s.fErr = s.dbErr ?? s.err; s.fTo = s.dbTo ?? 0;
    if (dSamples <= 0) continue;
    const [node, model, via] = k.split('::');
    // Fixed parameter positions, referenced by every tier below:
    //   $1 node · $2 model · $3 via · $4 tps · $5 lat · $6 samples · $7 ok
    //   $8 err · $9 ttfb · $10 prompt tps · $11 timeouts
    const params = [node, model, via, s.tps, s.lat, dSamples, dOk, dErr,
                    s.ttfb || 0, s.ptps || 0, dTo, s.cacheHit || 0];
    // A missing column must degrade the SCHEMA, never the measurements, and
    // never take the flush down with it — that is the 030 lesson, now applied
    // to 047 as well. _degrade() steps the tier down and says so once.
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        await pool.query(_insertSql(), params);
        break;
      } catch (e) {
        if (_degrade(e && e.message)) continue;
        console.warn(`[PERF] flush ${k} failed: ${(e && e.message) || e}`);
        break;
      }
    }
  }
}

// rows for one node+model: direct measurement wins; relay only tells the truth about relay
function _preferByPair(rows, nodeKey = 'node', modelKey = 'model') {
  const byPair = new Map();
  for (const r of rows) {
    const pk = `${r[nodeKey]}::${r[modelKey]}`;
    const cur = byPair.get(pk);
    if (!cur) { byPair.set(pk, r); continue; }
    if (cur.via !== 'direct' && r.via === 'direct') byPair.set(pk, r);
  }
  return [...byPair.values()];
}

function ranking(modelFragment = '') {
  const frag = modelFragment.toLowerCase();
  const rows = [...mem.entries()]
    .filter(([k, s]) => s.samples > 0 && (!frag || k.toLowerCase().includes(frag)))
    .map(([k, s]) => {
      const [node, model, via] = k.split('::');
      return { node, model, via: via || 'direct', tps: Math.round(s.tps), latency_ms: Math.round(s.lat),
               prompt_tps: Math.round(s.ptps || 0),
               // how much of the NEXT prompt this pair will not have to
               // process — 0 reads as "price the whole prompt", which is the
               // conservative answer and also the never-measured one.
               cache_hit: Number((s.cacheHit || 0).toFixed(3)),
               // TTFT: null (not 0) when never measured — 'no data' and
               // 'measured instant' are different truths.
               ttfb_ms: s.ttfb > 0 ? Math.round(s.ttfb) : null,
               // `ok`/`err` are the AGED pair (routing's reliability reads
               // these); `timeouts` is this boot's count of our own budget
               // expiring, kept apart from every other kind of failure.
               samples: s.samples, ok: s.ok, err: s.err, timeouts: Math.round(s.to || 0),
               // in-process: a restart legitimately re-offers the ladder
               timeoutStreak: Math.round(s.toStreak || 0) };
    });
  return _preferByPair(rows)
    .sort((a, b) => (b.tps - a.tps) || (a.latency_ms - b.latency_ms));
}

// best known node for a model (used by routing hints); null if no data
function bestFor(model) {
  const r = ranking(model).filter(x => (x.via === 'direct') && (x.err === 0 || x.ok / (x.ok + x.err) > 0.9));
  return r[0] || null;
}

// The SAME tier cascade the flush uses, applied to reads — so snapshot() and
// seed() never drop the whole public view (or the whole restart rehydration)
// because one column of a newer migration is not there yet. Returns the rows,
// or null when even the oldest tier is unusable (caller serves memory instead).
async function _selectTiered(run) {
  while (tier < COL_TIERS.length) {
    try { return (await run(COL_TIERS[tier])).rows; }
    catch (e) { if (_degrade(e && e.message)) continue; return null; }
  }
  return null;
}

async function snapshot(limit = 50) {
  if (!pool) return _preferByPair(ranking()).slice(0, limit);
  const rows = await _selectTiered((cols) => pool.query(
    `SELECT ${cols} FROM hivv_model_perf ORDER BY (via = 'direct') DESC, ewma_tps DESC`));
  if (!rows) return _preferByPair(ranking()).slice(0, limit);
  const preferred = _preferByPair(rows, 'node_id', 'model');
  preferred.sort((a, b) => ((b.via === 'direct') - (a.via === 'direct')) || (b.ewma_tps - a.ewma_tps));
  return preferred.slice(0, limit);
}

// Rehydrate from the DB on boot. Without this every gateway restart resets the
// whole hive to "unknown bee" — the router would score on priors until the
// first self-reports trickled in, which is exactly the window where routing
// decisions matter most. f* counters are seeded to the stored totals so the
// next flush still ships DELTAS only (no double counting).
async function seed(pgPool = pool, limit = 2000) {
  if (!pgPool) return 0;
  const rows = await _selectTiered((cols) => pgPool.query(
    `SELECT ${cols} FROM hivv_model_perf
      WHERE updated_at > NOW() - INTERVAL '14 days'
      ORDER BY updated_at DESC LIMIT ${Math.max(1, Number(limit) || 2000)}`));
  if (!rows) return 0;
  let n = 0;
  for (const r of rows) {
    const k = _key(r.node_id, r.model, r.via);
    if (mem.has(k)) continue; // live measurements beat the disk
    const s = {
      tps: Number(r.ewma_tps) || 0,
      lat: Number(r.ewma_latency_ms) || 0,
      // Prompt throughput IS persisted (047) — it is the input to the adaptive
      // timeout, and losing it on every restart silently reverted the whole
      // hive to the flat cap that caused this bug in the first place.
      ptps: Number(r.ewma_prompt_tps) || 0,
      // 0 in the column is the documented "never measured" (see048), so it
      // rehydrates as NULL and the first real sample seeds it rather than
      // dragging a true reading up from zero.
      cacheHit: (tier === 0 && Number(r.ewma_cache_hit) > 0) ? Number(r.ewma_cache_hit) : null,
      ttfb: Number(r.ttfb_ms ?? r.ewma_ttfb_ms) || 0,
      samples: Number(r.samples) || 0,
      ok: Number(r.ok_count) || 0,
      err: Number(r.err_count) || 0,
      to: Number(r.timeout_count) || 0,
      // The ledger counters, seeded to the stored totals so the next flush
      // still ships DELTAS only. `ok`/`err` start as the same numbers but
      // diverge from here on: they age, these never do.
      dbOk: Number(r.ok_count) || 0,
      dbErr: Number(r.err_count) || 0,
      dbTo: Number(r.timeout_count) || 0,
      fTo: Number(r.timeout_count) || 0,
      // Age from the row's own updated_at, not from boot: a gateway restart
      // must not hand a week-old measurement a fresh lease on life.
      lastAt: r.updated_at ? new Date(r.updated_at).getTime() : Date.now(),
      dirty: 0,
      fSamples: Number(r.samples) || 0,
      fOk: Number(r.ok_count) || 0,
      fErr: Number(r.err_count) || 0,
    };
    mem.set(k, s);
    n++;
  }
  if (n) console.log(`[PERF] seeded ${n} node/model row(s) from the database`);
  return n;
}

function start(pgPool, flushMs = 30000) {
  pool = pgPool;
  timer = setInterval(() => flush().catch(() => {}), flushMs);
  // Fire-and-forget: a slow/failing DB must never hold the gateway boot.
  seed(pgPool).catch(() => {});
  console.log(`[PERF] model-performance tracker started (flush ${Math.round(flushMs / 1000)}s)`);
}

function stop() { if (timer) clearInterval(timer); }

module.exports = { start, stop, record, ranking, bestFor, snapshot, seed };
