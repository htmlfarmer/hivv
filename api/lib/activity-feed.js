// api/lib/activity-feed.js — "what is the hive doing right now".
//
// ── WHY IT EXISTS (the bug it fixes) ───────────────────────────────────────
// `/api/activity/recent` selected from `activity_log`, a table that has
// never existed, and swallowed the error into `{ events: [] }`. Both
// consumers — system.html's "Recent Activity" card and hivv-page.html's feed
// — rendered an empty list forever. The real counterpart, `problem_activity`,
// has 8 rows, all from 2026-08-23, and the `POST /api/activity/log` its
// worker (public_html/hivv_worker.py:80) calls does not exist either: the
// problems subsystem went quiet and the endpoint never noticed.
//
// So this is a NEW assembly over four sources that ARE writing, right now.
//
// ── THE LAWS ───────────────────────────────────────────────────────────────
//   * ONE SHAPE. Every source maps onto the same envelope, so a consumer
//     never has to know which table it came from.
//   * PER-SOURCE DEGRADATION. A source that is missing, un-migrated or
//     broken is dropped and logged; it never 500s the door and never takes
//     the other three down with it. One dead source is one gap, not a blank
//     page — the lesson the observatory doors were written on.
//   * NO SOURCE OWNS THE FEED. Each contributes at most ceil(limit/2) events,
//     so a burst in one stream (a browser test filing 80 draft proposals, a
//     policy burst) cannot bury the other three. Merged, sorted, truncated.
//   * PUBLIC-SAFE BY CONSTRUCTION. Nothing here selects a principal's request,
//     an IP, a payload or a prompt. Policy actors are shortened the way
//     GET /api/policy/audit already shortens them for a non-admin — that is
//     the rule the audit door set, and this public door keeps it.
//   * NULL MEANS NO DATA. A field a source does not carry is null, never ''.
//   * LOCAL-FIRST. `pool === null` → an empty feed, not a throw.

'use strict';

const DEFAULT_LIMIT = 15;
const MAX_LIMIT = 100;
const ACTOR_CHARS = 14;   // matches policy-routes /audit truncation

const SOURCES = ['policy', 'incident', 'proposal', 'honey'];

function _limit(v) {
  const n = parseInt(v, 10);
  if (!Number.isFinite(n)) return DEFAULT_LIMIT;
  return Math.min(Math.max(n, 1), MAX_LIMIT);
}

/** An identity is not a headline: 14 chars, then an ellipsis. */
function _who(v, max = ACTOR_CHARS) {
  if (v === null || v === undefined || v === '') return null;
  const s = String(v);
  return s.length > max ? s.slice(0, max) + '…' : s;
}

/** Epoch ms from whatever the driver handed back. null when unparseable. */
function _ms(v) {
  if (v === null || v === undefined || v === '') return null;
  if (v instanceof Date) return Number.isFinite(v.getTime()) ? v.getTime() : null;
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  const s = String(v).trim();
  if (/^\d+$/.test(s)) return Number(s);            // bigint epoch (proposals)
  const t = Date.parse(s);
  return Number.isFinite(t) ? t : null;
}

function _iso(ms) {
  return ms === null ? null : new Date(ms).toISOString();
}

function _json(v) {
  if (v && typeof v === 'object') return v;
  if (typeof v === 'string' && v.trim()) {
    try { return JSON.parse(v); } catch (_e) { return null; }
  }
  return null;
}

// The YES/NO/MAYBE the whole protocol speaks. A feed item that a reader can
// only colour by guessing is a feed item that will be coloured wrongly.
function _gateFor(verdict) {
  if (verdict === 'allow' || verdict === 'yes') return 'yes';
  if (verdict === 'deny' || verdict === 'no') return 'no';
  return 'maybe';
}

// ── source 1 · policy decisions ────────────────────────────────────────────
// The hash-chained gate ledger. ask/deny are the decisions a human is part
// of; allow is the fast path — all three are honest activity and all three
// belong in the feed.
function _policy(row) {
  const action = _json(row.action) || {};
  const time = _ms(row.ts);
  const verdict = String(row.verdict || 'unknown');
  return {
    id: 'policy:' + row.id,
    source: 'policy',
    event_type: 'policy_' + verdict,
    who: _who(row.actor),
    what: action.capability ? action.capability + ' → ' + verdict
                            : 'gate ' + verdict,
    detail: ['rule ' + (row.rule || 'unknown'),
             row.risk !== null && row.risk !== undefined ? 'risk ' + row.risk : null]
      .filter(Boolean).join(' · '),
    gate: _gateFor(verdict),
    severity: null,
    time,
    created_at: _iso(time),
    ref: '/api/policy/audit',
  };
}

// ── source 2 · incidents ───────────────────────────────────────────────────
// health of the network, deduped per (node, type) by GUARD before it lands.
function _incident(row) {
  const time = _ms(row.detected_at);
  const state = String(row.state || 'unknown');
  return {
    id: 'incident:' + row.id,
    source: 'incident',
    event_type: 'incident_' + state,
    who: _who(row.node_id) || 'hub',
    what: row.title || row.incident_type || 'incident',
    detail: [row.incident_type, row.severity, state].filter(Boolean).join(' · '),
    // active = something is wrong and nobody has closed it → attention.
    gate: state === 'resolved' || state === 'dismissed' ? 'yes' : 'maybe',
    severity: row.severity || null,
    time,
    created_at: _iso(time),
    ref: '/incidents',
  };
}

// ── source 3 · proposals ───────────────────────────────────────────────────
//
// Only TWO events, from two real timestamp columns: filed (created_at) and
// merged (merged_at). The per-gate / per-vote derivation already lives in
// GET /api/proposals/activity and is richer than this feed needs — copying
// it here would be a second implementation waiting to drift from the first.
//
// Hostile-testing rows are excluded exactly as /api/proposals excludes them:
// recorded, never published.
function _proposalEvents(row) {
  const out = [];
  const brief = {
    id: 'proposal:' + row.id,
    source: 'proposal',
    who: _who(row.node_id || row.principal),
    severity: null,
    ref: '/proposals',
  };
  const title = row.title || row.id;
  const mk = (kind, ms, what, gate) => ({
    ...brief,
    id: brief.id + ':' + kind,
    event_type: 'proposal_' + kind,
    what,
    detail: [row.type, row.state].filter(Boolean).join(' · '),
    gate,
    time: ms,
    created_at: _iso(ms),
  });

  const filed = _ms(row.created_at);
  if (filed !== null) out.push(mk('filed', filed, title, 'maybe'));

  const merged = _ms(row.merged_at);
  if (merged !== null) out.push(mk('merged', merged, title, 'yes'));

  return out;
}

// ── source 4 · honey ───────────────────────────────────────────────────────
// What bees earned. online_minute is excluded on purpose: 33,505 rows in the
// last week would drown every other voice — availability is PULSE's series,
// not an activity feed. proposal_merged is excluded because the proposal
// source already reports that same merge; two rows for one event is noise.
function _honey(row) {
  const time = _ms(row.created_at);
  const amount = Number(row.amount);
  return {
    id: 'honey:' + row.id,
    source: 'honey',
    event_type: 'honey_' + row.kind,
    who: _who(row.node_id),
    what: (Number.isFinite(amount) ? '+' + amount + ' honey · ' : '') + row.kind,
    detail: 'contribution',
    gate: 'yes',
    severity: null,
    time,
    created_at: _iso(time),
    ref: '/hive/leaderboard',
  };
}

// ── the queries ────────────────────────────────────────────────────────────
// Each returns rows; the mapper above turns them into the one envelope. A
// mapper returns either a single event or an array of events.
// Column lists are explicit — `SELECT *` would drag principals and payloads
// into a public response the first time someone added a column.
const FETCH = {
  policy: {
    sql: `SELECT id, ts, actor, action, verdict, rule, risk
            FROM hivv_audit ORDER BY id DESC LIMIT $1`,
    map: _policy,
  },
  incident: {
    sql: `SELECT id, incident_type, severity, state, node_id, title, detected_at
            FROM hivv_incidents ORDER BY detected_at DESC LIMIT $1`,
    map: _incident,
  },
  proposal: {
    sql: `SELECT id, title, type, state, node_id, principal, created_at, merged_at
            FROM hivv_proposals
           WHERE NOT COALESCE(red_team, false)
           ORDER BY created_at DESC LIMIT $1`,
    map: _proposalEvents,
  },
  honey: {
    sql: `SELECT id, node_id, kind, amount, created_at
            FROM hivv_honey_events
           WHERE kind <> 'online_minute' AND kind <> 'proposal_merged'
           ORDER BY created_at DESC LIMIT $1`,
    map: _honey,
  },
};

/**
 * Build the feed.
 *
 * @param {object|null} pgPool  the gateway pool, or null in local mode
 * @param {number|string} [limit]
 * @returns {Promise<{count:number, events:Array, sources:Object}>}
 */
async function recent(pgPool, limit) {
  const lim = _limit(limit);
  // No source may own more than half the feed — see the law at the top.
  const cap = Math.max(1, Math.ceil(lim / 2));
  const sources = Object.fromEntries(SOURCES.map(s => [s, 0]));
  const events = [];

  if (!pgPool) return { count: 0, events, sources };

  await Promise.all(SOURCES.map(async (name) => {
    const spec = FETCH[name];
    try {
      const r = await pgPool.query(spec.sql, [cap]);
      const rows = Array.isArray(r?.rows) ? r.rows : [];
      const mapped = [];
      for (const row of rows) {
        // A mapper may return ONE event or an ARRAY of them: a proposal
        // carries a filed timestamp AND a merged one, and both belong in the
        // feed. Returning the array as if it were an event would push an
        // Array object into the response (Object.keys → ['0']).
        const ev = spec.map(row);
        if (Array.isArray(ev)) { for (const e of ev) if (e) mapped.push(e); }
        else if (ev) mapped.push(ev);
      }
      // The cap is enforced HERE as well as in the LIMIT, because a source
      // can map one row into several events — a proposal carries a filed
      // timestamp AND a merged one, so 8 rows were 16 events and the share
      // its LIMIT promised was quietly doubled.
      const accepted = mapped.slice(0, cap);
      for (const ev of accepted) events.push(ev);
      sources[name] = accepted.length;
    } catch (e) {
      // Degraded, not dead: this source contributes nothing this tick and
      // the other three still answer. Loud enough to find, quiet enough to
      // survive a table a box has not migrated yet.
      console.warn('[ACTIVITY] source ' + name + ' unavailable:', e.message);
      sources[name] = 0;
    }
  }));

  events.sort((a, b) => (b.time || 0) - (a.time || 0));
  const out = events.slice(0, lim);
  return { count: out.length, events: out, sources };
}

module.exports = { recent, SOURCES, FETCH, DEFAULT_LIMIT, MAX_LIMIT,
                   _limit, _ms, _who, _proposalEvents };
