// api/lib/hivv-pulse.js — HIVV-PULSE's hot-path loader (plan §5, §6).
//
// WHAT THIS IS
//   The gateway's read side of the predictive artifacts Python produced
//   (ml/pulse_refresh.py → $HIVV_DATA_DIR/hivv-pulse/{profiles,manifest}).
//   Plain arithmetic and file reads: no torch, no subprocess, no new
//   dependency — the HIVV-NET runtime law applied to time.
//
// THE LAWS (enforced by api/tests/pulse.test.js)
//   Fail-open      — every failure funnels through fail() → state "absent"
//                    WITH THE REASON; nothing here throws into a request.
//   sha256         — profiles.json is verified against the manifest before
//                    a byte of it is trusted (manifest is written LAST by
//                    export, so a crash mid-swap reads as a mismatch, never
//                    as a valid pair).
//   Two horizons   — parameters (profiles) live 30 days; the DATED forecast
//                    expires 36h after its origin. When the forecast expires
//                    it says so ("run ml/pulse_refresh.py") while the
//                    typical-week profile keeps answering — a stale forecast
//                    must never masquerade as fresh, and a dead forecast
//                    must not take the profile down with it.
//   Prediction ≠ authorization — nothing in this file reads or writes a
//                    grant; policy.gate() never calls it.

'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const RETRY_MS = 30000;                    // an absent model costs one stat() per 30s
const PARAM_MAX_AGE_DAYS = 30;             // profiles horizon (plan §5)
const HOUR_MS = 3_600_000;
const SCHEMA_PROFILES = 'hivv-pulse.profiles.v1';
const SCHEMA_MANIFEST = 'hivv-pulse.manifest.v1';

let cache = null;                          // { profiles, manifest, refresh, loadedAt }
let lastError = null;
let lastAttemptMs = 0;

function dataDir() {
  const env = process.env.HIVV_DATA_DIR;
  if (env) return env;
  const home = require('os').homedir();
  if (process.platform === 'darwin') {
    return path.join(home, 'Library', 'Application Support', 'hivv');
  }
  if (process.platform === 'win32') {
    const base = process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
    return path.join(base, 'hivv');
  }
  return path.join(home, '.local', 'share', 'hivv');
}

function baseDir() {
  return path.join(dataDir(), 'hivv-pulse');
}

function fail(reason) {
  cache = null;
  lastError = reason;
  return null;
}

function sha256(text) {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

// The calendar law — byte-identical to Python's hour_of_week(): epoch day 0
// was a Thursday → +4 maps it to Sunday=0. Pure epoch arithmetic, never
// getUTCDay() (weekday conventions are exactly where parity drifts).
function hourOfWeek(epochMs) {
  const eh = Math.floor(epochMs / HOUR_MS);
  return ((Math.floor(eh / 24) + 4) % 7) * 24 + (eh % 24);
}

function load(opts = {}) {
  if (cache && !opts.force) return cache;
  const now = Date.now();
  if (!opts.force && lastError && (now - lastAttemptMs) < RETRY_MS) {
    return null;                            // rate-limited retry
  }
  lastAttemptMs = now;
  try {
    const base = opts.base_dir || baseDir();
    const manifest = JSON.parse(
      fs.readFileSync(path.join(base, 'manifest.json'), 'utf8'));
    if (manifest.schema !== SCHEMA_MANIFEST) {
      return fail(`wrong manifest schema: ${manifest.schema}`);
    }
    const raw = fs.readFileSync(path.join(base, 'profiles.json'), 'utf8');
    const expected = manifest.files && manifest.files.profiles
      && manifest.files.profiles.sha256;
    if (!expected) return fail('manifest carries no profiles sha256');
    if (sha256(raw) !== expected) return fail('profiles.json sha256 mismatch');

    const profiles = JSON.parse(raw);
    if (profiles.schema !== SCHEMA_PROFILES) {
      return fail(`wrong profiles schema: ${profiles.schema}`);
    }
    if (!profiles.generated_at_ms) return fail('profiles carry no generated_at_ms');
    const ageMs = now - profiles.generated_at_ms;
    const maxAgeDays = opts.max_age_days != null ? opts.max_age_days : PARAM_MAX_AGE_DAYS;
    if (ageMs > maxAgeDays * 86_400_000) {
      return fail(`stale: trained ${Math.round(ageMs / 86_400_000)}d ago ` +
                  `(> ${maxAgeDays}d) — run ml/pulse_refresh.py`);
    }

    // refresh receipt — best-effort, exactly like hivv-net's loader
    let refresh = null;
    try {
      refresh = JSON.parse(fs.readFileSync(path.join(base, 'refresh.json'), 'utf8'));
    } catch (e) {
      refresh = (e && e.code === 'ENOENT')
        ? null : { ok: null, error: 'refresh.json unreadable' };
    }

    cache = { profiles, manifest, refresh, loadedAt: now };
    lastError = null;
    return cache;
  } catch (e) {
    if (e && e.code === 'ENOENT') return fail('artifacts absent');
    return fail((e && e.message) || String(e));
  }
}

// ---- reads ------------------------------------------------------------------

// K1.5: PULSE's live state as gauges — same law as hivv-net: last-value
// for "is it loaded / is the forecast still valid", and a refresh receipt
// counted ONCE per finished_at (state() runs on every dry-run).
let _countedRefreshAt = null;
function _observePulseState(out) {
  try {
    const t = require('./telemetry');
    t.gauge('hivv_pulse_state', { state: out.state }, out.state === 'loaded' ? 1 : 0);
    if (out.state === 'loaded') {
      t.gauge('hivv_pulse_forecast_valid', {}, out.forecast_valid ? 1 : 0);
      if (Number.isFinite(out.age_days)) t.gauge('hivv_pulse_age_days', {}, out.age_days);
    }
    const fin = out.refresh && out.refresh.finished_at;
    if (fin && fin !== _countedRefreshAt) {
      _countedRefreshAt = fin;
      t.counter('hivv_pulse_refresh_total', { outcome: out.refresh.ok ? 'ok' : 'error' });
    }
  } catch (_e) { /* telemetry must never break a state read */ }
}

function state(opts = {}) {
  const c = load(opts);
  if (!c) {
    const absent = {
      state: 'absent', source: 'absent', error: lastError || 'unknown',
      model: null, series_hash: null, trained_at_ms: null, age_days: null,
      forecast_valid: false, forecast_origin_ms: null, forecast_valid_ms: null,
      metrics: null, refresh: null, timezone: 'UTC',
    };
    _observePulseState(absent);
    return absent;
  }
  const p = c.profiles;
  const now = opts.now_ms || Date.now();
  const origin = (p.forecast && p.forecast.origin_ms) || null;
  const valid = (p.forecast && p.forecast.valid_ms) || null;
  const ageDays = Math.round((now - p.generated_at_ms) / 86_400_000 * 100) / 100;
  const out = {
    state: 'loaded', source: 'file', error: null,
    model: p.model, series_hash: p.series_hash,
    trained_at_ms: p.trained_at_ms, generated_at_ms: p.generated_at_ms,
    age_days: ageDays,
    forecast_origin_ms: origin, forecast_valid_ms: valid,
    forecast_valid: !!(valid && now <= valid),
    forecast_expires_in_ms: valid ? Math.max(0, valid - now) : null,
    metrics: p.metrics || null,
    forecast_fit: p.forecast_fit || null,
    nodes: Object.keys(p.nodes || {}).length,
    refresh: c.refresh,
    timezone: 'UTC',
  };
  _observePulseState(out);
  return out;
}

function profileOf(nodeId, opts = {}) {
  const c = load(opts);
  if (!c || !nodeId) return null;
  const n = c.profiles.nodes && c.profiles.nodes[nodeId];
  if (!n) return null;
  return {
    node_id: nodeId,
    first_seen_ms: n.first_seen_ms ?? null,
    roster: n.roster ?? null,
    availability: n.availability ?? null,
    capacity: n.capacity ?? null,
    completion: n.completion ?? null,
    timezone: 'UTC',
  };
}

// The dated forecast, sliced from NOW. Returns either
//   { valid: true, hours: N, start_ms, blocks: {...} }
// or { valid: false, error: <reason> } — an expired forecast REFUSES
// (never serves stale-as-fresh), while profileOf() keeps working.
function forecast(opts = {}) {
  const c = load(opts);
  if (!c) return { valid: false, error: lastError || 'artifacts absent' };
  const p = c.profiles;
  const f = p.forecast || {};
  const now = opts.now_ms || Date.now();

  if (f.valid_ms && now > f.valid_ms) {
    const lateMin = Math.round((now - f.valid_ms) / 60_000);
    return {
      valid: false, error: `forecast expired ${lateMin}m ago — ` +
        'run ml/pulse_refresh.py (profiles still answer the typical week)',
      origin_ms: f.origin_ms ?? null, valid_ms: f.valid_ms,
    };
  }
  if (!f.origin_ms) return { valid: false, error: 'no forecast origin' };

  const horizon = Math.min(
    Math.max(1, parseInt(opts.horizon, 10) || 24),
    f.horizon_hours || 168);
  let offset = Math.floor((now - f.origin_ms) / HOUR_MS);
  if (offset < 0) offset = 0;
  if (offset >= (f.horizon_hours || 168)) {
    return { valid: false, error: 'forecast exhausted — run ml/pulse_refresh.py' };
  }
  const hours = Math.min(horizon, (f.horizon_hours || 168) - offset);

  const slice = (arr) => Array.isArray(arr) ? arr.slice(offset, offset + hours) : arr;
  const blocks = {};
  for (const key of ['demand_requests', 'demand_tokens', 'congestion']) {
    const b = f[key];
    if (!b) continue;
    if (b.error) {
      blocks[key] = { error: b.error, unit: b.unit || null };
      continue;
    }
    blocks[key] = {
      p10: slice(b.p10), p50: slice(b.p50), p90: slice(b.p90),
      unit: b.unit || null, method: b.method || null,
    };
  }
  // storage: absolute days — keep only days still ahead of us
  const st = f.storage;
  if (st) {
    if (st.error) {
      blocks.storage = { error: st.error, unit: st.unit || null };
    } else if (Array.isArray(st.days)) {
      const today = new Date(now).toISOString().slice(0, 10);
      const idx = st.days.findIndex(d => d >= today);
      const start = idx === -1 ? st.days.length : idx;
      blocks.storage = {
        days: st.days.slice(start),
        p10: (st.p10 || []).slice(start),
        p50: (st.p50 || []).slice(start),
        p90: (st.p90 || []).slice(start),
        unit: st.unit || 'bytes', method: st.method || null,
      };
    }
  }

  return {
    valid: true,
    start_ms: f.origin_ms + offset * HOUR_MS,
    hours, offset_hours: offset,
    origin_ms: f.origin_ms, valid_ms: f.valid_ms,
    horizon_hours: f.horizon_hours || 168,
    generated_at_ms: p.generated_at_ms,
    model: p.model, series_hash: p.series_hash,
    timezone: 'UTC',
    blocks,
  };
}


// ---- the scheduler (plan §6, P4) ---------------------------------------------
//
// "HIVV notices that Home A usually becomes available at 6 PM and Home B has
// spare GPU capacity overnight. It can recommend scheduling nonurgent work
// accordingly." — THIS is that sentence, made executable.
//
// Three laws ride along:
//   · conservative ranking — windows rank by the Wilson LOWER bound of
//     expected-online bees (the lo-sum), never by the optimistic mean;
//   · unknown ≠ zero — a bee whose cell has no history contributes NOTHING to
//     the expectation and is counted in `unknown`, not silently treated as
//     offline (law 3);
//   · no confident window — when even the best window's lower bound cannot
//     promise one bee, schedule() REFUSES with the bands attached rather than
//     returning a ranked guess dressed as a plan.
//
// Returns { ok: true, windows: [...] } or { ok: false, error, refusal, ... }.
function schedule(opts = {}) {
  const f = forecast(opts);
  if (!f.valid) {
    return { ok: false, error: f.error, refusal: 'forecast_unavailable' };
  }
  const now = opts.now_ms || Date.now();
  const c = load(opts);
  if (!c) return { ok: false, error: lastError || 'artifacts absent',
                   refusal: 'artifacts_absent' };

  const durationMin = Math.max(60, parseInt(opts.duration_min, 10) || 60);
  const durationH = Math.ceil(durationMin / 60);
  const horizon = f.hours;
  if (durationH >= horizon) {
    return { ok: false,
             error: `duration ${durationMin}m does not fit inside the ${horizon}h forecast`,
             refusal: 'duration_exceeds_horizon' };
  }

  const nodes = c.profiles.nodes || {};
  let candidates = Object.keys(nodes).filter(id => {
    if (opts.node && id !== String(opts.node)) return false;
    const av = nodes[id] && nodes[id].availability;
    return Array.isArray(av) && av.length === 168;
  });
  if (!candidates.length) {
    return { ok: false,
             error: opts.node
               ? `no availability profile for ${opts.node}`
               : 'no bee has an availability profile yet',
             refusal: 'insufficient_profile' };
  }

  const demand = f.blocks.demand_requests;
  const cong = f.blocks.congestion;
  const windows = [];
  const startBase = f.start_ms;

  for (let w = 0; w + durationH <= horizon; w++) {
    let lo = 0, mid = 0, hi = 0, unknown = 0;
    const perNode = {};
    for (const id of candidates) {
      const av = nodes[id].availability;
      let nlo = 0, nmid = 0, nhi = 0, nunk = 0;
      for (let k = 0; k < durationH; k++) {
        const t = startBase + (w + k) * HOUR_MS;
        const cell = av[hourOfWeek(t)];
        if (!cell || cell.p == null) { nunk++; continue; }
        nmid += cell.p;
        nlo += (cell.lo != null ? cell.lo : cell.p);
        nhi += (cell.hi != null ? cell.hi : cell.p);
      }
      if (nunk === durationH) { unknown++; continue; }   // wholly unknown bee
      perNode[id] = {
        expected_hours_online: Math.round(nmid * 100) / 100,
        lo: Math.round(nlo * 100) / 100,
        hi: Math.round(nhi * 100) / 100,
        unknown_hours: nunk || undefined,
      };
      mid += nmid;
      lo += nlo;
      hi += nhi;
    }
    if (!Object.keys(perNode).length) {
      // every candidate is unknown in this window — the window cannot speak
      continue;
    }
    const r3 = v => Math.round(v * 1000) / 1000;
    windows.push({
      start_ms: startBase + w * HOUR_MS,
      end_ms: startBase + (w + durationH) * HOUR_MS,
      expected_online: { p50: r3(mid), lo: r3(lo), hi: r3(hi) },
      unknown_bees: unknown || undefined,
      congestion_index: (() => {
        if (!cong || cong.error || !cong.p50) return null;
        const vals = cong.p50.slice(w, w + durationH).filter(v => v != null);
        if (!vals.length) return null;          // no measurement → null, not 0
        return r3(vals.reduce((a, b) => a + b, 0) / vals.length);
      })(),
      demand_requests_p50: demand && !demand.error && demand.p50
        ? (() => {
            const sl = demand.p50.slice(w, w + durationH).filter(v => v != null);
            return sl.length ? Math.round(sl.reduce((a, b) => a + b, 0) * 100) / 100 : null;
          })()
        : null,
      per_node: perNode,
    });
  }

  if (!windows.length) {
    return { ok: false,
             error: 'no window in the forecast horizon has any measured profile',
             refusal: 'insufficient_profile' };
  }

  // conservative ranking: the LOWER bound first, then less congestion
  windows.sort((a, b) =>
    (b.expected_online.lo - a.expected_online.lo) ||
    ((a.congestion_index ?? 1) - (b.congestion_index ?? 1)));

  const best = windows[0];
  const out = {
    ok: true,
    valid: true,
    duration_min: durationH * 60,
    horizon_hours: horizon,
    start_ms: f.start_ms,
    valid_ms: f.valid_ms,
    model: f.model,
    series_hash: f.series_hash,
    timezone: 'UTC',
    candidates: candidates.length,
    windows: windows.slice(0, Math.min(windows.length,
      Math.max(1, parseInt(opts.top, 10) || 5))),
    ranked: windows.length,
    law: 'windows rank by the Wilson lower bound of expected-online bees; ' +
         'unknown cells never count as offline',
  };

  // THE REFUSAL — even the best window cannot confidently deliver one bee.
  if (best.expected_online.lo < (opts.min_online != null
      ? Number(opts.min_online) : 1)) {
    return {
      ...out,
      ok: false,
      refusal: 'no_confident_window',
      error: 'best window promises only ' + best.expected_online.lo +
             ' expected-online bees at its lower bound (need ≥ 1) — ' +
             'widen the horizon, shorten the duration, or wait for a refresh',
    };
  }
  return out;
}

// Test seam — a fresh module state (the hivv-net loader's reset()).
function reset() {
  cache = null;
  lastError = null;
  lastAttemptMs = 0;
}

// ==========================================================================
// K2.4 — REALIZED-ACCURACY BACKTEST (forecast vs what actually happened)
// ==========================================================================
// forecast_fit (export.py) is TRAINING-TIME: it says how the model fit the
// test window on the day it was trained. Nobody ever compared yesterday's
// p50 to today's reality — which is the only number that says whether the
// forecast is still worth reading.
//
// The comparison uses the SAME demand source the series builder trains on
// (usage_logs per hour), and the same dark-hour law: an hour the hub never
// observed is SKIPPED (unknown), never counted as a zero.
//
// Law 2: every accuracy number carries n; no elapsed hours -> insufficient
// data with the reason, never a fabricated score. Advisory by law — this
// number may inform, it never authorizes (plan section 0 law 1).

let _pool = null;
/** Wire the pool (local-first: null -> the backtest honestly refuses). */
function init(pgPool) { _pool = pgPool || null; }

/**
 * Compare the DATED forecast against realized demand for hours that have
 * already elapsed.
 *
 * @param {object} opts {steps} max horizon steps to score (default 24)
 * @returns {object} {ok, n, mae, mape, within_band, ...} or
 *                   {ok:false, error, need} — never throws
 */
function backtest(opts = {}) {
  const maxSteps = Math.max(1, Math.min(Number(opts.steps) || 24, 168));
  if (!_pool) {
    return { ok: false, error: 'no database — the backtest needs realized demand',
             state: 'absent', need: 'database' };
  }
  const c = load(opts);
  if (!c) return { ok: false, error: lastError || 'artifacts absent', state: 'absent', need: 'artifacts' };
  const f = c.profiles.forecast || {};
  const origin = f.origin_ms;
  const block = f.demand_requests;
  if (!origin || !block || !Array.isArray(block.p50) || !block.p50.length) {
    return { ok: false, error: 'no dated demand forecast to score',
             state: 'absent', need: 'forecast' };
  }
  const now = Date.now();
  const p50 = block.p50;
  const p10 = Array.isArray(block.p10) ? block.p10 : null;
  const p90 = Array.isArray(block.p90) ? block.p90 : null;

  // Only ELAPSED hours have a reality to compare against.
  let elapsed = 0;
  for (let i = 0; i < Math.min(p50.length, maxSteps); i++) {
    if (origin + (i + 1) * HOUR_MS <= now) elapsed = i + 1;
  }
  if (!elapsed) {
    return { ok: false, state: 'insufficient_data',
             error: 'no forecast hour has elapsed yet', need: 'elapsed hours',
             origin_ms: origin, steps_forecast: Math.min(p50.length, maxSteps) };
  }

  const fromMs = origin;
  const toMs = origin + elapsed * HOUR_MS;
  // Observed hours: the hub was alive (online_minute) — the series
  // builder's own definition of "not dark".
  const sql = [
    "SELECT extract(epoch from date_trunc('hour', e.h))::bigint * 1000 AS h_ms,",
    '       (SELECT count(*)::int FROM usage_logs u',
    "         WHERE u.created_at >= e.h AND u.created_at < e.h + interval '1 hour') AS requests",
    '  FROM generate_series(to_timestamp($1 / 1000.0), to_timestamp($2 / 1000.0),',
    "                       interval '1 hour') AS h",
    '  JOIN LATERAL (SELECT count(*) AS n FROM hivv_honey_events ev',
    "                  WHERE ev.kind = 'online_minute'",
    '                    AND ev.created_at >= h',
    "                    AND ev.created_at < h + interval '1 hour') e ON TRUE",
    ' WHERE e.n > 0',
    ' ORDER BY 1',
  ].join('\n');
  return _pool.query(sql, [fromMs, toMs]).then((r) => {
    let absSum = 0;
    let pctSum = 0;
    let pctN = 0;
    let inBand = 0;
    let bandN = 0;
    const rows = [];
    for (const row of r.rows) {
      const idx = Math.floor((Number(row.h_ms) - origin) / HOUR_MS);
      if (idx < 0 || idx >= p50.length) continue;
      const predicted = Number(p50[idx]);
      if (!Number.isFinite(predicted)) continue;         // dark forecast hour
      const realized = Number(row.requests);
      if (!Number.isFinite(realized)) continue;          // dark realized hour
      const err = Math.abs(predicted - realized);
      absSum += err;
      if (realized > 0) { pctSum += err / realized; pctN++; }
      if (p10 && p90) {
        bandN++;
        const lo = Number(p10[idx]);
        const hi = Number(p90[idx]);
        if (Number.isFinite(lo) && Number.isFinite(hi)
            && realized >= lo && realized <= hi) inBand++;
      }
      rows.push({ hour_ms: Number(row.h_ms), predicted: Math.round(predicted * 100) / 100,
                  realized, mae: Math.round(err * 100) / 100 });
    }
    const n = rows.length;
    if (!n) {
      return { ok: false, state: 'insufficient_data',
               error: 'elapsed hours exist but none were observed (dark window)',
               need: 'observed hours', origin_ms: origin, elapsed_hours: elapsed };
    }
    return {
      ok: true, state: 'ok',
      n, elapsed_hours: elapsed,
      mae: Math.round((absSum / n) * 100) / 100,
      mape: pctN ? Math.round((pctSum / pctN) * 1000) / 1000 : null,
      mape_n: pctN,
      // band coverage = CALIBRATION: how often reality fell inside p10..p90
      within_band: bandN ? Math.round((inBand / bandN) * 1000) / 1000 : null,
      band_n: bandN,
      origin_ms: origin, window_ms: [fromMs, toMs],
      metric: 'demand_requests', unit: 'requests/hour',
      series_hash: c.profiles.series_hash || null,
      generated_at_ms: c.profiles.generated_at_ms || null,
      rows,
      law: 'backtest compares elapsed forecast hours to observed reality; dark hours are skipped, never zeroed',
    };
  }).catch((e) => ({
    ok: false, error: 'query failed: ' + e.message, state: 'error', need: 'database',
  }));
}

module.exports = {
  load, state, profileOf, forecast, schedule, reset, hourOfWeek, backtest, init,
  baseDir, dataDir,
  // constants the tests pin
  RETRY_MS, PARAM_MAX_AGE_DAYS, HOUR_MS, SCHEMA_PROFILES, SCHEMA_MANIFEST,
};
