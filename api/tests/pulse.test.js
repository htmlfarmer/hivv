// api/tests/pulse.test.js — HIVV-PULSE loader + routes (plan §6, §11).
//
// Fixture artifacts, no database, no gateway: the fail-open matrix (absent ·
// tampered · wrong schema · stale · rate-limited retry), the TWO-HORIZON law
// (expired dated forecast refuses while the typical-week profile keeps
// answering), forecast slicing from now, the calendar parity law
// (hour_of_week byte-identical to Python), and the routes' honest refusals.

'use strict';

const test = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const pulse = require('../lib/hivv-pulse');
const PulseRoutes = require('../routes/pulse-routes');

const HOUR = 3_600_000;

function range(n, fn = i => i) {
  return Array.from({ length: n }, (_, i) => fn(i));
}

// Compact JSON exactly like Python's json.dumps default (separators) — the
// bytes must hash identically to what ml/pulse/export.py writes.
function writeArtifacts(dir, opts = {}) {
  fs.mkdirSync(dir, { recursive: true });
  const now = opts.now ?? Date.now();
  const origin = opts.origin_ms ?? (now - 3 * HOUR);
  const valid = opts.valid_ms ?? (origin + 36 * HOUR);
  const generated = opts.generated_at_ms ?? (now - 60_000);

  const profiles = {
    schema: opts.schema || 'hivv-pulse.profiles.v1',
    model: 'seasonal_baseline',
    timezone: 'UTC',
    generated_at_ms: generated,
    series_hash: 'frozenserieshash',
    trained_at_ms: generated,
    forecast: {
      origin_ms: origin,
      valid_ms: valid,
      horizon_hours: 168,
      demand_requests: opts.demand_error
        ? { error: 'insufficient history', unit: 'requests/hour' }
        : {
            p10: range(168, i => Math.max(0, i - 5)),
            p50: range(168),              // value === index: slicing is visible
            p90: range(168, i => i + 5),
            unit: 'requests/hour',
            method: 'seasonal_naive_168',
          },
      congestion: {
        p10: range(168, () => 0.1),
        p50: range(168, i => 0.2 + (i % 10) / 100),
        p90: range(168, () => 0.9),
        unit: 'index', method: 'holt',
      },
      storage: opts.storage === undefined ? {
        days: ['2026-11-01', '2026-11-02', '2026-11-03'],
        p10: [900, 950, 1000],
        p50: [1000, 1050, 1100],
        p90: [1100, 1150, 1200],
        unit: 'bytes', method: 'holt',
      } : opts.storage,
    },
    nodes: {
      alpha: {
        first_seen_ms: now - 30 * 24 * HOUR,
        roster: true,
        availability: opts.alpha_avail
          || range(168, i => ({ p: i / 200, lo: 0.1, hi: 0.9, n: 9 })),
        capacity: null,
        completion: null,
      },
      beta: {
        first_seen_ms: now - 5 * 24 * HOUR,
        roster: false,
        availability: opts.beta_avail !== undefined
          ? opts.beta_avail
          : range(168, () => ({ p: null, lo: null, hi: null, n: 1 })),
        capacity: null,
        completion: null,
      },
    },
    metrics: { availability: { calibration_mse: 0.03, n: 100 } },
    forecast_fit: { demand_requests: { winner: 'seasonal_naive_168', test_mae: 40.2, floor_mae: 40.2 } },
    min_samples: { availability_cell_hours: 3 },
  };

  const blob = JSON.stringify(profiles);
  const sha = crypto.createHash('sha256').update(blob, 'utf8').digest('hex');
  const manifest = {
    schema: 'hivv-pulse.manifest.v1',
    model: 'seasonal_baseline',
    generated_at_ms: generated,
    series_hash: 'frozenserieshash',
    trained_at_ms: generated,
    files: { profiles: { sha256: sha, bytes: Buffer.byteLength(blob) } },
    forecast_origin_ms: origin,
    forecast_valid_ms: valid,
    metrics: profiles.metrics,
  };
  fs.writeFileSync(path.join(dir, 'profiles.json'), blob);
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(manifest, null, 1));
  if (opts.refresh !== undefined) {
    const r = opts.refresh === 'corrupt' ? '{not json' : JSON.stringify(opts.refresh);
    fs.writeFileSync(path.join(dir, 'refresh.json'), r);
  }
  return { profiles, manifest };
}

function tmpDir(t) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'pulse-test-'));
  t.after(() => fs.rmSync(d, { recursive: true, force: true }));
  return d;
}

// ---- the loader: fail-open matrix -------------------------------------------

test('absent → state absent with the reason, never a throw', (t) => {
  const dir = tmpDir(t);
  pulse.reset();
  const st = pulse.state({ base_dir: dir });
  assert.equal(st.state, 'absent');
  assert.match(st.error, /ENOENT|artifacts absent/);
  assert.equal(st.model, null);              // absent is not a model name
  assert.equal(st.forecast_valid, false);
  const f = pulse.forecast({ base_dir: dir });
  assert.equal(f.valid, false);
  assert.ok(f.error);
});

test('loads → state carries model, hash, node count, forecast validity', (t) => {
  const dir = tmpDir(t);
  writeArtifacts(dir);
  pulse.reset();
  const st = pulse.state({ base_dir: dir });
  assert.equal(st.state, 'loaded');
  assert.equal(st.model, 'seasonal_baseline');
  assert.equal(st.series_hash, 'frozenserieshash');
  assert.equal(st.nodes, 2);
  assert.equal(st.forecast_valid, true);
  assert.equal(st.timezone, 'UTC');
  assert.ok(st.refresh === null);             // no receipt yet → null, not an error
});

test('tampered profiles.json → sha256 mismatch, absent', (t) => {
  const dir = tmpDir(t);
  writeArtifacts(dir);
  fs.appendFileSync(path.join(dir, 'profiles.json'), ' ');
  pulse.reset();
  const st = pulse.state({ base_dir: dir });
  assert.equal(st.state, 'absent');
  assert.match(st.error, /sha256 mismatch/);
});

test('wrong schemas → refused with the reason', (t) => {
  const dir = tmpDir(t);
  writeArtifacts(dir, { schema: 'hivv-pulse.profiles.v999' });
  pulse.reset();
  const st = pulse.state({ base_dir: dir });
  assert.equal(st.state, 'absent');
  assert.match(st.error, /wrong profiles schema/);
});

test('stale beyond the param horizon → absent; a widened horizon loads', (t) => {
  const dir = tmpDir(t);
  writeArtifacts(dir, { generated_at_ms: Date.now() - 31 * 24 * HOUR });
  pulse.reset();
  assert.equal(pulse.state({ base_dir: dir }).state, 'absent');
  pulse.reset();
  assert.equal(pulse.state({ base_dir: dir, max_age_days: 60 }).state, 'loaded');
});

test('rate-limited retry: an immediate reload stays null until forced', (t) => {
  const dir = tmpDir(t);
  pulse.reset();
  assert.equal(pulse.load({ base_dir: dir }), null);   // absent → failure recorded
  writeArtifacts(dir);                                 // files appear...
  assert.equal(pulse.load({ base_dir: dir }), null);   // ...still inside RETRY_MS
  assert.ok(pulse.load({ base_dir: dir, force: true })); // force re-stats now
});

test('refresh receipt: absent → null · corrupt → unreadable · ok passes', (t) => {
  const a = tmpDir(t);
  writeArtifacts(a);
  pulse.reset();
  assert.equal(pulse.state({ base_dir: a }).refresh, null);

  const b = tmpDir(t);
  writeArtifacts(b, { refresh: 'corrupt' });
  pulse.reset();
  const stB = pulse.state({ base_dir: b });
  assert.equal(stB.refresh.ok, null);
  assert.match(stB.refresh.error, /unreadable/);

  const c = tmpDir(t);
  writeArtifacts(c, { refresh: { ok: true, seconds: 0.7, stage: 'done' } });
  pulse.reset();
  assert.equal(pulse.state({ base_dir: c }).refresh.ok, true);
});

// ---- the two-horizon law ----------------------------------------------------

test('expired dated forecast refuses while profile and state keep working', (t) => {
  const dir = tmpDir(t);
  const origin = Date.now() - 40 * HOUR;              // origin older than 36h
  writeArtifacts(dir, { origin_ms: origin, valid_ms: origin + 36 * HOUR });
  pulse.reset();

  const f = pulse.forecast({ base_dir: dir });
  assert.equal(f.valid, false);
  assert.match(f.error, /expired .*run ml\/pulse_refresh\.py/);

  const st = pulse.state({ base_dir: dir });
  assert.equal(st.state, 'loaded');                    // parameters still live
  assert.equal(st.forecast_valid, false);              // ...and the expiry is visible
  const prof = pulse.profileOf('alpha', { base_dir: dir });
  assert.ok(prof && prof.availability);                // typical week still answers
});

// ---- forecast slicing -------------------------------------------------------

test('slices from now: offset honored, values are path[offset+i]', (t) => {
  const dir = tmpDir(t);
  const origin = Date.now() - 3 * HOUR - 5;            // 3 full hours ago
  writeArtifacts(dir, { origin_ms: origin });
  pulse.reset();
  const f = pulse.forecast({ base_dir: dir, horizon: 5 });
  assert.equal(f.valid, true);
  assert.equal(f.offset_hours, 3);
  assert.equal(f.hours, 5);
  // fixture p50[i] === i → after a 3-hour offset the slice starts at 3
  assert.deepEqual(f.blocks.demand_requests.p50, [3, 4, 5, 6, 7]);
  assert.equal(f.start_ms, origin + 3 * HOUR);
});

test('horizon is clamped to 1..168 and the path end', (t) => {
  const dir = tmpDir(t);
  writeArtifacts(dir, { origin_ms: Date.now() - 10 * HOUR });
  pulse.reset();
  assert.equal(pulse.forecast({ base_dir: dir, horizon: 999 }).hours, 158); // 168-10
  pulse.reset();
  assert.equal(pulse.forecast({ base_dir: dir, horizon: 'abc' }).hours, 24);
  pulse.reset();
  assert.equal(pulse.forecast({ base_dir: dir, horizon: -3 }).hours, 1);
});

test('an error block travels as {error, unit} — never a fake path', (t) => {
  const dir = tmpDir(t);
  writeArtifacts(dir, { demand_error: true });
  pulse.reset();
  const f = pulse.forecast({ base_dir: dir, horizon: 3 });
  assert.equal(f.valid, true);
  assert.equal(f.blocks.demand_requests.error, 'insufficient history');
  assert.equal(f.blocks.demand_requests.p50, undefined);
  assert.ok(f.blocks.congestion.p50.length === 3);      // other blocks unaffected
});

test('storage days still ahead of now only', (t) => {
  const dir = tmpDir(t);
  writeArtifacts(dir, {
    storage: {
      days: ['2020-01-01', '2099-01-01', '2099-01-02'],
      p10: [1, 2, 3], p50: [4, 5, 6], p90: [7, 8, 9],
      unit: 'bytes', method: 'holt',
    },
  });
  pulse.reset();
  const f = pulse.forecast({ base_dir: dir });
  assert.deepEqual(f.blocks.storage.days, ['2099-01-01', '2099-01-02']);
  assert.deepEqual(f.blocks.storage.p50, [5, 6]);
});

test('profileOf: known bee returns cells, unknown bee returns null', (t) => {
  const dir = tmpDir(t);
  writeArtifacts(dir);
  pulse.reset();
  const a = pulse.profileOf('alpha', { base_dir: dir });
  assert.equal(a.node_id, 'alpha');
  assert.equal(a.roster, true);
  assert.equal(a.availability.length, 168);
  assert.equal(pulse.profileOf('nobody', { base_dir: dir }), null);
});

// ---- the calendar law (Python parity) ---------------------------------------

test('hour_of_week matches Python hour_of_week byte-for-byte', () => {
  // 1970-01-01 was a Thursday → cell 4*24 = 96 (Sunday=0 law)
  assert.equal(pulse.hourOfWeek(Date.UTC(1970, 0, 1, 0, 0, 0)), 96);
  // 1970-01-04 was a Sunday → cell 0
  assert.equal(pulse.hourOfWeek(Date.UTC(1970, 0, 4, 0, 0, 0)), 0);
  // 2026-11-29 is a Sunday (today) → 13:00 UTC → cell 13
  assert.equal(pulse.hourOfWeek(Date.UTC(2026, 10, 29, 13, 0, 0)), 13);
  // 2026-11-28 was a Saturday → 13:00 UTC → cell 6*24+13 = 157
  assert.equal(pulse.hourOfWeek(Date.UTC(2026, 10, 28, 13, 0, 0)), 157);
  // any hour of a week cycles 0..167
  for (let h = 0; h < 168; h++) {
    const c = pulse.hourOfWeek(Date.UTC(2026, 10, 29, 0, 0, 0) + h * HOUR);
    assert.ok(c >= 0 && c <= 167);
  }
});


// ---- the bee tier (plan §5 / P5): GET /api/pulse/gru -----------------------

const GRU_ART = {
  schema: 'hivv-pulse.gru.v1', hidden: 16, features: 3, horizon: 24,
  weights: { Wxz: [[0.1]], Wo: [0.1], bo: 0.0 },
  bands: { p10: [0], p90: [0] },
  meta: { val_brier: 0.01 },
};

test('GET /api/pulse/gru: served raw when present, honest refusal when not', async (t) => {
  const dir = routesDir(t);
  await withRoutes(t, dir, async (base) => {
    const r = await fetch(base + '/api/pulse/gru');
    assert.equal(r.status, 200);              // a state, not a server fault
    const j = await r.json();
    assert.equal(j.ok, false);
    assert.match(j.error, /no GRU artifact yet/);
  });

  writeArtifacts(dir);
  fs.writeFileSync(path.join(dir, 'gru.json'), JSON.stringify(GRU_ART));
  await withRoutes(t, dir, async (base) => {
    const served = await (await fetch(base + '/api/pulse/gru')).json();
    assert.equal(served.schema, 'hivv-pulse.gru.v1');
    assert.equal(served.hidden, 16);
  });

  // wrong schema is refused with the reason — garbage never serves as a model
  fs.writeFileSync(path.join(dir, 'gru.json'),
                   JSON.stringify({ ...GRU_ART, schema: 'v999' }));
  await withRoutes(t, dir, async (base) => {
    const bad = await (await fetch(base + '/api/pulse/gru')).json();
    assert.equal(bad.ok, false);
    assert.match(bad.error, /wrong gru schema/);
  });
});

// ---- the scheduler (plan §6 / P4): the Home A/B acceptance test -------------

const FULL = (pv, lo, hi) => range(168, () => ({ p: pv, lo, hi, n: 9 }));

test('schedule: ranked by the lower bound, one window per free hour', (t) => {
  const dir = tmpDir(t);
  // alpha is a night owl: p=0.95 at 18:00-21:00 UTC, p=0.2 otherwise
  const owl = range(168, (c) => {
    const h = c % 24;
    const v = (h >= 18 && h < 22) ? 0.95 : 0.2;
    return { p: v, lo: v - 0.1, hi: Math.min(1, v + 0.05), n: 9 };
  });
  writeArtifacts(dir, { alpha_avail: owl, beta_avail: FULL(0.5, 0.3, 0.7) });
  pulse.reset();
  const s = pulse.schedule({ base_dir: dir, horizon: 48, duration_min: 60, top: 5 });
  assert.equal(s.ok, true, s.error);
  assert.equal(s.ranked, 48);                 // 48 one-hour windows in 48h
  assert.equal(s.windows.length, 5);          // top=5
  assert.equal(s.candidates, 2);
  // best window sits in the owl's evening block (18-21 UTC)
  const best = s.windows[0];
  assert.ok([18, 19, 20, 21].includes(pulse.hourOfWeek(best.start_ms) % 24));
  // windows are sorted by lo, descending
  for (let i = 1; i < s.windows.length; i++) {
    assert.ok(s.windows[i - 1].expected_online.lo
              >= s.windows[i].expected_online.lo);
  }
  // expectation = alpha + beta at their lower bounds (0.85 + 0.3 = 1.15)
  assert.ok(Math.abs(best.expected_online.lo - 1.15) < 0.01);
  assert.ok(s.law.includes('lower bound'));
});

test('schedule: no confident window — refusal, bands attached, never a guess', (t) => {
  const dir = tmpDir(t);
  writeArtifacts(dir, {
    alpha_avail: FULL(0.05, 0.01, 0.12),
    beta_avail: FULL(0.04, 0.01, 0.1),
  });
  pulse.reset();
  const s = pulse.schedule({ base_dir: dir, horizon: 48, duration_min: 60 });
  assert.equal(s.ok, false);
  assert.equal(s.refusal, 'no_confident_window');
  assert.match(s.error, /lower bound/);
  // the bands travel WITH the refusal — an operator sees why
  assert.ok(Array.isArray(s.windows) && s.windows.length > 0);
  assert.ok(s.windows[0].expected_online.lo < 1);
});

test('schedule: unknown cells never count as offline (law 3)', (t) => {
  const dir = tmpDir(t);
  writeArtifacts(dir, {
    alpha_avail: range(168, () => ({ p: null, lo: null, hi: null, n: 1 })),
    beta_avail: FULL(0.9, 0.7, 1.0),
  });
  pulse.reset();
  const s = pulse.schedule({ base_dir: dir, horizon: 24, duration_min: 60,
                             min_online: 0.5 });
  assert.equal(s.ok, true, s.error);
  // alpha is wholly unknown → counted as unknown_bees, NOT as 0 bees
  assert.equal(s.windows[0].unknown_bees, 1);
  // expectation is beta's alone: 0.7 lower bound, not 0.7 shared with a "0"
  assert.ok(Math.abs(s.windows[0].expected_online.lo - 0.7) < 0.01);
});

test('schedule: every candidate unknown → honest insufficient refusal', (t) => {
  const dir = tmpDir(t);
  writeArtifacts(dir, {
    alpha_avail: range(168, () => ({ p: null, lo: null, hi: null, n: 1 })),
    beta_avail: range(168, () => ({ p: null, lo: null, hi: null, n: 1 })),
  });
  pulse.reset();
  const s = pulse.schedule({ base_dir: dir, horizon: 24 });
  assert.equal(s.ok, false);
  assert.equal(s.refusal, 'insufficient_profile');
});

test('schedule: expired forecast refuses before ranking anything', (t) => {
  const dir = tmpDir(t);
  const origin = Date.now() - 50 * HOUR;
  writeArtifacts(dir, { origin_ms: origin, valid_ms: origin + 36 * HOUR });
  pulse.reset();
  const s = pulse.schedule({ base_dir: dir, horizon: 24 });
  assert.equal(s.ok, false);
  assert.equal(s.refusal, 'forecast_unavailable');
  assert.match(s.error, /expired/);
});

test('schedule: duration must fit the horizon; node filter narrows candidates', (t) => {
  const dir = tmpDir(t);
  writeArtifacts(dir, { alpha_avail: FULL(0.9, 0.7, 1.0),
                        beta_avail: FULL(0.5, 0.3, 0.7) });
  pulse.reset();
  const too_long = pulse.schedule({ base_dir: dir, horizon: 4, duration_min: 600 });
  assert.equal(too_long.refusal, 'duration_exceeds_horizon');

  // one bee, one hour → its lower bound alone; min_online 0.25 lets a
  // 0.3-bound bee qualify (the knob exists for exactly this)
  pulse.reset();
  const only_beta = pulse.schedule({ base_dir: dir, horizon: 24, node: 'beta',
                                     min_online: 0.25 });
  assert.equal(only_beta.ok, true, only_beta.error);
  assert.equal(only_beta.candidates, 1);
  assert.ok(Math.abs(only_beta.windows[0].expected_online.lo - 0.3) < 0.01);

  pulse.reset();
  const ghost = pulse.schedule({ base_dir: dir, horizon: 24, node: 'ghost' });
  assert.equal(ghost.ok, false);
  assert.equal(ghost.refusal, 'insufficient_profile');
  assert.match(ghost.error, /no availability profile for ghost/);
});

test('GET /api/pulse/schedule → 200 with windows or a labelled refusal', async (t) => {
  const dir = routesDir(t);
  writeArtifacts(dir, { alpha_avail: FULL(0.9, 0.7, 1.0),
                        beta_avail: FULL(0.5, 0.3, 0.7) });
  await withRoutes(t, dir, async (base) => {
    const r = await fetch(base + '/api/pulse/schedule?horizon=24&duration_min=60');
    assert.equal(r.status, 200);
    const j = await r.json();
    assert.equal(j.ok, true);
    assert.ok(j.windows.length >= 1);
    assert.ok(j.windows[0].expected_online.lo >= 1);
    assert.ok(j.law);
  });
});

test('reset clears the module state', (t) => {
  const dir = tmpDir(t);
  writeArtifacts(dir);
  pulse.reset();
  assert.ok(pulse.load({ base_dir: dir }));
  pulse.reset();
  // after reset the next load re-stats (force bypasses the retry window)
  assert.ok(pulse.load({ base_dir: dir, force: true }));
});

// ---- the routes: honest refusals, never a 500 -------------------------------

async function withRoutes(t, dir, fn) {
  const prev = process.env.HIVV_DATA_DIR;
  process.env.HIVV_DATA_DIR = path.dirname(dir);   // baseDir() = <env>/hivv-pulse
  pulse.reset();                                   // the cache is process-wide
  const app = require('express')();
  app.use('/api/pulse', PulseRoutes);
  const srv = app.listen(0, '127.0.0.1');
  await new Promise(r => srv.once('listening', r));
  const base = `http://127.0.0.1:${srv.address().port}`;
  try {
    await fn(base);
  } finally {
    srv.close();
    if (prev === undefined) delete process.env.HIVV_DATA_DIR;
    else process.env.HIVV_DATA_DIR = prev;
    pulse.reset();
  }
}

// fixtures live in <root>/hivv-pulse so dataDir() resolves to <root>
function routesDir(t) {
  const root = tmpDir(t);
  const dir = path.join(root, 'hivv-pulse');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

test('GET /api/pulse/status → 200 loaded (or an honest absent)', async (t) => {
  const dir = routesDir(t);
  writeArtifacts(dir);
  await withRoutes(t, dir, async (base) => {
    const r = await fetch(`${base}/api/pulse/status`);
    assert.equal(r.status, 200);
    const j = await r.json();
    assert.equal(j.ok, true);
    assert.equal(j.state, 'loaded');
    assert.equal(j.model, 'seasonal_baseline');
  });
});

test('GET /api/pulse/status with no artifacts → 200 absent + reason', async (t) => {
  const dir = routesDir(t);                        // empty dir, no files
  await withRoutes(t, dir, async (base) => {
    const r = await fetch(`${base}/api/pulse/status`);
    assert.equal(r.status, 200);                   // a state, not a server fault
    const j = await r.json();
    assert.equal(j.state, 'absent');
    assert.ok(j.error);
  });
});

test('GET /api/pulse/forecast slices and clamps; node rides along', async (t) => {
  const dir = routesDir(t);
  writeArtifacts(dir, { origin_ms: Date.now() - 2 * HOUR });
  await withRoutes(t, dir, async (base) => {
    const r = await fetch(`${base}/api/pulse/forecast?horizon=4&node=alpha`);
    assert.equal(r.status, 200);
    const j = await r.json();
    assert.equal(j.ok, true);
    assert.equal(j.valid, true);
    assert.equal(j.hours, 4);
    assert.equal(j.offset_hours, 2);
    assert.equal(j.node.node_id, 'alpha');
    const miss = await (await fetch(`${base}/api/pulse/forecast?node=ghost`)).json();
    assert.match(miss.node.error, /no profile for ghost/);
  });
});

test('expired forecast → ok:false + reason, still 200', async (t) => {
  const dir = routesDir(t);
  const origin = Date.now() - 50 * HOUR;
  writeArtifacts(dir, { origin_ms: origin, valid_ms: origin + 36 * HOUR });
  await withRoutes(t, dir, async (base) => {
    const r = await fetch(`${base}/api/pulse/forecast`);
    assert.equal(r.status, 200);
    const j = await r.json();
    assert.equal(j.ok, false);
    assert.equal(j.valid, false);
    assert.match(j.error, /expired/);
  });
});

test('GET /api/pulse/node/:id → profile or honest 200 refusal', async (t) => {
  const dir = routesDir(t);
  writeArtifacts(dir);
  await withRoutes(t, dir, async (base) => {
    const ok = await (await fetch(`${base}/api/pulse/node/alpha`)).json();
    assert.equal(ok.ok, true);
    assert.equal(ok.availability.length, 168);
    const no = await (await fetch(`${base}/api/pulse/node/ghost`)).json();
    assert.equal(no.ok, false);
    assert.match(no.error, /no profile for ghost/);
  });
});
