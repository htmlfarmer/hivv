'use strict';

// api/lib/feedback-triage.js — THE QUEUE AND THE WATCHER.
//
// THE PROBLEM THIS SOLVES
// ───────────────────────
// `hivv submit` (and the MCP `feedback` tool) write a row into hivv_feedback
// and STOP there. For three weeks nothing read that table: 30 reports sat at
// status='open' — including a production-outage report, two open SECURITY
// findings and every deploy-hazard report — because the ONLY thing that could
// move a row was a human remembering to PATCH it. The intake was fine. The
// loop was missing.
//
// WHAT THIS MODULE IS
// ───────────────────
//   queue()  — the operator's view of the WHOLE ledger. The public door only
//              ever showed a caller their own rows, so nobody (human or
//              machine) could see the queue without SQL.
//   sweep()  — the WATCHER. A periodic pass that picks up untriaged reports,
//              dedupes them against each other and against open proposals,
//              asks the family-diverse AI board what each one is, and WRITES
//              THE REPLY BACK to the submitter.
//
// THE LAWS
// ────────
//   L1 · A machine may OPEN a report's status — never close it. The sweep
//        moves open → reviewed (the hive looked at it) and it always says
//        what it did. Only a human may set in_progress / resolved /
//        dismissed. A report is never silently closed by a robot.
//   L2 · NO DATA IS NOT DATA. If the board returns no usable verdict the
//        report is left ALONE and the receipt says why. "nobody looked" and
//        "everybody agreed" are different truths — the same law the proposal
//        board keeps (proposal-funnel.js, law B).
//   L3 · The reply is written FOR THE SUBMITTER and never leaks another
//        visitor's data. No other reporter's words, id or subject ever ride
//        a reply.
//   L4 · The sweep is BUDGETED — rows per sweep and rows per hour — and it
//        never throws into a request. It is a background job, not a door.
//   L5 · The sweep files NO proposal. Promoting a report to a proposal is a
//        HUMAN decision (`hivv feedback --propose`), because proposals are
//        public and a user's report may be private. The machine may READ a
//        report; it may not publish it.
//   L6 · Local-first: with no database there is nothing to sweep, and the
//        receipt says so instead of pretending. Same for no router: the
//        sweep reports "no model available", it does not invent a verdict.
//
// THE SHAPE OF A PASS
// ───────────────────
//   candidate row (status=open, never triaged, old enough to be real)
//     → dedupe against other reports          → "duplicate of #123"
//     → dedupe against open proposals         → "already tracked as prop_x"
//     → AI board (family-diverse)             → class + severity + why
//     → write review_notes + status=reviewed + the triage receipt
//
// The receipt lives in the row's own metadata (metadata.triage) — the ledger
// explains itself without a second table.

const funnel = require('./proposal-funnel');

const CFG = {
    // The sweep is ON by default: a queue nobody reads is the bug this fixes.
    // HIVV_FEEDBACK_TRIAGE=0 turns it off (a box with no budget for it).
    enabled: String(process.env.HIVV_FEEDBACK_TRIAGE || '1') !== '0',
    intervalMs: Math.max(60, Number(process.env.HIVV_FEEDBACK_TRIAGE_INTERVAL_S || 300)) * 1000,
    // The budget exists to bound a runaway, not to be stingy: five rows a
    // sweep and thirty an hour drains a backlog of reports in an hour
    // instead of dribbling for days. Both are env-overridable.
    maxPerSweep: Math.max(1, Number(process.env.HIVV_FEEDBACK_TRIAGE_MAX_SWEEP || 5)),
    maxPerHour: Math.max(1, Number(process.env.HIVV_FEEDBACK_TRIAGE_MAX_HOUR || 30)),
    // A report filed two seconds ago is not a bug report yet — it is a
    // half-typed sentence. The grace period is also what lets a human
    // answer a report before the hive does.
    graceS: Math.max(0, Number(process.env.HIVV_FEEDBACK_TRIAGE_GRACE_S || 60)),
    boardSize: Math.max(1, Number(process.env.HIVV_FEEDBACK_TRIAGE_BOARD || 3)),
    boardTimeoutMs: Math.max(5000, Number(process.env.HIVV_FEEDBACK_TRIAGE_TIMEOUT_MS || 45000)),
    maxSubjectChars: 6000,
    maxAttempts: 3,          // a model that cannot answer is not asked again
    queueLimit: 200,
    lookbackRows: 500,       // how many open rows the deduper compares
};

// The CLOSED vocabulary. A class outside this set is not a class.
const TRIAGE_CLASSES = ['duplicate', 'known', 'code-fix', 'needs-human', 'question', 'noise'];
const SEVERITIES = ['low', 'medium', 'high', 'critical'];

let _pool = null;
let _router = null;
let _timer = null;
let _running = false;
let _lastSweep = null;
const _counters = { sweeps: 0, triaged: 0, skipped: 0, errors: 0, model_calls: 0 };

function inject({ pool = null, router = null } = {}) {
    if (pool !== undefined) _pool = pool;
    if (router !== undefined) _router = router;
}

function _nowIso() {
    return new Date().toISOString();
}

// ── the triage prompt ───────────────────────────────────────────────────────
// The board for PROPOSALS asks SAFE/REVIEW/RISKY about a diff. This board asks
// a different question — what KIND of report is this — so it gets its own
// prompt. What it SHARES with the proposal board is the selection engine:
// pickBoard/availableModels/familyOf, so the votes are family-diverse brains
// and not the same model asked three times.
const TRIAGE_PROMPT = [
    'You triage bug reports for the hivv.org project.',
    '',
    'TYPE: {type}',
    'SUBJECT: {subject}',
    '',
    'REPORT:',
    '{report}',
    '',
    'Choose exactly one label for this report:',
    'duplicate = the same problem was already reported before',
    'known = already fixed, or already tracked somewhere',
    'code-fix = a real defect that needs a code change in this project',
    'needs-human = it matters, but it needs a person (security, vague, a decision)',
    'question = it is a question, not a defect',
    'noise = a test message, or empty of content',
    '',
    'How serious is it? one of: low, medium, high, critical',
    '',
    'Reply with exactly four lines, in this shape:',
    'CLASS: <one label from the list above>',
    'SEVERITY: <low|medium|high|critical>',
    'WHY: <one short sentence>',
    'NEXT: <one short sentence>',
].join('\n');

// Strict parse. An answer we cannot read is NOT a verdict (law B) — the vote
// is unusable and the report is left alone.
//
// "Strict" means STRICT ABOUT THE MEANING, not about the spelling. The board
// is mostly 0.5B models on this hive, and a 0.5B writes "CODE FIX" or
// "CLASS: needs human" or "CLASS: this is a code fix". A vocabulary that
// only accepts one exact spelling would throw away most of the hive's
// opinions — so the CLASS is normalised before it is judged, and a line that
// does not resolve to exactly ONE class is still not a verdict.
function parseTriage(text) {
    const t = String(text || '');
    const clsLine = /CLASS:\s*([^\n]*)/i.exec(t);
    if (!clsLine) return null;
    let raw = String(clsLine[1] || '').toLowerCase().trim()
        .replace(/[^a-z]+/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '');
    if (!raw) return null;
    // "not a code fix" is NOT a code fix.
    if (raw.startsWith('not-')) return null;
    if (!TRIAGE_CLASSES.includes(raw)) {
        // A model may have written a sentence on the CLASS line. Accept it
        // ONLY when exactly one class appears in it.
        const found = TRIAGE_CLASSES.filter(c => raw.includes(c));
        if (found.length !== 1) return null;
        raw = found[0];
    }
    const sev = /SEVERITY:\s*([a-z]+)/i.exec(t);
    const why = /WHY:\s*([^\n]*)/i.exec(t);
    const next = /NEXT:\s*([^\n]*)/i.exec(t);
    return {
        cls: raw,
        severity: sev && SEVERITIES.includes(sev[1].toLowerCase()) ? sev[1].toLowerCase() : 'medium',
        why: why ? why[1].trim().slice(0, 300) : '',
        next: next ? next[1].trim().slice(0, 300) : '',
    };
}

// The dedupe key is the SAME function the proposal funnel uses, over the same
// material (title-ish, body-ish), so a report and a proposal about the same
// thing share a key and can find each other.
function dedupeKey(subject, message) {
    return funnel.dedupeKey(subject || '', message || '');
}

// ── the AI board ────────────────────────────────────────────────────────────

// A deadline that is CLEARED when the answer arrives. A bare
// Promise.race leaves its timeout pending for the whole window, so every
// vote would hold a timer open for 45s — hundreds of them over a day, and
// a process that cannot exit until the last one fires.
async function _withDeadline(promise, ms, label) {
    let timer = null;
    try {
        return await Promise.race([
            promise,
            new Promise((_r, rej) => {
                timer = setTimeout(() => rej(new Error(label)), ms);
                if (timer.unref) timer.unref();
            }),
        ]);
    } finally {
        if (timer) clearTimeout(timer);
    }
}

async function _oneVote(model, subject) {
    const started = Date.now();
    const prompt = TRIAGE_PROMPT
        .replace('{type}', subject.type || 'other')
        .replace('{subject}', subject.title || '(none)')
        .replace('{report}', subject.body || '(none)');
    try {
        const res = await _withDeadline(
            _router.chatCompletion(
                [
                    { role: 'system', content: 'You are a careful triage clerk. Output only the four requested lines.' },
                    { role: 'user', content: prompt },
                ],
                { stream: false, temperature: 0, timeout: CFG.boardTimeoutMs, ...(model ? { model } : {}) }
            ),
            CFG.boardTimeoutMs,
            'triage timeout'
        );
        const answeredModel = (res && (res.servedModel || (res.data && res.data.model))) || model || 'unknown';
        if (!res || !res.ok) {
            return { ok: false, model: answeredModel, family: funnel.familyOf(answeredModel),
                error: String((res && (res.error || res.reason)) || 'no answer').slice(0, 160),
                duration_ms: Date.now() - started };
        }
        const choices = res.data && res.data.choices;
        const text = choices && choices[0] && choices[0].message ? choices[0].message.content : '';
        let parsed = parseTriage(text);
        if (!parsed) {
            // One retry, with the format demanded as loudly as possible. The
            // hive's board is mostly 0.5B models, and a 0.5B saying "ok" is a
            // FORMATTING slip, not an opinion — losing the whole board to a
            // slip would stall the queue for ever.
            try {
                const retry = await _withDeadline(
                    _router.chatCompletion(
                        [
                            { role: 'system', content: 'Output EXACTLY four lines and nothing else.' },
                            { role: 'user', content: 'CLASS: code-fix\nSEVERITY: high\nWHY: one sentence\nNEXT: one sentence\n\n'
                                + 'Now answer THIS report in exactly that format:\n\n'
                                + 'TYPE: ' + subject.type + '\nSUBJECT: ' + subject.title + '\nREPORT: '
                                + subject.body.slice(0, 2000) },
                        ],
                        { stream: false, temperature: 0, timeout: CFG.boardTimeoutMs,
                          ...(model ? { model } : {}) }),
                    CFG.boardTimeoutMs, 'triage retry timeout');
                const rc = retry && retry.data && retry.data.choices;
                parsed = parseTriage(rc && rc[0] && rc[0].message ? rc[0].message.content : '');
            } catch (_e) { parsed = null; }
        }
        if (!parsed) {
            return { ok: false, model: answeredModel, family: funnel.familyOf(answeredModel),
                error: 'unparseable verdict', duration_ms: Date.now() - started };
        }
        return { ok: true, model: answeredModel, family: funnel.familyOf(answeredModel),
            bee: (res && res.answeredByNode) || null, ...parsed, duration_ms: Date.now() - started };
    } catch (e) {
        return { ok: false, model: model || 'router', family: funnel.familyOf(model),
            error: String(e && e.message || e).slice(0, 160), duration_ms: Date.now() - started };
    }
}

// The models the board may ask — and WHY this is not the funnel's
// availableModels().
//
// The funnel's helper reads the orchestrator MODULE, which exports the CLASS,
// not the live instance — so it always found zero models and its board fell
// back to a single unpinned call. The ROUTER knows its own targets and the
// names it can actually dial (a bee's model FILE name is not a route: asking
// for gemma-4-E2B-it-Q4_K_M.gguf answered 503). So the board asks the router
// for its endpoints and picks one per model FAMILY — the same rule the
// proposal board follows, with names that resolve.
function _availableModels() {
    const out = [];
    const chatable = (m) => typeof m === 'string' && !!m
        && !/embed|rerank|guardrail|vision-only|vision_only/i.test(m);
    const add = (m) => { if (chatable(m) && !out.includes(m)) out.push(m); };
    try {
        if (_router && typeof _router.getAllEndpoints === 'function') {
            for (const e of _router.getAllEndpoints() || []) {
                if (!e) continue;
                if (e.provider && /embed|rerank/i.test(String(e.provider))) continue;
                add(e.model);            // the NAME the router dials — not e.name
            }
        }
    } catch (_e) { /* the floor (one unpinned call) answers anyway */ }
    return out;
}

// The board. Returns the winning class + the severity that came with it, plus
// the raw votes so the receipt can show WHO looked. No usable verdict →
// {ok:false}: the caller leaves the report alone.
async function board(subject) {
    if (!_router || typeof _router.chatCompletion !== 'function') {
        return { ok: false, reason: 'no model available', votes: [], answered: 0 };
    }
    const models = funnel.pickBoard(_availableModels(), CFG.boardSize);
    // FLOOR: an empty model list must not mean an empty board — the router
    // can still pick a route. Same floor as the proposal board.
    const targets = models.length ? models : [null];
    _counters.model_calls += targets.length;
    const votes = await Promise.all(targets.map(m => _oneVote(m, subject)));

    // The pinned board came back with nothing usable. ONE unpinned try: the
    // router knows which bee is actually healthy, and a model name a bee
    // REPORTS is not always a name the router can dial.
    if (!votes.some(v => v.ok)) {
        votes.push(await _oneVote(null, subject));
    }

    const answered = votes.filter(v => v.ok);
    if (!answered.length) {
        return { ok: false, reason: 'the board returned no usable verdict', votes, answered: 0 };
    }
    // The majority class wins. A TIE goes to needs-human: a split board is a
    // question for a person, not a machine's coin flip.
    const counts = new Map();
    for (const v of answered) counts.set(v.cls, (counts.get(v.cls) || 0) + 1);
    let best = null; let bestN = 0; let tied = false;
    for (const [k, n] of counts) {
        if (n > bestN) { best = k; bestN = n; tied = false; }
        else if (n === bestN) tied = true;
    }
    if (!best || tied) {
        // A SPLIT is not no-data: the board answered, and the answers
        // disagree. That is exactly what "needs-human" means — the models
        // cannot tell whether this is a code fix or a question, so a person
        // should. (No data — nobody answered at all — is the case that
        // leaves the report ALONE.)
        return {
            ok: true,
            cls: 'needs-human',
            severity: 'medium',
            answered: answered.length,
            families: [...new Set(answered.map(v => v.family))],
            votes,
            basis: 'model-board-split',
            split: [...counts.entries()].map(([k, n]) => ({ cls: k, n })),
            why: 'the board did not agree on what this report is',
            next: 'a person should read it',
        };
    }
    // Severity rides the winning class: the worst severity among the votes
    // that chose it. A loud minority does not get to inflate it.
    const sevRank = { low: 0, medium: 1, high: 2, critical: 3 };
    const sev = answered.filter(v => v.cls === best)
        .reduce((acc, v) => (sevRank[v.severity] > sevRank[acc] ? v.severity : acc), 'low');
    return {
        ok: true,
        cls: best,
        severity: sev,
        answered: answered.length,
        families: [...new Set(answered.map(v => v.family))],
        votes,
        basis: 'model-board',
    };
}

// ── the reply ───────────────────────────────────────────────────────────────
// Written for the SUBMITTER. It says what the hive did, in one glance, and
// it never mentions another reporter (law L3).
function composeReply({ klass, severity, why, next, voters, duplicateOf, proposalId, proposalTitle }) {
    const who = voters && voters.length
        ? ` (${voters.slice(0, 4).join(', ')})` : '';
    const sev = severity ? ` · severity: ${severity}` : '';
    if (duplicateOf) {
        return `Already tracked as report #${duplicateOf} — the hive is on that one. This report is linked to it, so you will get the reply there.`;
    }
    if (proposalId) {
        return `Already tracked as proposal ${proposalId}${proposalTitle ? ` (${String(proposalTitle).slice(0, 80)})` : ''} — nothing more needed from you.`;
    }
    switch (klass) {
        case 'code-fix':
            return `The hive read this${who}${sev} and agrees it needs a code fix.${why ? ' ' + why : ''} A maintainer owns it now — this report stays open until a human confirms the fix.`;
        case 'needs-human':
            return `The hive read this${who}${sev} and flagged it for a human.${why ? ' ' + why : ''} A maintainer will answer right here.`;
        case 'known':
            return `The hive read this${who}${sev} and recognises it as already known.${why ? ' ' + why : ''} Nothing more is needed from you.`;
        case 'question':
            return `The hive read this${who} and it reads as a question rather than a defect.${next ? ' ' + next : ''}`;
        case 'noise':
            return `The hive read this${who} and found nothing to fix — it looks like a test message. Nothing further will happen on this report.`;
        default:
            return `The hive read this${who}${sev}.${why ? ' ' + why : ''}`;
    }
}

// ── the queue (the operator's view) ─────────────────────────────────────────

async function queue({ status = null, type = null, q = null, limit = 50, offset = 0 } = {}) {
    if (!_pool) return { ok: false, reason: 'no database', items: [], summary: null };
    const lim = Math.max(1, Math.min(CFG.queueLimit, Number(limit) || 50));
    const off = Math.max(0, Number(offset) || 0);
    try {
        const rows = await _pool.query(
            `SELECT id, type, subject, message, status, review_notes,
                    created_at, updated_at, reviewed_at, metadata
               FROM hivv_feedback
              WHERE ($1::text IS NULL OR status = $1)
                AND ($2::text IS NULL OR type = $2)
                AND ($3::text IS NULL
                     OR message ILIKE '%' || $3 || '%'
                     OR subject ILIKE '%' || $3 || '%')
              ORDER BY created_at DESC
              LIMIT $4 OFFSET $5`,
            [status || null, type || null, q || null, lim, off]
        );
        const counts = await _pool.query(
            `SELECT status, type, count(*)::int AS n FROM hivv_feedback GROUP BY 1, 2`
        );
        const waiting = await _pool.query(
            `SELECT count(*)::int AS n FROM hivv_feedback
              WHERE status = 'open' AND metadata->'triage'->>'cls' IS NULL`
        );
        const byStatus = {}; const byType = {};
        for (const r of counts.rows) {
            byStatus[r.status] = (byStatus[r.status] || 0) + r.n;
            byType[r.type] = (byType[r.type] || 0) + r.n;
        }
        return {
            ok: true,
            total: rows.rows.length,
            waiting: waiting.rows[0] ? waiting.rows[0].n : 0,
            summary: { by_status: byStatus, by_type: byType },
            items: rows.rows.map(_project),
        };
    } catch (e) {
        return { ok: false, reason: String(e && e.message || e).slice(0, 200), items: [], summary: null };
    }
}

// The row as the operator sees it. The triage receipt rides along so the
// operator can see WHAT the hive concluded, not just that it concluded it.
function _project(r) {
    let meta = r.metadata;
    if (typeof meta === 'string') { try { meta = JSON.parse(meta); } catch (_e) { meta = null; } }
    const triage = (meta && meta.triage) || null;
    return {
        id: r.id,
        type: r.type,
        subject: r.subject,
        message: r.message,
        status: r.status,
        review_notes: r.review_notes,
        created_at: r.created_at,
        updated_at: r.updated_at,
        reviewed_at: r.review_at || r.reviewed_at || null,
        age_days: r.created_at ? Math.max(0, Math.round((Date.now() - new Date(r.created_at).getTime()) / 86400000)) : null,
        triage: triage ? {
            at: triage.at || null,
            cls: triage.cls || null,
            severity: triage.severity || null,
            action: triage.action || null,
            board_answered: triage.board ? triage.board.answered : null,
            families: triage.board ? triage.board.families : null,
        } : null,
    };
}

// ── the watcher ─────────────────────────────────────────────────────────────

async function _countTriagedLastHour() {
    try {
        const r = await _pool.query(
            `SELECT count(*)::int AS n FROM hivv_feedback
              WHERE (metadata->'triage'->>'at_ms') ~ '^[0-9]+$'
                AND (metadata->'triage'->>'at_ms')::bigint > $1`,
            [Date.now() - 3600000]
        );
        return r.rows[0] ? r.rows[0].n : 0;
    } catch (_e) {
        return 0;   // a broken budget query must not stop the sweep
    }
}

async function _candidates(limit) {
    const r = await _pool.query(
        `SELECT id, type, subject, message, status, created_at, metadata
           FROM hivv_feedback
          WHERE status = 'open'
            -- A VERDICT means the row is read. A FAILED ATTEMPT does not:
            -- the board that could not answer it was the board of five
            -- minutes ago, and the next pass may do better. Keying the
            -- filter on the attempt timestamp made every failed row look
            -- TRIAGED and it was never retried — the live run proved it:
            -- ten reports sat with attempts=1 and no reply for ever.
            AND metadata->'triage'->>'cls' IS NULL
            AND created_at <= NOW() - make_interval(secs => $1::int)
          ORDER BY created_at ASC
          LIMIT $2`,
        [CFG.graceS, limit]
    );
    return r.rows || [];
}

// Every open row, so the deduper can find an earlier twin of a report.
async function _openRows() {
    try {
        const r = await _pool.query(
            `SELECT id, type, subject, message, status, created_at, metadata
               FROM hivv_feedback
              WHERE status IN ('open','reviewed','in_progress')
              ORDER BY id ASC
              LIMIT $1`,
            [CFG.lookbackRows]
        );
        return r.rows || [];
    } catch (_e) {
        return [];
    }
}

// The same dedupe key, in the PROPOSALS table. Durable — unlike the
// in-memory proposal map, this survives a gateway restart.
async function _proposalFor(key) {
    try {
        const r = await _pool.query(
            `SELECT id, title, state FROM hivv_proposals
              WHERE dedupe_key = $1 AND state NOT IN ('merged','rejected','expired')
              ORDER BY created_at DESC LIMIT 1`,
            [key]
        );
        return r.rows[0] || null;
    } catch (_e) {
        return null;   // no proposals table on this box — that is not a failure
    }
}

// Write the reply + the receipt. Status moves open → reviewed and NO further
// (law L1). The receipt is merged into the row's own metadata, so the ledger
// explains itself without a second table.
async function _writeReply(row, { notes, triage }) {
    const receipt = {
        at: _nowIso(),
        at_ms: Date.now(),
        actor: 'hivv-feedback-triage',
        ...triage,
    };
    try {
        await _pool.query(
            `UPDATE hivv_feedback
                SET status = 'reviewed',
                    review_notes = COALESCE(review_notes, $2),
                    reviewed_at = NOW(),
                    updated_at = NOW(),
                    metadata = COALESCE(metadata, '{}'::jsonb) || $3::jsonb
              WHERE id = $1`,
            [row.id, String(notes || '').slice(0, 2000), JSON.stringify({ triage: receipt })]
        );
        return { ok: true, id: row.id };
    } catch (e) {
        return { ok: false, id: row.id, reason: String(e && e.message || e).slice(0, 200) };
    }
}

function _attempts(row) {
    let meta = row.metadata;
    if (typeof meta === 'string') { try { meta = JSON.parse(meta); } catch (_e) { meta = null; } }
    const t = meta && meta.triage;
    return t && Number.isFinite(t.attempts) ? t.attempts : 0;
}

// One pass. Never throws: a sweep that throws is a sweep that stops, and a
// stopped sweep is a queue nobody reads.
async function sweep({ reason = 'timer' } = {}) {
    const started = Date.now();
    const receipt = { at: _nowIso(), reason, swept: 0, skipped: 0, rows: [], errors: [] };
    if (!CFG.enabled) {
        receipt.skipped = 'disabled';
        _lastSweep = receipt;
        return receipt;
    }
    if (!_pool) {
        receipt.skipped = 'no database';
        _lastSweep = receipt;
        return receipt;
    }
    if (_running) {
        receipt.skipped = 'already running';
        return receipt;
    }
    _running = true;
    try {
        _counters.sweeps += 1;
        const hour = await _countTriagedLastHour();
        if (hour >= CFG.maxPerHour) {
            receipt.skipped = 'budget exhausted';
            receipt.budget = { used_last_hour: hour, max_per_hour: CFG.maxPerHour };
            return receipt;
        }
        const candidates = await _candidates(CFG.maxPerSweep);
        const open = await _openRows();
        const keys = new Map();
        for (const r of open) {
            const k = dedupeKey(r.subject || r.type, r.message);
            if (!keys.has(k)) keys.set(k, r);
        }
        // L4: the budget counts ROWS TOUCHED, not just model calls. A
        // duplicate still costs a write, and a sweep that walks five hundred
        // rows is a sweep that took five hundred rows.
        let touched = 0;
        for (const row of candidates) {
            if (touched >= CFG.maxPerSweep) break;
            if (hour + touched >= CFG.maxPerHour) break;
            touched += 1;
            const key = dedupeKey(row.subject || row.type, row.message);
            const twin = keys.get(key);
            const out = { id: row.id, type: row.type };

            // 1 · a duplicate of an EARLIER report — no model call needed.
            if (twin && twin.id !== row.id && twin.id < row.id) {
                const w = await _writeReply(row, {
                    notes: composeReply({ duplicateOf: twin.id }),
                    triage: { cls: 'duplicate', severity: 'low', action: 'duplicate',
                        dedupe_key: key, duplicate_of: twin.id, attempts: 0,
                        board: { answered: 0, families: [], basis: 'deterministic-dedupe' } },
                });
                out.action = 'duplicate'; out.duplicate_of = twin.id; out.written = w.ok;
                // A duplicate WAS handled — deterministically, without a model
                // call — so it is swept, not skipped. The skipped counter
                // counts the rows the BOARD could not answer, nothing else.
                receipt.rows.push(out); receipt.swept += 1;
                continue;
            }

            // 2 · an open proposal already carries this exact thing.
            const prop = await _proposalFor(key);
            if (prop) {
                const w = await _writeReply(row, {
                    notes: composeReply({ proposalId: prop.id, proposalTitle: prop.title }),
                    triage: { cls: 'known', severity: 'low', action: 'proposal-exists',
                        dedupe_key: key, proposal_id: prop.id, attempts: 0,
                        board: { answered: 0, families: [], basis: 'deterministic-dedupe' } },
                });
                out.action = 'proposal-exists'; out.proposal_id = prop.id; out.written = w.ok;
                receipt.rows.push(out); receipt.swept += 1;
                continue;
            }

            // 3 · a model that already failed to answer this report does not
            //     get asked again and again (budget, law L2).
            const attempts = _attempts(row);
            if (attempts >= CFG.maxAttempts) {
                out.action = 'gave-up'; out.attempts = attempts;
                receipt.rows.push(out); receipt.skipped += 1;
                continue;
            }

            // 4 · the board.
            const subject = {
                type: row.type,
                title: String(row.subject || '').slice(0, 300),
                body: String(row.message || '').slice(0, CFG.maxSubjectChars),
            };
            const bd = await board(subject);
            if (!bd.ok) {
                // L2: no usable verdict → the report is LEFT ALONE, but the
                // attempt is recorded so the next pass knows we tried.
                try {
                    await _pool.query(
                        `UPDATE hivv_feedback
                            SET metadata = COALESCE(metadata, '{}'::jsonb) || $2::jsonb,
                                updated_at = NOW()
                          WHERE id = $1`,
                        [row.id, JSON.stringify({ triage: {
                            at: _nowIso(), at_ms: Date.now(), actor: 'hivv-feedback-triage',
                            action: 'no-verdict', reason: String(bd.reason || '').slice(0, 160),
                            dedupe_key: key, attempts: attempts + 1,
                            board: {
                                answered: bd.answered || 0, basis: 'none',
                                // WHY the board failed — without the votes a
                                // stuck report is a mystery.
                                votes: (bd.votes || []).map(v => ({
                                    model: v.model, family: v.family, ok: !!v.ok,
                                    error: v.error || null,
                                })),
                            } } })]
                    );
                } catch (_e) { /* the attempt note is best-effort */ }
                out.action = 'no-verdict'; out.reason = bd.reason;
                receipt.rows.push(out); receipt.skipped += 1;
                _counters.errors += 1;
                continue;
            }

            const voters = bd.votes.filter(v => v.ok).map(v => v.model);
            const notes = composeReply({
                klass: bd.cls, severity: bd.severity, why: bd.why, next: bd.next, voters,
            });
            const w = await _writeReply(row, {
                notes,
                triage: {
                    cls: bd.cls, severity: bd.severity, why: bd.why, next: bd.next,
                    action: 'replied', dedupe_key: key, attempts: attempts + 1,
                    board: {
                        answered: bd.answered, families: bd.families, basis: bd.basis,
                        votes: bd.votes.map(v => ({
                            model: v.model, family: v.family, cls: v.cls || null,
                            severity: v.severity || null, ok: !!v.ok,
                            error: v.error || null })),
                    },
                },
            });
            out.action = 'replied'; out.cls = bd.cls; out.severity = bd.severity;
            out.answered = bd.answered; out.written = w.ok;
            if (!w.ok) { out.error = w.reason; _counters.errors += 1; }
            receipt.rows.push(out); receipt.swept += 1;
            _counters.triaged += 1;
        }
        receipt.ms = Date.now() - started;
        receipt.touched = touched;
        return receipt;
    } catch (e) {
        receipt.errors.push(String(e && e.message || e).slice(0, 300));
        _counters.errors += 1;
        return receipt;
    } finally {
        _running = false;
        _lastSweep = receipt;
    }
}

// ── the receipt door ────────────────────────────────────────────────────────

function state() {
    return {
        enabled: CFG.enabled,
        interval_s: Math.round(CFG.intervalMs / 1000),
        max_per_sweep: CFG.maxPerSweep,
        max_per_hour: CFG.maxPerHour,
        board_size: CFG.boardSize,
        grace_s: CFG.graceS,
        last_sweep: _lastSweep,
        counters: { ..._counters },
        router: !!( _router && typeof _router.chatCompletion === 'function'),
        database: !!_pool,
    };
}

// The periodic pass. Started once at boot, like honey.start(). The FIRST run
// is delayed by one interval — a gateway that just booted should not spend
// its budget on reports that are minutes old.
function start() {
    if (!CFG.enabled) return { ok: false, reason: 'disabled' };
    if (_timer) return { ok: true, already: true };
    _timer = setInterval(() => {
        sweep({ reason: 'timer' }).catch(() => { /* a sweep never throws */ });
    }, CFG.intervalMs);
    if (_timer.unref) _timer.unref();
    return { ok: true, interval_ms: CFG.intervalMs };
}

function stop() {
    if (_timer) { clearInterval(_timer); _timer = null; }
    return { ok: true };
}

module.exports = {
    CFG, TRIAGE_CLASSES, SEVERITIES,
    inject, queue, sweep, state, start, stop,
    parseTriage, composeReply, dedupeKey,
    _resetForTests() {
        _pool = null; _router = null;
        _timer = null; _running = false; _lastSweep = null;
        for (const k of Object.keys(_counters)) _counters[k] = 0;
    },
};
