// api/routes/pulse-routes.js — HIVV-PULSE's read surface (plan §6).
//
//   GET /api/pulse/status    — model state + refresh receipt (the watchdog view)
//   GET /api/pulse/forecast  — the dated forecast sliced from now, with bands
//   GET /api/pulse/node/:id  — one bee's typical-week profiles
//
// Public READ, like the honey routes: everything here is counts and metrics
// (the series law — no principal, no prompt, nothing a network graph does
// not already show). PULSE is advisory by law: nothing on this surface
// gates, routes, or authorizes — policy.gate() never reads it.
//
// Refusals answer with { error: <reason> } + 200 (an absent model is a
// STATE, not a server fault — the live-numbers law: null means no data,
// never 0, and a failed fetch must say why).

'use strict';

const express = require('express');
const fs = require('fs');
const path = require('path');
const pulse = require('../lib/hivv-pulse');
const router = express.Router();

router.get('/status', (req, res) => {
  try {
    res.json({ ok: true, ...pulse.state() });
  } catch (e) {                                 // fail-open: never 500 on state
    res.json({ ok: false, state: 'absent', error: e.message });
  }
});

// K2.4 — REALIZED ACCURACY: yesterday's p50 vs today's reality, plus the
// band-coverage calibration number. Refusals answer 200 + {ok:false, need}
// like every other PULSE door — an absent model is a state, not a fault.
// Advisory by law: policy.gate() never reads this.
router.get('/backtest', (req, res) => {
  try {
    const out = pulse.backtest({ steps: Number(req.query.steps) || 24 });
    // backtest may return a Promise (pool path) or a plain object (refusals)
    Promise.resolve(out).then((o) => res.json({ ok: o.ok !== false, ...o }))
      .catch((e) => res.json({ ok: false, state: 'error', error: e.message }));
  } catch (e) {
    res.json({ ok: false, state: 'error', error: e.message });
  }
});

router.get('/forecast', (req, res) => {
  try {
    const horizon = req.query.horizon;
    const f = pulse.forecast({ horizon });
    if (!f.valid) {
      res.json({ ok: false, ...f });
      return;
    }
    const out = { ok: true, ...f };
    if (req.query.node) {
      const prof = pulse.profileOf(String(req.query.node));
      out.node = prof || { error: `no profile for ${req.query.node}` };
    }
    res.json(out);
  } catch (e) {
    res.json({ ok: false, valid: false, error: e.message });
  }
});

// The scheduler (plan §6 / P4): ranked windows or an explicit refusal.
// A refusal is 200 + { ok:false, refusal, error, windows } — the bands travel
// WITH the refusal so an operator sees why nothing was recommended.
router.get('/schedule', (req, res) => {
  try {
    const s = pulse.schedule({
      horizon: req.query.horizon,
      duration_min: req.query.duration_min,
      node: req.query.node,
      top: req.query.top,
      min_online: req.query.min_online,
    });
    res.json({ ok: s.ok, ...s });
  } catch (e) {
    res.json({ ok: false, refusal: 'error', error: e.message });
  }
});

// The bee's lightweight model (plan §5 P5): served raw so a bee can cache
// it in its own state dir and forecast ITSELF with the hub unreachable.
// Absent is a STATE with a reason — a bee that never fetched one gets told
// exactly that, never a 500 and never a fabricated model.
router.get('/gru', (req, res) => {
  try {
    const p = path.join(pulse.baseDir(), 'gru.json');
    const raw = fs.readFileSync(p, 'utf8');
    const art = JSON.parse(raw);              // refuse garbage with a reason
    if (art.schema !== 'hivv-pulse.gru.v1') {
      res.json({ ok: false, error: 'wrong gru schema: ' + art.schema });
      return;
    }
    res.type('application/json').send(raw);   // the artifact as written
  } catch (e) {
    res.json({ ok: false, error: e && e.code === 'ENOENT'
      ? 'no GRU artifact yet — torch trains it during ml/pulse_refresh.py'
      : 'gru unreadable: ' + (e && e.message) });
  }
});

router.get('/node/:id', (req, res) => {
  try {
    const prof = pulse.profileOf(String(req.params.id));
    if (!prof) {
      res.json({ ok: false, error: `no profile for ${req.params.id}` });
      return;
    }
    res.json({ ok: true, ...prof });
  } catch (e) {
    res.json({ ok: false, error: e.message });
  }
});

module.exports = router;
