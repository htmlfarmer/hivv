// api/lib/obs-advice.js — the RECOMMENDATION engine (plan §8 phase 8 ·
// "intelligent operations", and §10's change-impact questions).
//
// WHAT IT IS — and the three laws that shaped it.
//
//   1. ADVISORY, NEVER A VERDICT. Plan §10 is explicit: the judgement
//      questions (does this raise complexity? hurt performance? introduce
//      security risk?) must be "presented as advisory with reasons, never
//      as a verdict — a low-confidence signal routes to a HUMAN, it does
//      not block." So this module produces EVIDENCE plus a DEEP LINK to
//      where an authorized person acts. It has no write path at all: there
//      is no function here that can approve, deny, dismiss or deploy.
//
//   2. EVERY FINDING CARRIES ITS SOURCE. §0 law 5 — a finding nobody can
//      trace is a decoration. Each entry names the endpoint or lib that
//      produced it and the raw value, so the claim can be argued with.
//
//   3. null IS NO DATA. A source that did not answer contributes NO
//      finding — it never becomes "everything is fine." Silence is not
//      reassurance.
//
// It assembles pieces that already exist but lived in separate doors:
// pulse already recommends a schedule, identity already reports advisory
// problems, SLOs already breach, guard already signals, grants already
// pile up. Nothing used to put them in one list.

'use strict';

// A finding is evidence + advice. `action` is a DEEP LINK — the door never
// performs it. Severity is the finding's own, not a judgement about you.
function finding(o) {
  return {
    id: o.id,
    kind: o.kind,
    severity: o.severity || 'info',
    finding: o.finding,
    recommendation: o.recommendation || '',
    evidence: Array.isArray(o.evidence) ? o.evidence : [],
    action: o.action || null,
  };
}

/** Severity order, so a caller can sort without inventing one. */
const SEV_RANK = { critical: 0, warn: 1, info: 2 };

// ── the individual advisories ─────────────────────────────────────────────
// Each returns an array (possibly empty) and never throws: a source that
// cannot answer yields nothing, not a guess.

async function sloAdvice() {
  try {
    const tel = require('./telemetry');
    const rows = tel.slo() || [];
    return rows.filter((s) => s.status === 'breach').map((s) => finding({
      id: 'slo.' + s.id,
      kind: 'slo',
      severity: 'critical',
      finding: (s.name || s.id) + ' is breaching'
        + (s.burn_rate != null ? ' (burn ' + (Math.round(s.burn_rate * 100) / 100) + ')' : ''),
      recommendation: 'Look at what changed recently — a sustained burn '
        + 'means the target will be missed within its window. Nothing here '
        + 'will auto-mitigate: decide, then act where the link points.',
      evidence: [
        { source: '/api/telemetry/slo', value: 'status=' + s.status },
        { source: 'target', value: String(s.target) },
        { source: 'actual', value: String(s.actual) },
      ],
      action: { label: 'Open the telemetry panel', href: '/command-center.html#health' },
    }));
  } catch (_e) { return []; }
}

async function guardAdvice() {
  try {
    const guard = require('./guard');
    const d = await guard.overview();
    if (!d || d.ok !== true) return [];
    const sigs = d.active_signals || [];
    if (!sigs.length) return [];
    const worst = sigs.slice().sort((a, b) => (b.n || 0) - (a.n || 0))[0];
    return [finding({
      id: 'guard.signals',
      kind: 'guard',
      severity: sigs.some((s) => s.severity === 'critical') ? 'critical'
        : sigs.some((s) => s.severity === 'high') ? 'warn' : 'info',
      finding: sigs.length + ' guard signal kind(s) open'
        + (worst ? ', largest: ' + worst.kind + ' ×' + worst.n : ''),
      recommendation: 'Signals are evidence, not guilt — review and dismiss '
        + 'the false positives so trust can recover. Trust never authorizes '
        + 'anything; the policy gate is still the only door.',
      evidence: sigs.slice(0, 5).map((s) => ({
        source: '/api/guard/overview', value: s.kind + ' ' + s.severity + ' ×' + s.n,
      })),
      action: { label: 'Review signals', href: '/command-center.html#guard',
                cli: 'hivv guard signals' },
    })];
  } catch (_e) { return []; }
}

async function grantsAdvice() {
  try {
    const policy = require('./policy');
    const n = await policy.pendingCount();
    if (n === -1 || n == null || n === 0) return [];   // no data, or nothing pending
    return [finding({
      id: 'policy.pending_grants',
      kind: 'policy',
      severity: n > 100 ? 'warn' : 'info',
      finding: n + ' grant(s) waiting for a human',
      recommendation: 'Each pending grant is a request someone is blocked on. '
        + 'Standing grants clear the recurring ones so the same ask does not '
        + 'come back every session.',
      evidence: [{ source: '/api/policy/stats', value: 'pending=' + n }],
      action: { label: 'Answer the MAYBEs', href: '/command-center.html#policy',
                cli: 'hivv approve --list' },
    })];
  } catch (_e) { return []; }
}

async function pulseAdvice() {
  try {
    const pulse = require('./hivv-pulse');
    const out = [];
    const s = pulse.state();

    // An expired dated forecast is actionable: the model exists but will
    // not answer for a horizon. That is a maintenance task, not a failure.
    if (s && s.state !== 'absent' && s.forecast_valid === false) {
      out.push(finding({
        id: 'pulse.stale_forecast',
        kind: 'pulse',
        severity: 'warn',
        finding: 'the dated forecast has expired (trained '
          + (s.age_days != null ? Math.round(s.age_days) + 'd' : '?') + ' ago)',
        recommendation: 'Refresh the artifacts so PREDICT can answer for a '
          + 'horizon again. Until then only the typical-week profile speaks, '
          + 'and it says so rather than guessing.',
        evidence: [
          { source: '/api/pulse/status', value: 'model=' + (s.model || '—') },
          { source: 'forecast_valid', value: 'false' },
        ],
        action: { label: 'Refresh pulse', href: '/command-center.html',
                  cli: 'python3 ml/pulse_refresh.py' },
      }));
    }

    // The scheduler already computed a recommendation — surface it rather
    // than re-deriving one. This is the one place pulse literally
    // "recommends" (hivv-pulse.js:257) and nothing was showing it.
    try {
      const sched = pulse.schedule({ horizon: 48, duration_min: 60, top: 1 });
      if (sched && sched.ok && Array.isArray(sched.windows) && sched.windows.length) {
        const w = sched.windows[0];
        const eo = (w.expected_online && typeof w.expected_online === 'object')
          ? w.expected_online : { p50: w.expected_online, lo: null };
        const when = w.start_ms ? new Date(w.start_ms) : null;
        out.push(finding({
          id: 'pulse.best_window',
          kind: 'pulse',
          severity: 'info',
          finding: 'best window to run big jobs: '
            + (when ? when.toISOString().slice(0, 16).replace('T', ' ') : 'soon')
            + ' — ' + (eo.p50 != null ? eo.p50 + ' bees expected' : 'capacity unknown'),
          recommendation: 'Non-urgent work scheduled here competes for less. '
            + 'This is a suggestion from the forecast, not a reservation — '
            + 'nothing is held on your behalf.',
          evidence: [
            { source: '/api/pulse/schedule', value: 'expected_online=' + JSON.stringify(eo) },
          ],
          action: { label: 'See the forecast', href: '/observatory/#predict' },
        }));
      }
    } catch (_e) { /* no schedule → no finding */ }

    return out;
  } catch (_e) { return []; }
}

async function fleetAdvice(ctx) {
  try {
    const orch = ctx && ctx.orchestrator;
    if (!orch || !orch.nodes) return [];
    const nodes = Array.from(orch.nodes.values());
    if (!nodes.length) return [];
    const isLive = typeof orch.isLive === 'function' ? (n) => orch.isLive(n)
      : (n) => n.status !== 'offline';
    const offline = nodes.filter((n) => !isLive(n));
    if (!offline.length) return [];
    return [finding({
      id: 'fleet.offline',
      kind: 'fleet',
      severity: offline.length === nodes.length ? 'critical' : 'warn',
      finding: offline.length + ' of ' + nodes.length + ' registered bees not answering',
      recommendation: 'An offline bee still occupies a slot in the roster and '
        + 'may be holding a lease. Check whether it is down or simply not '
        + 'volunteering — those are different problems.',
      evidence: offline.slice(0, 5).map((n) => ({
        source: '/api/control/nodes',
        value: (n.name || n.node_id) + ' last_seen='
          + (n.last_heartbeat ? new Date(n.last_heartbeat).toISOString().slice(11, 19) : '?'),
      })),
      action: { label: 'Open the roster', href: '/observatory/#network',
                cli: 'hivv nodes' },
    })];
  } catch (_e) { return []; }
}

async function latencyAdvice() {
  try {
    const tel = require('./telemetry');
    if (typeof tel.histogramsList !== 'function') return [];
    const rows = tel.histogramsList() || [];
    const slow = rows.filter((h) => h && h.p95 != null && h.p95 > 10000)
      .sort((a, b) => b.p95 - a.p95).slice(0, 3);
    return slow.map((h) => finding({
      id: 'latency.' + String(h.metric || 'unknown').replace(/[^a-z0-9_.]/gi, '_'),
      kind: 'latency',
      severity: 'warn',
      finding: String(h.metric || 'metric') + ' p95 is ' + Math.round(h.p95) + 'ms',
      recommendation: 'A p95 above ten seconds usually means a slow upstream '
        + 'or a queue, not a slow handler. Check which model answered before '
        + 'tuning anything.',
      evidence: [
        { source: '/api/telemetry/histograms', value: 'p95=' + Math.round(h.p95) + 'ms' },
        { source: 'samples', value: String(h.count != null ? h.count : '—') },
      ],
      action: { label: 'Inspect the route', href: '/command-center.html#route',
                cli: 'hivv route' },
    }));
  } catch (_e) { return []; }
}

/**
 * The whole advisory list, sorted worst-first.
 *
 * @param {{orchestrator?:object}} ctx
 * @returns {Promise<{ok:true, findings:Array, law:string, ts:number}>}
 * Never throws — a source that dies contributes nothing, and the law line
 * travels with the answer so no consumer can forget what it is holding.
 */
async function advise(ctx = {}) {
  const buckets = await Promise.all([
    sloAdvice(), guardAdvice(), grantsAdvice(), pulseAdvice(),
    fleetAdvice(ctx), latencyAdvice(),
  ]).catch(() => [[]]);
  const findings = buckets.flat().filter(Boolean);

  findings.sort((a, b) => (SEV_RANK[a.severity] ?? 3) - (SEV_RANK[b.severity] ?? 3));

  return {
    ok: true,
    findings,
    counts: {
      critical: findings.filter((f) => f.severity === 'critical').length,
      warn: findings.filter((f) => f.severity === 'warn').length,
      info: findings.filter((f) => f.severity === 'info').length,
    },
    law: 'advisory only — evidence and a deep link, never a verdict, never an action',
    // Phase 8 item 9: post-deploy verification. We can compare a measurement
    // against its TARGET today; a true before/after needs a recorded
    // baseline, and none exists yet — so say so rather than imply one.
    verification: {
      basis: 'measured vs SLO target',
      baseline: null,
      baseline_note: 'no pre-deploy baseline is recorded yet — '
        + 'a real before/after needs one, and inventing it would be a lie',
    },
    ts: Date.now(),
  };
}

module.exports = { advise, finding, SEV_RANK };
