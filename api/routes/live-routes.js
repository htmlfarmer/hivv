// api/routes/live-routes.js — the instant half of the LIVE section.
// ---------------------------------------------------------------------------
//   GET /api/live/stream   SSE: incoming requests · routing decisions ·
//                          results, as they happen (replays the ring first,
//                          so a fresh page opens onto the last few seconds)
//   GET /api/live/recent   JSON: the same events for pages/tests that do
//                          not hold a stream open
//
// PUBLIC BY CONSTRUCTION — the events are public-safe fields only (see
// lib/live-bus.js: allowlisted primitives, error_class never error text),
// so this door needs no auth and can never 401 in a browser.
//
// SSE law (learned the hard way, 2026-11-14): every frame separated by a
// blank line (\n\n). The heartbeat comment keeps chatty proxies from
// idling the connection out.

const express = require('express');
const crypto = require('crypto');
const bus = require('../lib/live-bus');
const telemetry = require('../lib/telemetry');
const errorLog = require('../lib/error-log');
const securityFeed = require('../lib/security-feed');   // windowed, IP-bearing

const router = express.Router();

// ── the operator check, as a VALUE ─────────────────────────────────────────
// Same idiom as routes/guard-routes.js: the public projection TELLS a caller
// whether the gated one would open, so a browser asks once, gets 200, and
// never fires a request that can only 401 (console law — a failing request
// that serves no purpose is noise, not graceful degradation).
function _loadControlToken() {
  if (process.env.HIVV_CONTROL_TOKEN) return process.env.HIVV_CONTROL_TOKEN;
  try {
    const fs = require('fs');
    const path = require('path');
    const t = fs.readFileSync(path.join(__dirname, '..', '.control-token'), 'utf8').trim();
    return t || '';
  } catch (_e) { return ''; }
}
const CONTROL_TOKEN = _loadControlToken();

async function isOperator(req) {
  const ip = req.ip || req.connection?.remoteAddress || '';
  if (ip.includes('127.0.0.1') || ip.includes('::1') || ip.includes('localhost')) return true;
  const token = req.headers['x-control-token'] || req.query?.token;
  if (CONTROL_TOKEN && token) {
    try {
      const a = Buffer.from(CONTROL_TOKEN);
      const b = Buffer.from(token);
      if (a.length === b.length && crypto.timingSafeEqual(a, b)) return true;
    } catch (_e) { /* fall through */ }
  }
  if (req.session?.userId) {
    try {
      const { pool } = require('../server');
      if (pool) {
        const r = await pool.query('SELECT role FROM users WHERE id = $1', [req.session.userId]);
        if (['admin', 'owner'].includes(r.rows[0]?.role)) return true;
      }
    } catch (_e) { /* fall through */ }
  }
  return false;
}
const MAX_STREAMS = 64;
let openStreams = 0;

function sseHead(res) {
  res.status(200).set({
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',   // nginx-style proxies must not buffer us
  });
  if (typeof res.flushHeaders === 'function') res.flushHeaders();
}

router.get('/stream', (req, res) => {
  if (openStreams >= MAX_STREAMS) {
    return res.status(429).json({
      ok: false,
      error: 'live stream capacity reached — use GET /api/live/recent',
    });
  }
  openStreams += 1;
  sseHead(res);

  const write = (ev) => {
    try {
      res.write('event: ' + ev.kind + '\ndata: ' + JSON.stringify(ev) + '\n\n');
    } catch (_e) { /* the socket died mid-write — close handler cleans up */ }
  };

  // Replay first: late joiners see recent life, not an empty feed.
  for (const ev of bus.recent(20)) write(ev);

  const off = bus.subscribe(write);
  const hb = setInterval(() => {
    try { res.write(': hb\n\n'); } catch (_e) {}
  }, 15000);

  let closed = false;
  const done = () => {
    if (closed) return;
    closed = true;
    clearInterval(hb);
    off();
    openStreams = Math.max(0, openStreams - 1);
  };
  req.on('close', done);
  res.on('error', done);
});

router.get('/recent', (req, res) => {
  const n = Math.max(0, Math.min(200, parseInt(req.query.n, 10) || 50));
  res.json(Object.assign({ ok: true, events: bus.recent(n) }, bus.stats()));
});

// ── GET /api/live/security ─────────────────────────────────────────────────
// THE SECURITY POSTURE OF THIS HIVE, IN ONE SCREEN.
//
// Two views, one law — a public door never carries an IP, a principal or an
// error MESSAGE (the taxonomy, never the text), and an operator door carries
// the detail an operator needs to debug an attack.
//
//   no ?view  → the best projection THIS caller is allowed (operator on the
//               box / with the control token / with an admin session, public
//               everywhere else). The page sends no view, so it can never
//               401 — that is the point.
//   ?view=public    counts and taxonomies only
//   ?view=operator  + per-endpoint rejections, the audit tail, the error tail
//   ?view=operator asked WITHOUT the rights → 403, loudly, with nothing
//
// PER-SOURCE DEGRADATION (the observatory law): every source is assembled
// independently. A dead source becomes a `sources` entry with a reason and a
// null field — never a 500, never a panel of empty boxes.
const PUBLIC_LAW = 'public projection: counts and closed taxonomies only — '
  + 'no ip, no principal, no prompt, no error text';

const NOTABLE_STATUS = new Set(['401', '403', '404', '413', '429',
  '500', '502', '503', '504']);

function _statusClass(code) {
  const n = parseInt(code, 10);
  if (!Number.isFinite(n)) return null;
  if (n >= 500) return '5xx';
  if (n >= 400) return '4xx';
  if (n >= 300) return '3xx';
  if (n >= 200) return '2xx';
  return null;
}

/** http_requests_total → status classes (+ the statuses worth naming). */
function _httpBlock(labeled) {
  const classes = { '2xx': 0, '3xx': 0, '4xx': 0, '5xx': 0 };
  const notable = {};
  let total = 0;
  for (const row of labeled) {
    if (row.metric !== 'http_requests_total') continue;
    const n = Number(row.value) || 0;
    const status = String((row.labels && row.labels.status) ?? '');
    total += n;
    const cls = _statusClass(status);
    if (cls) classes[cls] += n;
    if (NOTABLE_STATUS.has(status)) notable[status] = (notable[status] || 0) + n;
  }
  return { total, status_classes: classes, notable };
}

/** The 4xx/5xx rows, per endpoint — operator only (a path can name an id). */
function _httpBreakdown(labeled) {
  const out = [];
  for (const row of labeled) {
    if (row.metric !== 'http_requests_total') continue;
    const status = parseInt(row.labels && row.labels.status, 10);
    if (!Number.isFinite(status) || status < 400) continue;
    out.push({
      endpoint: String((row.labels && row.labels.endpoint) || '?'),
      status,
      n: Number(row.value) || 0,
    });
  }
  return out.sort((a, b) => b.n - a.n).slice(0, 40);
}

/** policy_decisions_total → YES / MAYBE / NO. */
function _policyBlock(labeled) {
  const verdicts = { allow: 0, ask: 0, deny: 0 };
  let total = 0;
  for (const row of labeled) {
    if (row.metric !== 'policy_decisions_total') continue;
    const v = String((row.labels && row.labels.policy_verdict) || '').toLowerCase();
    const n = Number(row.value) || 0;
    total += n;
    if (verdicts[v] !== undefined) verdicts[v] += n;
  }
  return { total, verdicts };
}

/** The live wire's failures — what is going wrong RIGHT NOW. */
function _wireBlock() {
  const events = bus.recent(200);
  const byErrorClass = {};
  let results = 0;
  let failed = 0;
  for (const ev of events) {
    if (ev.kind !== 'result') continue;
    results += 1;
    if (ev.ok === false) failed += 1;
    if (ev.error_class) byErrorClass[ev.error_class] = (byErrorClass[ev.error_class] || 0) + 1;
  }
  return {
    window: events.length,
    ring_max: bus.stats().ring_max,
    results,
    failed,
    by_error_class: byErrorClass,
    note: 'in-memory ring — a gateway restart empties it, which is the truth',
  };
}

router.get('/security', async (req, res) => {
  const operator = await isOperator(req);
  const asked = String(req.query.view || '').toLowerCase();
  if (asked && !['public', 'operator'].includes(asked)) {
    return res.status(400).json({ ok: false, error: "view must be 'public' or 'operator'" });
  }
  if (asked === 'operator' && !operator) {
    return res.status(403).json({
      ok: false,
      error: 'operator view requires a control token or an admin session',
      hint: 'omit ?view to get the projection you are allowed',
    });
  }
  const view = asked === 'operator' || (!asked && operator) ? 'operator' : 'public';
  res.set('Cache-Control', view === 'operator' ? 'private, no-store' : 'public, max-age=5');

  const sources = {};
  const unavailable = {};
  const payload = { ok: true, view, operator, generated_at: new Date().toISOString() };

  // 1 — HTTP status shape (telemetry, in-process, always there).
  try {
    const labeled = telemetry.countersList();
    payload.http = _httpBlock(labeled);
    sources.http = 'telemetry';
    if (view === 'operator') payload.http.by_endpoint = _httpBreakdown(labeled);
  } catch (e) {
    payload.http = null;
    sources.http = 'unavailable';
    unavailable.http = String(e.message).slice(0, 120);
  }

  // 2 — policy verdicts (the only door).
  try {
    payload.policy = _policyBlock(telemetry.countersList());
    sources.policy = 'telemetry';
  } catch (e) {
    payload.policy = null;
    sources.policy = 'unavailable';
    unavailable.policy = String(e.message).slice(0, 120);
  }

  // 3 — the error taxonomy (in-memory, one hour).
  try {
    const sum = errorLog.summary({ windowMs: 3600_000 });
    payload.errors = {
      window_ms: sum.window_ms,
      total: sum.total,
      by_class: sum.by_class,
      buffer_size: sum.buffer_size,
      buffer_max: sum.buffer_max,
    };
    sources.errors = 'error-log';
    if (view === 'operator') {
      payload.errors.by_endpoint = sum.by_endpoint;
      payload.errors.lifetime_by_class = sum.lifetime_by_class;
      try {
        payload.recent_errors = errorLog.recent({ limit: 25 }).map((e) => ({
          at: new Date(e.ts).toISOString(),
          class: e.class,
          endpoint: e.endpoint || null,
          client: e.client || null,
          node: e.node || null,
          message: String(e.message || '').slice(0, 300),
        }));
        sources.recent_errors = 'error-log';
      } catch (e2) {
        unavailable.recent_errors = String(e2.message).slice(0, 120);
      }
    }
  } catch (e) {
    payload.errors = null;
    sources.errors = 'unavailable';
    unavailable.errors = String(e.message).slice(0, 120);
  }

  // 4 — the live wire (memory only, no database needed).
  try {
    payload.wire = _wireBlock();
    sources.wire = 'live-bus';
  } catch (e) {
    payload.wire = null;
    sources.wire = 'unavailable';
    unavailable.wire = String(e.message).slice(0, 120);
  }

  // 5 — GUARD: trust bands + active signal counts (the law rides along).
  try {
    const g = require('../lib/guard');
    const data = await g.overview({ worstLimit: view === 'operator' ? 10 : 0 });
    if (data && data.ok) {
      payload.guard = { bands: data.bands, active_signals: data.active_signals, law: data.law };
      sources.guard = 'guard';
      if (view === 'operator') payload.guard.worst = data.worst;
    } else {
      payload.guard = null;
      sources.guard = 'unavailable';
      unavailable.guard = (data && data.reason) || 'no database';
    }
  } catch (e) {
    payload.guard = null;
    sources.guard = 'unavailable';
    unavailable.guard = String(e.message).slice(0, 120);
  }

  // 6 — THE WINDOW. Rates and buckets, not since-boot totals: 60 one-minute
  // buckets, a per-minute rate, the endpoints being refused right now — and,
  // for an operator, the addresses doing it and the named events (loop shield,
  // MCP handshakes, SSRF refusals, policy denials) that used to be console.log
  // lines nobody read. The projection itself keeps the ip off the public half.
  try {
    payload.window = securityFeed.snapshot({ view, windowMinutes: 60, limit: 40 });
    sources.window = 'security-feed';
  } catch (e) {
    payload.window = null;
    sources.window = 'unavailable';
    unavailable.window = String(e.message).slice(0, 120);
  }

  // 7 — the audit tail (operator only): WHO asked for WHAT, and what the
  // gate said. The hash chain lives in policy.js; this is the read.
  if (view === 'operator') {
    try {
      const { pool } = require('../server');
      if (!pool) {
        unavailable.audit = 'no database';
      } else {
        // `ts`, NOT `created_at` — hivv_audit's clock column is named ts. The
        // first version asked for created_at, the query threw, and per-source
        // degradation swallowed it into unavailable.audit: the door stayed 200
        // (the law held) while the audit tail was simply DEAD. Found by reading
        // the response, not by a test — which is why there is one now.
        const r = await pool.query(
          `SELECT id, actor, action, verdict, rule, risk, ts
             FROM hivv_audit ORDER BY id DESC LIMIT 30`);
        payload.audit = r.rows.map((row) => ({
          id: row.id,
          at: row.ts,
          actor: row.actor,
          action: row.action,
          verdict: row.verdict,
          rule: row.rule,
          risk: row.risk,
        }));
        sources.audit = 'hivv_audit';
      }
    } catch (e) {
      payload.audit = null;
      sources.audit = 'unavailable';
      unavailable.audit = String(e.message).slice(0, 120);
    }
  } else {
    unavailable.audit = 'operator_only';
  }

  payload.sources = sources;
  payload.unavailable = unavailable;
  if (view === 'public') payload.law = PUBLIC_LAW;
  return res.json(payload);
});

module.exports = router;
