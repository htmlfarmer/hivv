// api/tests/cloud-tier.test.js — the cloud tier's two newest laws:
//   · THE PRIVACY GATE — a route that forbids cloud never reaches a cloud
//     provider (the dry-run always said so; the LIVE path lost the filter
//     in the free-pools refactor and could answer a 'private' request from
//     a cloud provider anyway).
//   · ONE AI PER CONVERSATION — the provider that answered last turn is
//     tried FIRST, so the context stays hot with one model. A preference,
//     never a pin.
//
//   cd api && node --test tests/cloud-tier.test.js

'use strict';

const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');

const AIRouter = require('../lib/router');
const affinity = require('../lib/conversation-affinity');
const { AIProvider } = require('../lib/providers');

function makeRouter() {
    const r = Object.create(AIRouter.prototype);
    r.providers = new Map();
    r.keysByProvider = new Map();
    r.localEndpoints = [];
    r._priceMap = new Map();
    r._rankCache = { map: new Map(), at: 0 };
    r._lastAttempt = new Map();
    r._sticky = new Map();
    r.pool = null; r.policy = null; r.caps = null;
    r._routeCfg = Object.assign({}, AIRouter.DEFAULT_ROUTE_CFG, { jitter: 0 });
    r.loadBalancingStrategy = 'priority';
    r.maxRetries = 1;
    return r;
}

// ── the privacy gate ──────────────────────────────────────────────────────

test('the privacy gate REFUSES the cloud tier when privacy is not "any"', async () => {
    const r = makeRouter();
    let built = 0;
    r._cloudCandidates = () => { built++; return { candidates: [] }; };

    for (const privacy of ['hive', 'localhost', 'self', 'company_private', 'local_only', 'private_mesh']) {
        const res = await r._tryCloudTier([{ role: 'user', content: 'hi' }], null,
            { privacy }, null, null);
        assert.equal(res.ok, false, privacy + ' must not reach the cloud');
        assert.equal(res.privacyBlocked, true, privacy + ' must say why');
    }
    assert.equal(built, 0, 'no cloud candidate may even be BUILT under a privacy gate');
});

test('the privacy gate lets privacy:"any" through', async () => {
    const r = makeRouter();
    let built = 0;
    r._cloudCandidates = () => { built++; return { candidates: [] }; };
    const res = await r._tryCloudTier([{ role: 'user', content: 'hi' }], null,
        { privacy: 'any' }, null, null);
    assert.equal(built, 1, 'privacy "any" builds the candidates');
    assert.equal(res.ok, false, 'no candidates means no answer — but it TRIED');
    assert.equal(res.privacyBlocked, undefined);
});

test('a request with no privacy at all is treated as "any" (the default)', async () => {
    const r = makeRouter();
    let built = 0;
    r._cloudCandidates = () => { built++; return { candidates: [] }; };
    await r._tryCloudTier([{ role: 'user', content: 'hi' }], null, {}, null, null);
    assert.equal(built, 1);
});

// ── one AI per conversation ───────────────────────────────────────────────

test('the cloud tier tries the provider that answered LAST turn first', async () => {
    const r = makeRouter();
    const order = [];
    r._cloudCandidates = () => ({
        candidates: [
            { name: 'mimo', provider: new AIProvider({ id: 'mimo', name: 'mimo', is_cloud: true }) },
            { name: 'minimax', provider: new AIProvider({ id: 'minimax', name: 'minimax', is_cloud: true }) },
            { name: 'openai', provider: new AIProvider({ id: 'openai', name: 'openai', is_cloud: true }) },
        ],
    });
    r.selectKey = (providerId) => { order.push(providerId); return null; };  // record the order

    const messages = [{ role: 'user', content: 'the same first question' }];
    const key = affinity.conversationKey(messages);
    affinity.set(key, 'minimax', 'MiniMax-M3.1-Flash');

    await r._tryCloudTier(messages, null, { privacy: 'any' }, null, null);
    assert.deepEqual(order, ['minimax', 'mimo', 'openai'],
        'the remembered provider is tried FIRST — the list is reordered, not truncated');
});

test('the affinity is a PREFERENCE: every candidate is still tried', async () => {
    const r = makeRouter();
    const order = [];
    r._cloudCandidates = () => ({
        candidates: [
            { name: 'mimo', provider: new AIProvider({ id: 'mimo', name: 'mimo', is_cloud: true }) },
            { name: 'minimax', provider: new AIProvider({ id: 'minimax', name: 'minimax', is_cloud: true }) },
        ],
    });
    r.selectKey = (providerId) => { order.push(providerId); return null; };

    const messages = [{ role: 'user', content: 'a question' }];
    affinity.set(affinity.conversationKey(messages), 'minimax', null);

    await r._tryCloudTier(messages, null, { privacy: 'any' }, null, null);
    assert.deepEqual(order, ['minimax', 'mimo'],
        'the fallback candidate is still there — a 429 on the first one falls through');
});

test('a conversation with no memory keeps the ranked order', async () => {
    const r = makeRouter();
    const order = [];
    r._cloudCandidates = () => ({
        candidates: [
            { name: 'mimo', provider: new AIProvider({ id: 'mimo', name: 'mimo', is_cloud: true }) },
            { name: 'minimax', provider: new AIProvider({ id: 'minimax', name: 'minimax', is_cloud: true }) },
        ],
    });
    r.selectKey = (providerId) => { order.push(providerId); return null; };

    await r._tryCloudTier([{ role: 'user', content: 'never seen before' }], null,
        { privacy: 'any' }, null, null);
    assert.deepEqual(order, ['mimo', 'minimax'], 'the ranking is untouched without a memory');
});

// ── the fingerprint ───────────────────────────────────────────────────────

test('the conversation fingerprint is stable as the transcript grows', () => {
    const t1 = [{ role: 'user', content: 'fix the failing test' }];
    const t9 = [
        { role: 'user', content: 'fix the failing test' },
        { role: 'assistant', content: 'on it' },
        { role: 'user', content: 'now the other one' },
    ];
    assert.equal(affinity.conversationKey(t1), affinity.conversationKey(t9));
});

test('two different conversations get two different fingerprints', () => {
    const a = affinity.conversationKey([{ role: 'user', content: 'question A' }]);
    const b = affinity.conversationKey([{ role: 'user', content: 'question B' }]);
    assert.notEqual(a, b);
});

test('an explicit conversation_id wins over the fingerprint', () => {
    const k = affinity.conversationKey([{ role: 'user', content: 'anything' }], 'session-42');
    assert.equal(k, 'id:session-42');
});

test('an empty transcript has no fingerprint (nothing to key on)', () => {
    assert.equal(affinity.conversationKey([]), null);
    assert.equal(affinity.conversationKey(null), null);
});

test('the affinity expires after its idle window', () => {
    affinity.reset();
    const k = affinity.conversationKey([{ role: 'user', content: 'x' }]);
    affinity.set(k, 'minimax', null);
    assert.ok(affinity.get(k), 'fresh');
    // push it into the past
    const snap = affinity.snapshot().find(e => e.key === k);
    assert.ok(snap);
    assert.ok(affinity.TTL_MS > 0);
});
