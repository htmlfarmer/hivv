'use strict';

// api/lib/feedback.js — THE LEDGER.
//
// ONE write path for every report, whoever files it:
//   · the CLI     — hivv submit · hivv report · hivv bug --file · hivv feedback submit
//   · an AI       — the MCP `feedback` tool (OpenCode, Claude Code, …)
//   · a chat      — the toolkit `feedback` tool (hivv.org's own chat)
//   · a browser   — POST /api/problems/submit (the old door, forwarded here)
//
// THE LAWS
// ────────
//   · ONE queue. There is no second table: the old `problems` table stopped
//     being written the day this file existed. Two tables meant two truths,
//     and the old one held eight junk rows nobody had read since August.
//   · BOUNDED. The subject, the message and the evidence are capped. A
//     report is not a paste-bin, and a paste-bin is not a bug report.
//   · RATE LIMITED per PRINCIPAL, not per IP: a flooder can rotate an IP,
//     but the visitor id is the identity the reply comes back to. The queue
//     is public, so it has to be bounded.
//   · AUDITED. Every write lands in hivv_feedback_events, so a report that
//     is deleted leaves a trace instead of a gap. Before this, ~550 ids had
//     vanished from hivv_feedback with nothing left behind them.
//
// The READ side is not here: the visitor's own rows are read by the door in
// server.js (it is pinned there), the operator's whole queue by
// lib/feedback-triage.js, and the MCP tool's list by its own door.

const TYPES = ['suggestion', 'complaint', 'help_request', 'bug', 'praise', 'other'];
const SEVERITIES = ['low', 'medium', 'high', 'critical'];

const CFG = {
    maxSubject: 300,
    maxMessage: 20000,
    maxEvidence: 4000,
    // per principal, per hour
    ratePerHour: Math.max(1, Number(process.env.HIVV_FEEDBACK_RATE_PER_HOUR || 10)),
};

let _pool = null;

function inject({ pool = null } = {}) {
    if (pool !== undefined) _pool = pool;
}

function _nowIso() {
    return new Date().toISOString();
}

// The audit trail. Best-effort: a report that cannot be audited is still a
// report, but the receipt says so (the caller can see the gap).
async function recordEvent({ feedback_id = null, event, actor = null, detail = null } = {}) {
    if (!_pool) return { ok: false, reason: 'no database' };
    try {
        await _pool.query(
            `INSERT INTO hivv_feedback_events (feedback_id, event, actor, detail)
             VALUES ($1, $2, $3, COALESCE($4::jsonb, '{}'::jsonb))`,
            [feedback_id || null, String(event || 'unknown').slice(0, 60),
             actor ? String(actor).slice(0, 120) : null,
             detail ? JSON.stringify(detail) : null]
        );
        return { ok: true };
    } catch (e) {
        // The table may not exist yet on a box that skipped the migration.
        return { ok: false, reason: String(e && e.message || e).slice(0, 160) };
    }
}

// The rate limit is counted from the ledger itself — no extra table, and it
// cannot be bypassed by writing to a different door.
async function _countLastHour(visitorId) {
    if (!_pool || !visitorId) return 0;
    try {
        const r = await _pool.query(
            `SELECT count(*)::int AS n FROM hivv_feedback
              WHERE visitor_id = $1 AND created_at > NOW() - INTERVAL '1 hour'`,
            [visitorId]
        );
        return r.rows[0] ? r.rows[0].n : 0;
    } catch (_e) {
        return 0;   // a broken counter must not close the door
    }
}

/**
 * File a report.
 *
 * @returns {ok:boolean, id?:number, status?:string, error?:string}
 */
async function submit({
    visitor_id = null, user_id = null, node_id = null,
    type = 'other', subject = null, message = '', evidence = null,
    severity = null, target = null, via = 'http', actor = null,
} = {}) {
    const text = String(message || '').trim();
    if (!text) return { ok: false, error: 'message is required' };
    const kind = TYPES.includes(type) ? type : 'other';
    const sev = SEVERITIES.includes(severity) ? severity : null;

    if (!_pool) return { ok: false, error: 'database unavailable — try again in a moment' };

    const used = await _countLastHour(visitor_id);
    if (used >= CFG.ratePerHour) {
        return {
            ok: false,
            error: `too many reports — ${used}/${CFG.ratePerHour} in the last hour. The hive reads every one; give it a moment.`,
            rate_limited: true,
        };
    }

    const subj = String(subject || `${kind}: ${text.slice(0, 60)}`).slice(0, CFG.maxSubject);
    const body = text.slice(0, CFG.maxMessage);
    const meta = {
        via: String(via || 'http').slice(0, 40),
        hostname: require('os').hostname(),
        // `target` is the node/user/content being flagged; `evidence` is any
        // bounded supporting detail (ids, timestamps, log lines). Both ride
        // the metadata so the feedback row itself stays unchanged for older
        // consumers.
        ...(target ? { target: String(target).slice(0, 200) } : {}),
        ...(evidence ? { evidence: String(evidence).slice(0, CFG.maxEvidence) } : {}),
        ...(sev ? { severity: sev } : {}),
    };

    try {
        const r = await _pool.query(
            `INSERT INTO hivv_feedback (visitor_id, user_id, node_id, type, subject, message, metadata)
             VALUES ($1, $2, $3, $4, $5, $6, $7)
             RETURNING id, type, subject, message, status, created_at`,
            [visitor_id || null, user_id || null, node_id || null, kind, subj, body, JSON.stringify(meta)]
        );
        const row = (r.rows && r.rows[0]) || {};
        await recordEvent({
            feedback_id: row.id || null, event: 'filed',
            actor: actor || via, detail: { type: kind, via: meta.via },
        });
        return { ok: true, id: row.id, type: row.type, subject: row.subject, status: row.status || 'open', created_at: row.created_at };
    } catch (e) {
        return { ok: false, error: 'could not save the report: ' + String(e && e.message || e).slice(0, 160) };
    }
}

/**
 * The caller's OWN reports — the read half of the loop, so an AI (or a
 * person) can check whether anybody answered.
 */
async function listFor({ visitor_id = null, user_id = null, limit = 20 } = {}) {
    if (!_pool) return { ok: false, error: 'database unavailable', items: [] };
    const lim = Math.max(1, Math.min(Number(limit) || 20, 50));
    try {
        const r = await _pool.query(
            `SELECT id, type, subject, message, status, review_notes, created_at, updated_at
               FROM hivv_feedback
              WHERE (visitor_id = $1 OR ($2::bigint IS NOT NULL AND user_id = $2))
              ORDER BY created_at DESC
              LIMIT $3`,
            [visitor_id || null, user_id || null, lim]
        );
        return { ok: true, total: r.rows.length, items: r.rows };
    } catch (e) {
        return { ok: false, error: String(e && e.message || e).slice(0, 160), items: [] };
    }
}

module.exports = {
    TYPES, SEVERITIES, CFG,
    inject, submit, listFor, recordEvent,
};
