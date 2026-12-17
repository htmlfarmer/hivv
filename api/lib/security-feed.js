// api/lib/security-feed.js — WHO IS KNOCKING, in a window you can read.
//
// WHY THIS EXISTS
// ──────────────
// Every security number the site could show was a SINCE-BOOT TOTAL.
// "28,669 requests" cannot tell you that someone is hammering /v1 right now,
// and the events that matter most — a loop-shield 409, an MCP handshake from
// an unknown host, a rate-limit trip — existed only as console.log lines that
// nobody reads. This module turns the edge into a feed:
//
//   * RING      — the last 500 NOTABLE events (4xx/5xx + named notes)
//   * BUCKETS   — 90 one-minute buckets, so every panel can show a RATE and a
//                 sparkline instead of a cumulative total
//   * CLIENTS   — a bounded per-IP rollup: volume, failures, last seen
//   * NOTES     — named events from the sites that used to only log
//
// ONE HOOK, O(1), NO DATABASE. api/lib/edge.js already runs a `finish` handler
// for every API response — that is the only write path for HTTP rows. A local
// install with no Postgres gets the whole feed; a restart empties it, which is
// the truth (the events happened before this process existed).
//
// TWO PROJECTIONS, ONE LAW (the same one routes/live-routes.js keeps):
//   * PUBLIC  — status, endpoint, counts, rates. NO ip, NO principal,
//               NO user-agent, NO detail text. Endpoints are the public
//               surface of the API; addresses are not.
//   * OPERATOR — everything, because debugging an attack needs the address.
// The bus is public by construction (`/api/live/stream` has no auth), so what
// rides `emitSecurity` is the PUBLIC half and nothing else — the ip never
// leaves this module on that path.
//
// NOTHING HERE MAY THROW. An observability layer that can take a request down
// has inverted the relationship it exists to serve.

'use strict';

const liveBus = require('./live-bus');

const RING_MAX = 500;
const NOTE_MAX = 300;
const BUCKET_MS = 60_000;
const BUCKET_COUNT = 90;              // 90 minutes of one-minute buckets
const CLIENT_MAX = 2000;
const CLIENT_TTL_MS = 6 * 3600_000;   // a talker quiet for 6h is forgotten

// The NAMED vocabulary. A note outside this set is dropped — the feed can
// never become a free-form pipe, and a caller can never smuggle a sentence
// through it (the REFRESH_TOPICS / THINK_PHASES law, applied here).
const NOTE_KINDS = new Set([
  'auth', 'rate_limit', 'policy', 'loop', 'ssrf', 'mcp', 'a2a',
  'bridge', 'sandbox', 'guard', 'egress',
]);

// Statuses that deserve the LIVE WIRE. Plain 400/404 stay in the ring and the
// buckets — a scanner throwing 404s must not be able to push every other line
// off a 30-line panel — but an auth failure, a rate limit or a 5xx is news.
const WIRE_STATUS = new Set([401, 403, 408, 413, 429, 500, 502, 503, 504]);

const ring = [];      // notable http rows + named notes, oldest first
const notes = [];     // named notes only (the operator's "who knocked" list)
const buckets = new Map();   // minuteEpoch -> { n, notable, by_status: {} }
const clients = new Map();   // ip -> { n, notable, last, client }

// ── helpers ────────────────────────────────────────────────────────────────
function _str(v, max) {
  return typeof v === 'string' && v ? v.slice(0, max) : undefined;
}
function _num(v) {
  const n = Number(v);
  return Number.isFinite(n) ? Math.round(n) : undefined;
}
/** Slugs only — a note's class is a token, never a sentence. */
function _slug(v) {
  const s = typeof v === 'string' ? v.toLowerCase().trim() : '';
  return /^[a-z0-9_]{1,32}$/.test(s) ? s : undefined;
}
function _minute(at) {
  return Math.floor(at / BUCKET_MS) * BUCKET_MS;
}
function _bucket(at) {
  const key = _minute(at);
  let b = buckets.get(key);
  if (!b) {
    b = { n: 0, notable: 0, by_status: {} };
    buckets.set(key, b);
    // Prune: keep the window, and never grow past it even if the clock jumps.
    const cutoff = _minute(Date.now()) - (BUCKET_COUNT - 1) * BUCKET_MS;
    for (const k of buckets.keys()) if (k < cutoff) buckets.delete(k);
    if (buckets.size > BUCKET_COUNT * 2) {
      const sorted = [...buckets.keys()].sort((a, z) => a - z);
      for (const k of sorted.slice(0, sorted.length - BUCKET_COUNT)) buckets.delete(k);
    }
  }
  return b;
}
function _client(ip) {
  if (!ip) return null;
  const now = Date.now();
  let c = clients.get(ip);
  if (!c) {
    if (clients.size >= CLIENT_MAX) {
      // Evict the quietest first — a flooder is LOUD, a victim is quiet, and
      // forgetting the loud one would delete exactly the row we want.
      let oldest = null;
      let oldestLast = Infinity;
      for (const [k, v] of clients) {
        if (v.last < oldestLast) { oldestLast = v.last; oldest = k; }
      }
      if (oldest !== null) clients.delete(oldest);
    }
    c = { n: 0, notable: 0, last: now, client: undefined };
    clients.set(ip, c);
  }
  if (now - c.last > CLIENT_TTL_MS) { c.n = 0; c.notable = 0; }
  c.last = now;
  return c;
}

// ── write paths ────────────────────────────────────────────────────────────

/**
 * Every API response, from the edge. The ONLY HTTP write path.
 * @param {object} f status · method · endpoint · ip · client · ms
 */
function record(f = {}) {
  try {
    const status = _num(f.status);
    const endpoint = _str(f.endpoint, 120) || 'unknown';
    const ip = _str(f.ip, 45);
    const at = Date.now();
    const notable = status !== undefined && status >= 400;

    const b = _bucket(at);
    b.n += 1;
    if (notable) {
      b.notable += 1;
      const key = String(status);
      b.by_status[key] = (b.by_status[key] || 0) + 1;
    }

    const c = _client(ip);
    if (c) {
      c.n += 1;
      if (notable) c.notable += 1;
      if (f.client) c.client = _str(f.client, 32);
    }

    if (!notable) return;

    const row = {
      at, kind: 'http', status, endpoint,
      method: _str(f.method, 8),
      ip, client: _str(f.client, 32),
      ms: _num(f.ms),
    };
    ring.push(row);
    if (ring.length > RING_MAX) ring.shift();

    if (WIRE_STATUS.has(status)) {
      liveBus.emitSecurity({
        category: 'http', status, endpoint, class: _wireClass(status),
      });
    }
  } catch (_e) { /* measurement must never break a response */ }
}

function _wireClass(status) {
  if (status >= 500) return 'upstream_5xx';
  if (status === 401 || status === 403) return 'auth';
  if (status === 429) return 'rate_limited';
  if (status === 413) return 'body_too_large';
  return 'client_4xx';
}

/**
 * A NAMED event from a site that used to only console.log it.
 * @param {string} kind  one of NOTE_KINDS
 * @param {object} f     status · endpoint · ip · client · class · detail
 *                       (detail stays HERE — it never rides the public bus)
 */
function note(kind, f = {}) {
  try {
    const k = typeof kind === 'string' ? kind.toLowerCase() : '';
    if (!NOTE_KINDS.has(k)) return;
    const at = Date.now();
    const endpoint = _str(f.endpoint, 120);
    const ip = _str(f.ip, 45);
    const cls = _slug(f.class) || k;

    const row = {
      at, kind: k, status: _num(f.status), endpoint, ip,
      client: _str(f.client, 32), class: cls,
      detail: _str(f.detail, 200),
    };
    notes.push(row);
    if (notes.length > NOTE_MAX) notes.shift();
    ring.push(row);
    if (ring.length > RING_MAX) ring.shift();

    const b = _bucket(at);
    b.notable += 1;   // a named event is notable by definition

    const c = _client(ip);
    if (c) { c.n += 1; c.notable += 1; if (f.client) c.client = _str(f.client, 32); }

    liveBus.emitSecurity({
      category: k, status: row.status, endpoint, class: cls, verdict: _slug(f.verdict),
    });
  } catch (_e) { /* never break the site that reported it */ }
}

// ── read path ──────────────────────────────────────────────────────────────

/** The minute buckets for the last `windowMinutes`, oldest first. */
function series(windowMinutes = 60) {
  const mins = Math.max(1, Math.min(BUCKET_COUNT, Number(windowMinutes) || 60));
  const nowMin = _minute(Date.now());
  const start = nowMin - (mins - 1) * BUCKET_MS;
  const out = [];
  for (let t = start; t <= nowMin; t += BUCKET_MS) {
    const b = buckets.get(t);
    out.push({ m: t, n: b ? b.n : 0, notable: b ? b.notable : 0 });
  }
  return out;
}

/**
 * The projection. `view: 'public' | 'operator'`.
 * Public rows carry NO ip, NO client, NO detail — by construction, not by
 * hope: the public row is rebuilt field by field.
 */
function snapshot({ view = 'public', windowMinutes = 60, limit = 40 } = {}) {
  const operator = view === 'operator';
  const take = Math.max(1, Math.min(200, Number(limit) || 40));
  const mins = series(windowMinutes);
  const now = Date.now();
  const windowMs = mins.length * BUCKET_MS;

  let rateNum = 0;
  let notableNum = 0;
  const byStatus = {};
  for (const b of mins) { rateNum += b.n; notableNum += b.notable; }
  for (let i = Math.max(0, ring.length - 500); i < ring.length; i++) {
    const r = ring[i];
    if (r.kind === 'http' && r.status) {
      const k = String(r.status);
      byStatus[k] = (byStatus[k] || 0) + 1;
    }
  }

  const topEndpoints = {};
  for (const r of ring) {
    if (r.kind !== 'http' || !r.status || r.status < 400) continue;
    const k = (r.endpoint || 'unknown') + ' · ' + r.status;
    topEndpoints[k] = (topEndpoints[k] || 0) + 1;
  }

  const recent = ring.slice(-take).map((r) => {
    const row = {
      at: r.at, kind: r.kind, status: r.status,
      endpoint: r.endpoint, class: r.class,
    };
    if (operator) {
      row.ip = r.ip;
      row.client = r.client;
      row.method = r.method;
      row.ms = r.ms;
      row.detail = r.detail;
    }
    return row;
  }).reverse();

  const out = {
    window_minutes: mins.length,
    buckets: mins,
    rate_per_min: windowMs ? Math.round((rateNum / mins.length) * 10) / 10 : null,
    notable_per_min: windowMs ? Math.round((notableNum / mins.length) * 10) / 10 : null,
    notable_total: notableNum,
    by_status: byStatus,
    top_endpoints: Object.entries(topEndpoints)
      .sort((a, b) => b[1] - a[1]).slice(0, 20)
      .map(([k, n]) => { const [endpoint, status] = k.split(' · '); return { endpoint, status: Number(status), n }; }),
    recent,
    buffer: { ring: ring.length, ring_max: RING_MAX, notes: notes.length, note_max: NOTE_MAX },
  };

  if (operator) {
    out.top_clients = [...clients.values()]
      .map((c, i) => ({ i, c }))
      .sort((a, b) => (b.c.notable - a.c.notable) || (b.c.n - a.c.n))
      .slice(0, 30)
      .map(({ c }) => {
        // the KEY is the ip — rebuild the row explicitly so the public path
        // can never inherit it by spreading an object that has one
        const entry = [...clients.entries()].find(([, v]) => v === c);
        return {
          ip: entry ? entry[0] : null,
          n: c.n, notable: c.notable, last: c.last, client: c.client || null,
        };
      });
    out.notes = notes.slice(-take).map((r) => ({
      at: r.at, kind: r.kind, status: r.status, endpoint: r.endpoint,
      ip: r.ip, class: r.class, detail: r.detail || null,
    })).reverse();
    out.clients_seen = clients.size;
  }

  return out;
}

function stats() {
  return {
    ring: ring.length, ring_max: RING_MAX,
    notes: notes.length, buckets: buckets.size, clients: clients.size,
  };
}

function _reset() {
  ring.length = 0;
  notes.length = 0;
  buckets.clear();
  clients.clear();
}

module.exports = {
  record, note, series, snapshot, stats,
  NOTE_KINDS, WIRE_STATUS, RING_MAX, BUCKET_COUNT, BUCKET_MS, CLIENT_MAX,
  _reset,          // tests only
  _minute,         // tests only — the bucket key must be a whole minute
};
