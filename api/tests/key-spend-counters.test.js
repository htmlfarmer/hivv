'use strict';

// api/tests/key-spend-counters.test.js — the durable spend counters.
//
//   cd api && node --test tests/key-spend-counters.test.js
//
// ai_keys.total_requests, ai_keys.total_tokens_used and ai_keys.last_used_at
// were READ by the donor's usage door and WRITTEN by nothing at all — so the
// door showed totals {requests: 0, tokens: 0} for every key, for ever, and
// last_used_at was permanently null.
//
// The in-memory window is the LIVE truth and it resets on restart; these
// counters are the LONG-TERM truth. Both matter: the share is measured
// against the live window, and the donor's door against the durable one.

const { test } = require('node:test');
const assert = require('node:assert/strict');

const AIRouter = require('../lib/router');

function makeRouter(queries) {
    const r = Object.create(AIRouter.prototype);
    r.pool = {
        query: (sql, params) => {
            queries.push({ sql: String(sql), params: params || [] });
            return Promise.resolve({ rows: [] });
        },
    };
    r.maxRetries = 1;
    return r;
}

test('a cloud spend writes the durable counters', async () => {
    const queries = [];
    const r = makeRouter(queries);
    r._noteDurableSpend(42, 1234);
    await new Promise(res => setImmediate(res));
    assert.strictEqual(queries.length, 1, 'the counter must be written');
    const q = queries[0];
    assert.match(q.sql, /UPDATE ai_keys/);
    assert.match(q.sql, /total_requests = COALESCE\(total_requests,0\) \+ 1/);
    assert.match(q.sql, /total_tokens_used = COALESCE\(total_tokens_used,0\) \+ \$2/);
    assert.match(q.sql, /last_used_at = NOW\(\)/);
    assert.deepStrictEqual(q.params, [42, 1234]);
});

test('the counter is FIRE-AND-FORGET — a reply never waits on it', async () => {
    const queries = [];
    const r = makeRouter(queries);
    // a pool that NEVER answers: the accounting must not become a hang
    r.pool.query = () => new Promise(() => {});
    const t0 = Date.now();
    r._noteDurableSpend(7, 10);
    await new Promise(res => setImmediate(res));
    assert.ok(Date.now() - t0 < 250, 'the spend path returned immediately');
});

test('a failing counter never breaks the reply', async () => {
    const r = makeRouter([]);
    r.pool.query = () => Promise.reject(new Error('the database is on fire'));
    assert.doesNotThrow(() => r._noteDurableSpend(7, 10));
    await new Promise(res => setImmediate(res));
});

test('no key id means no write (never a query for nothing)', () => {
    const queries = [];
    const r = makeRouter(queries);
    r._noteDurableSpend(null, 10);
    r._noteDurableSpend(undefined, 10);
    assert.strictEqual(queries.length, 0);
});

test('no pool means no write (local-first, no database)', () => {
    const r = Object.create(AIRouter.prototype);
    r.pool = null;
    assert.doesNotThrow(() => r._noteDurableSpend(7, 10));
});

test('the spend path records the tokens AND the request', async () => {
    const queries = [];
    const r = makeRouter(queries);
    r._noteProviderSpend(
        { id: 42, keyName: 'mine', principal: 'user:5', userId: 5 },
        { ok: true, data: { usage: { prompt_tokens: 100, completion_tokens: 50 } } },
        { keyScopes: ['user:5'] },
        5);
    await new Promise(res => setImmediate(res));
    assert.strictEqual(queries.length, 1);
    assert.deepStrictEqual(queries[0].params, [42, 150]);
});
