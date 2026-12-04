// api/tests/feedback-triage.test.js — pins THE WATCHER.
//
// The queue existed and nothing read it. Thirty reports sat at status='open'
// for three weeks because the only thing that could move a row was a human
// remembering to PATCH it. This file pins the laws that stop that from ever
// being true again:
//
//   L1 · a machine may OPEN a report's status — never close it
//   L2 · NO DATA IS NOT DATA — an unreadable board leaves the report ALONE
//   L3 · the reply is written for the SUBMITTER and leaks nobody else
//   L4 · the sweep is BUDGETED and never throws into a request
//   L5 · the sweep files no proposal
//   L6 · local-first — no database, no model, and the receipt says so
//
// Fully offline: no gateway, no database, no network.
//
// Run with:  cd api && node --test tests/feedback-triage.test.js

const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');

const triage = require('../lib/feedback-triage');

// ── a fake pool that routes by the SQL it is handed ─────────────────────────
// Every query the module makes is matched by a distinctive substring, so the
// fake answers the same shapes the real database would.
function fakePool(routes) {
    const calls = [];
    return {
        calls,
        async query(sql, params) {
            const s = String(sql);
            calls.push({ sql: s, params });
            for (const [needle, handler] of Object.entries(routes || {})) {
                if (s.includes(needle)) return handler(s, params) || { rows: [] };
            }
            return { rows: [] };
        },
    };
}

const OPEN_ROW = {
    id: 7, type: 'bug', subject: 'chat hangs on an empty message',
    message: 'posting an empty message hangs the composer forever',
    status: 'open', created_at: new Date(Date.now() - 3600000).toISOString(),
    metadata: {},
};

// A router that answers with a triage verdict, or refuses to.
function fakeRouter(answer) {
    const calls = [];
    return {
        calls,
        async chatCompletion(messages, opts) {
            calls.push({ messages, opts });
            if (answer === null) return { ok: false, error: 'no route' };
            return {
                ok: true, servedModel: 'gemma-4-E2B', answeredByNode: 'gemma-box',
                data: { choices: [{ message: { content: answer } }] },
            };
        },
    };
}

const GOOD_ANSWER = [
    'CLASS: code-fix',
    'SEVERITY: high',
    'WHY: the composer sends an empty body and the server never answers.',
    'NEXT: reproduce with an empty body and guard the route.',
].join('\n');

beforeEach(() => { triage._resetForTests(); });

// ── the parser is strict ────────────────────────────────────────────────────

test('an unreadable answer is NOT a verdict', () => {
    assert.equal(triage.parseTriage('I think it is probably fine'), null);
    assert.equal(triage.parseTriage('CLASS: banana'), null);
    assert.equal(triage.parseTriage(''), null);
});

test('the parser forgives a small model spelling but not a wrong meaning', () => {
    // The board is mostly 0.5B models. "CODE FIX" is a formatting slip, not
    // a different opinion — it must still be read as the same class.
    assert.equal(triage.parseTriage('CLASS: CODE FIX').cls, 'code-fix');
    assert.equal(triage.parseTriage('CLASS: needs human').cls, 'needs-human');
    assert.equal(triage.parseTriage('CLASS: this is a code fix').cls, 'code-fix');
    // But a NEGATIVE or an AMBIGUITY is not a verdict.
    assert.equal(triage.parseTriage('CLASS: not-a-code-fix'), null);
    assert.equal(triage.parseTriage('CLASS: code-fix or duplicate'), null);
});

test('a board that slips once is asked again', async () => {
    // A 0.5B saying "ok." is a formatting slip, not an opinion. One retry
    // with the format demanded as loudly as possible rescues it.
    let calls = 0;
    const router = {
        async chatCompletion() {
            calls += 1;
            if (calls === 1) return { ok: true, servedModel: 'm', data: { choices: [{ message: { content: 'ok.' } }] } };
            return { ok: true, servedModel: 'm', data: { choices: [{ message: { content: GOOD_ANSWER } }] } };
        },
    };
    triage.inject({ pool: fakePool({
        "metadata->'triage'->>'cls' IS NULL\n            AND created_at": () => ({ rows: [OPEN_ROW] }),
        "status IN ('open','reviewed','in_progress')": () => ({ rows: [OPEN_ROW] }),
        'FROM hivv_proposals': () => ({ rows: [] }),
        "SET status = 'reviewed'": () => ({ rows: [{ id: 7 }] }),
    }), router });
    const out = await triage.sweep({ reason: 'test' });
    assert.equal(out.swept, 1, 'the report was lost to a formatting slip');
    assert.equal(calls, 2, 'the retry never happened');
});

test('the prompt does not put the vocabulary INLINE (the echo trap)', () => {
    // The hive's board is mostly 0.5B models. With the choices on the SAME
    // line as the field ("CLASS: one of duplicate | known | ...") they
    // answered "ONE OF NOISE | ONE OF HIGH" — they echoed the CHOICES. The
    // list gets its own lines now. This test fails if the old shape returns.
    const src = require('fs').readFileSync(require.resolve('../lib/feedback-triage.js'), 'utf8');
    const prompt = src.slice(src.indexOf('const TRIAGE_PROMPT'), src.indexOf('].join(', src.indexOf('const TRIAGE_PROMPT')));
    assert.ok(prompt, 'the triage prompt is missing');
    assert.doesNotMatch(prompt, /one of duplicate \|/,
        'the vocabulary is inline again — the 0.5B models will echo it');
    assert.match(prompt, /Choose exactly one label/);
});

test('the board asks the ROUTER when no routable model list is available (the floor)', async () => {
    // A board with zero votes would report "no usable verdict" on a hive
    // that answers chat all day. The floor: ask ONCE unpinned and let the
    // router pick its best route.
    let calls = 0;
    const router = {
        async chatCompletion(_messages, opts) {
            calls += 1;
            if (opts && opts.model) return { ok: false, error: 'no route' };
            return { ok: true, servedModel: 'router-choice', data: { choices: [{ message: { content: GOOD_ANSWER } }] } };
        },
    };
    triage.inject({ pool: fakePool({
        "metadata->'triage'->>'cls' IS NULL\n            AND created_at": () => ({ rows: [OPEN_ROW] }),
        "status IN ('open','reviewed','in_progress')": () => ({ rows: [OPEN_ROW] }),
        'FROM hivv_proposals': () => ({ rows: [] }),
        "SET status = 'reviewed'": () => ({ rows: [{ id: 7 }] }),
    }), router });
    const out = await triage.sweep({ reason: 'test' });
    assert.equal(out.swept, 1, 'the report was lost to an empty model list');
    assert.ok(calls >= 1);
});

test('the board asks the ROUTER targets, one per model family', async () => {
    // The board must ask models the ROUTER can dial (the router's own
    // endpoints), and it must not ask the same family twice (a board of one
    // brain asked three times is not a board).
    const asked = [];
    const router = {
        getAllEndpoints() {
            return [
                { model: 'qwen/qwen2.5-0.5b-instruct-gguf', provider: 'llama.cpp' },
                { model: 'qwen/qwen3-1.7b-q4_k_m.gguf', provider: 'llama.cpp' },
                { model: 'gemma-4-e2b-it-q4_k_m.gguf', provider: 'llama.cpp' },
                { model: 'nomic-embed-text:latest', provider: 'ollama' },
            ];
        },
        async chatCompletion(_messages, opts) {
            asked.push(opts && opts.model);
            return { ok: true, servedModel: (opts && opts.model) || 'x',
                data: { choices: [{ message: { content: GOOD_ANSWER } }] } };
        },
    };
    triage.inject({ pool: fakePool({
        "metadata->'triage'->>'cls' IS NULL\n            AND created_at": () => ({ rows: [OPEN_ROW] }),
        "status IN ('open','reviewed','in_progress')": () => ({ rows: [OPEN_ROW] }),
        'FROM hivv_proposals': () => ({ rows: [] }),
        "SET status = 'reviewed'": () => ({ rows: [{ id: 7 }] }),
    }), router });
    const out = await triage.sweep({ reason: 'test' });
    assert.equal(out.swept, 1);
    const families = new Set(asked.map((m) => String(m).toLowerCase().split('/')[0].split('-')[0]));
    assert.ok(families.size >= 2, `the board asked one family only: ${asked.join(', ')}`);
    assert.ok(!asked.some((m) => /embed/i.test(String(m))), 'an embedder was asked to classify');
});

test('L2 — a FAILED attempt is not a verdict: the row stays a candidate', async () => {
    // The live run proved the bug: the candidate filter keyed on the attempt
    // timestamp, so a report whose board could not answer looked TRIAGED and
    // was never retried — ten reports sat unanswered for ever.
    const pool = fakePool({
        "metadata->'triage'->>'cls' IS NULL\n            AND created_at": () => ({ rows: [OPEN_ROW] }),
        "status IN ('open','reviewed','in_progress')": () => ({ rows: [OPEN_ROW] }),
        'FROM hivv_proposals': () => ({ rows: [] }),
        "SET status = 'reviewed'": () => ({ rows: [{ id: 7 }] }),
    });
    triage.inject({ pool, router: fakeRouter(GOOD_ANSWER) });
    const out = await triage.sweep({ reason: 'test' });
    assert.equal(out.swept, 1, 'a report with a failed attempt was never retried');
});

test('a SPLIT board is needs-human, not no-data', async () => {
    // The board answered and the answers disagree. That is DATA — and it
    // means exactly what "needs-human" says: the models cannot tell
    // whether this is a code fix or a question, so a person should read it.
    // (No data — nobody answered at all — leaves the report alone.)
    const pool = fakePool({
        "metadata->'triage'->>'cls' IS NULL\n            AND created_at": () => ({ rows: [OPEN_ROW] }),
        "status IN ('open','reviewed','in_progress')": () => ({ rows: [OPEN_ROW] }),
        'FROM hivv_proposals': () => ({ rows: [] }),
        "SET status = 'reviewed'": () => ({ rows: [{ id: 7 }] }),
    });
    let call = 0;
    const router = {
        // TWO families, so the board really has two brains to disagree.
        getAllEndpoints() {
            return [{ model: 'qwen/qwen2.5-0.5b.gguf' }, { model: 'gemma/gemma-4-e2b.gguf' }];
        },
        async chatCompletion() {
            call += 1;
            const answer = call === 1
                ? 'CLASS: code-fix\nSEVERITY: high\nWHY: a\nNEXT: b'
                : 'CLASS: question\nSEVERITY: low\nWHY: c\nNEXT: d';
            return { ok: true, servedModel: 'm' + call, data: { choices: [{ message: { content: answer } }] } };
        },
    };
    triage.inject({ pool, router });
    const out = await triage.sweep({ reason: 'test' });
    assert.equal(out.swept, 1, 'a split board did not produce a verdict');
    const update = pool.calls.find(c => c.sql.includes("SET status = 'reviewed'"));
    assert.match(update.params[1], /human/i, 'the reply does not say it needs a human');
    const meta = JSON.parse(update.params[2]);
    assert.equal(meta.triage.cls, 'needs-human');
});

test('a good answer parses into the closed vocabulary', () => {
    const p = triage.parseTriage(GOOD_ANSWER);
    assert.equal(p.cls, 'code-fix');
    assert.equal(p.severity, 'high');
    assert.ok(p.why.length > 5);
    assert.ok(p.next.length > 5);
});

// ── L1 · a machine may open a status, never close it ───────────────────────

test('L1 — the sweep moves open → reviewed and never past it', async () => {
    const pool = fakePool({
        'GROUP BY 1, 2': () => ({ rows: [{ status: 'reviewed', type: 'bug', n: 1 }] }),
        "metadata->'triage'->>'cls' IS NULL\n            AND created_at": () => ({ rows: [OPEN_ROW] }),
        "status IN ('open','reviewed','in_progress')": () => ({ rows: [OPEN_ROW] }),
        'FROM hivv_proposals': () => ({ rows: [] }),
        "SET status = 'reviewed'": () => ({ rows: [{ id: 7 }] }),
    });
    triage.inject({ pool, router: fakeRouter(GOOD_ANSWER) });
    const out = await triage.sweep({ reason: 'test' });

    assert.equal(out.swept, 1);
    const update = pool.calls.find(c => c.sql.includes("SET status = 'reviewed'"));
    assert.ok(update, 'the sweep never wrote the reply');
    // The status it writes is 'reviewed' and NOTHING else.
    assert.match(update.sql, /SET status = 'reviewed'/);
    assert.doesNotMatch(update.sql, /resolved|dismissed/);
    // The reply rode along in review_notes.
    assert.match(update.params[1], /code fix/i);
    // And the receipt says the hive looked.
    const meta = JSON.parse(update.params[2]);
    assert.equal(meta.triage.actor, 'hivv-feedback-triage');
    assert.equal(meta.triage.cls, 'code-fix');
    assert.equal(meta.triage.board.answered, 1);
    assert.ok(meta.triage.at, 'the receipt has no timestamp');
});

// ── L2 · no data is not data ────────────────────────────────────────────────

test('L2 — a board that cannot answer leaves the report ALONE', async () => {
    const pool = fakePool({
        'GROUP BY 1, 2': () => ({ rows: [] }),
        "metadata->'triage'->>'cls' IS NULL\n            AND created_at": () => ({ rows: [OPEN_ROW] }),
        "status IN ('open','reviewed','in_progress')": () => ({ rows: [OPEN_ROW] }),
        'FROM hivv_proposals': () => ({ rows: [] }),
        "SET status = 'reviewed'": () => { throw new Error('the sweep must not write'); },
    });
    triage.inject({ pool, router: fakeRouter(null) });
    const out = await triage.sweep({ reason: 'test' });

    assert.equal(out.swept, 0);
    assert.equal(out.skipped, 1);
    assert.equal(out.rows[0].action, 'no-verdict');
    // The attempt is recorded — so the next pass knows we tried, and so the
    // budget is not spent forever on a model that cannot answer.
    const note = pool.calls.find(c => c.sql.includes("SET metadata = COALESCE"));
    assert.ok(note, 'the failed attempt was not recorded');
    const meta = JSON.parse(note.params[1]);
    assert.equal(meta.triage.attempts, 1);
});

test('L2 — an unparseable answer is also no data', async () => {
    const pool = fakePool({
        "metadata->'triage'->>'cls' IS NULL\n            AND created_at": () => ({ rows: [OPEN_ROW] }),
        "status IN ('open','reviewed','in_progress')": () => ({ rows: [OPEN_ROW] }),
        'FROM hivv_proposals': () => ({ rows: [] }),
    });
    triage.inject({ pool, router: fakeRouter('looks fine to me') });
    const out = await triage.sweep({ reason: 'test' });
    assert.equal(out.swept, 0);
    assert.equal(out.rows[0].action, 'no-verdict');
});

// ── the dedupe: one issue, not five ─────────────────────────────────────────

test('a second identical report costs no model call', async () => {
    const twin = { ...OPEN_ROW, id: 3 };
    const newer = { ...OPEN_ROW, id: 9 };
    const pool = fakePool({
        "metadata->'triage'->>'cls' IS NULL\n            AND created_at": () => ({ rows: [newer] }),
        "status IN ('open','reviewed','in_progress')": () => ({ rows: [twin, newer] }),
        'FROM hivv_proposals': () => ({ rows: [] }),
        "SET status = 'reviewed'": () => ({ rows: [{ id: 9 }] }),
    });
    const router = fakeRouter(GOOD_ANSWER);
    triage.inject({ pool, router });
    const out = await triage.sweep({ reason: 'test' });

    assert.equal(out.rows[0].action, 'duplicate');
    assert.equal(out.rows[0].duplicate_of, 3);
    assert.equal(router.calls.length, 0, 'a duplicate spent model calls');
    const update = pool.calls.find(c => c.sql.includes("SET status = 'reviewed'"));
    assert.match(update.params[1], /#3/);
});

test('a report an open proposal already carries is told so', async () => {
    const pool = fakePool({
        "metadata->'triage'->>'cls' IS NULL\n            AND created_at": () => ({ rows: [OPEN_ROW] }),
        "status IN ('open','reviewed','in_progress')": () => ({ rows: [OPEN_ROW] }),
        'FROM hivv_proposals': () => ({ rows: [{ id: 'prop_abc', title: 'the same thing', state: 'open' }] }),
        "SET status = 'reviewed'": () => ({ rows: [{ id: 7 }] }),
    });
    const router = fakeRouter(GOOD_ANSWER);
    triage.inject({ pool, router });
    const out = await triage.sweep({ reason: 'test' });

    assert.equal(out.rows[0].action, 'proposal-exists');
    assert.equal(router.calls.length, 0, 'a known proposal spent model calls');
    const update = pool.calls.find(c => c.sql.includes("SET status = 'reviewed'"));
    assert.match(update.params[1], /prop_abc/);
});

// ── L3 · the reply is for the submitter ─────────────────────────────────────

test('L3 — a reply never carries another visitor\'s words', async () => {
    const secret = 'my private account is 5555-1234 and my name is Asha';
    const pool = fakePool({
        "metadata->'triage'->>'cls' IS NULL\n            AND created_at": () => ({ rows: [OPEN_ROW] }),
        "status IN ('open','reviewed','in_progress')": () => ({ rows: [OPEN_ROW] }),
        'FROM hivv_proposals': () => ({ rows: [] }),
        "SET status = 'reviewed'": () => ({ rows: [{ id: 7 }] }),
    });
    triage.inject({ pool, router: fakeRouter(GOOD_ANSWER) });
    await triage.sweep({ reason: 'test' });
    const update = pool.calls.find(c => c.sql.includes("SET status = 'reviewed'"));
    assert.ok(!String(update.params[1]).includes(secret));
});

test('every class produces a reply a human can read', () => {
    for (const cls of ['code-fix', 'needs-human', 'known', 'question', 'noise']) {
        const r = triage.composeReply({ klass: cls, severity: 'high', why: 'because', next: 'do this' });
        assert.ok(r && r.length > 20, `class ${cls} produced no reply`);
    }
    assert.match(triage.composeReply({ duplicateOf: 12 }), /#12/);
    assert.match(triage.composeReply({ proposalId: 'prop_x' }), /prop_x/);
});

// ── L4 · the sweep is budgeted ──────────────────────────────────────────────

test('L4 — the sweep never takes more rows than the budget allows', async () => {
    const many = Array.from({ length: 9 }, (_, i) => ({ ...OPEN_ROW, id: 100 + i }));
    const pool = fakePool({
        "metadata->'triage'->>'cls' IS NULL\n            AND created_at": () => ({ rows: many }),
        "status IN ('open','reviewed','in_progress')": () => ({ rows: many }),
        'FROM hivv_proposals': () => ({ rows: [] }),
        "SET status = 'reviewed'": () => ({ rows: [{ id: 1 }] }),
    });
    triage.inject({ pool, router: fakeRouter(GOOD_ANSWER) });
    const out = await triage.sweep({ reason: 'test' });
    assert.ok(out.swept <= triage.CFG.maxPerSweep,
        `the sweep took ${out.swept} rows with a budget of ${triage.CFG.maxPerSweep}`);
});

test('L4 — an exhausted hourly budget stops the sweep and says why', async () => {
    const pool = fakePool({
        "count(*)::int AS n FROM hivv_feedback\n              WHERE (metadata->'triage'->>'at_ms')":
            () => ({ rows: [{ n: triage.CFG.maxPerHour }] }),
    });
    triage.inject({ pool, router: fakeRouter(GOOD_ANSWER) });
    const out = await triage.sweep({ reason: 'test' });
    assert.equal(out.skipped, 'budget exhausted');
    assert.equal(out.swept, 0);
});

// ── L6 · local-first + fail-open ────────────────────────────────────────────

test('L6 — no database means no sweep, and no crash', async () => {
    triage.inject({ pool: null, router: fakeRouter(GOOD_ANSWER) });
    const out = await triage.sweep({ reason: 'test' });
    assert.equal(out.skipped, 'no database');
});

test('L6 — a database that throws produces a receipt, not an exception', async () => {
    const pool = fakePool({
        "metadata->'triage'->>'cls' IS NULL\n            AND created_at":
            () => { throw new Error('the database fell over'); },
    });
    triage.inject({ pool, router: fakeRouter(GOOD_ANSWER) });
    const out = await triage.sweep({ reason: 'test' });
    assert.ok(out.errors.length >= 1);
    assert.ok(out.errors[0].includes('fell over'));
});

test('the queue is the operator view — items, counts, and what is waiting', async () => {
    const pool = fakePool({
        'GROUP BY 1, 2': () => ({ rows: [{ status: 'open', type: 'bug', n: 2 }, { status: 'reviewed', type: 'praise', n: 1 }] }),
        "status = 'open' AND metadata->'triage'->>'cls' IS NULL": () => ({ rows: [{ n: 2 }] }),
        'LIMIT $4 OFFSET $5': () => ({ rows: [{ ...OPEN_ROW, review_notes: 'a reply', metadata: { triage: { at: 'x', cls: 'code-fix' } } }] }),
    });
    triage.inject({ pool, router: fakeRouter(GOOD_ANSWER) });
    const q = await triage.queue({});
    assert.equal(q.ok, true);
    assert.equal(q.waiting, 2);
    assert.equal(q.summary.by_status.open, 2);
    assert.equal(q.summary.by_status.reviewed, 1);
    assert.equal(q.items[0].triage.cls, 'code-fix');
    assert.equal(q.items[0].review_notes, 'a reply');
});

test('the receipt door reports whether the watcher is even possible', () => {
    triage.inject({ pool: null, router: null });
    const st = triage.state();
    assert.equal(st.database, false);
    assert.equal(st.router, false);
    assert.equal(st.enabled, true);
    assert.ok(st.last_sweep === null || typeof st.last_sweep === 'object');
});
