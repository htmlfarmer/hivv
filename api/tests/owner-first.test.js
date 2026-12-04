'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const AIRouter = require('../lib/router');

function makeRouter() {
    const r = Object.create(AIRouter.prototype);
    r.providers = new Map(); r.keysByProvider = new Map();
    r.localEndpoints = []; r._priceMap = new Map();
    r._rankCache = { map: new Map(), at: 0 }; r._lastAttempt = new Map();
    r._sticky = new Map(); r.pool = null; r.policy = null; r.caps = null;
    r._routeCfg = Object.assign({}, AIRouter.DEFAULT_ROUTE_CFG, { jitter: 0 });
    r.loadBalancingStrategy = 'priority'; r.maxRetries = 1;
    return r;
}

const ownedKey = { id: 1, userId: 5, principal: 'user:5', sharePct: 0,
    model: '*', priority: 50, weight: 1, isShared: false,
    maxRequestsPerHour: null, maxTokensPerDay: null,
    isAvailable: () => true, keyName: 'mine' };
const donatedKey = { id: 2, userId: null, principal: null, sharePct: 0,
    model: '*', priority: 50, weight: 1, isShared: false,
    maxRequestsPerHour: null, maxTokensPerDay: null,
    isAvailable: () => true, keyName: 'donated' };

test('the caller who OWNS a cloud key is detected', () => {
    const r = makeRouter();
    r.keysByProvider = new Map([[7, [{ key: ownedKey }]]]);
    assert.equal(r._callerOwnsACloudKey({ userId: 5, keyScopes: ['user:5'] }), true);
    assert.equal(r._callerOwnsACloudKey({ userId: 9, keyScopes: ['user:9'] }), false);
});

test('a DONATION is nobody\'s key — it never makes the cloud tier first', () => {
    const r = makeRouter();
    r.keysByProvider = new Map([[7, [{ key: donatedKey }]]]);
    assert.equal(r._callerOwnsACloudKey({ userId: 5, keyScopes: ['user:5'] }), false);
});

test('the owner\'s key is tried BEFORE the local tier', async () => {
    const r = makeRouter();
    const order = [];
    r.keysByProvider = new Map([[7, [{ key: ownedKey }]]]);
    r._tryCloudTier = async () => { order.push('cloud'); return { ok: true, provider: 'minimax' }; };
    r.tryLocalAI = async () => { order.push('local'); return { ok: false }; };
    r._localSaturated = () => false;
    const res = await r.routeWithFailover([{ role: 'user', content: 'hi' }], {
        userId: 5, keyScopes: ['user:5'], privacy: 'any', route: {},
    });
    assert.equal(res.ok, true);
    assert.deepEqual(order, ['cloud'], 'the owner\'s own key answers first');
});

test('a caller with NO own key still gets the local tier first', async () => {
    const r = makeRouter();
    const order = [];
    r.keysByProvider = new Map([[7, [{ key: donatedKey }]]]);
    r._tryCloudTier = async () => { order.push('cloud'); return { ok: true }; };
    r.tryLocalAI = async () => { order.push('local'); return { ok: true, provider: 'a-bee' }; };
    r._localSaturated = () => false;
    const res = await r.routeWithFailover([{ role: 'user', content: 'hi' }], {
        userId: 5, keyScopes: ['user:5'], privacy: 'any', route: {},
    });
    assert.equal(res.ok, true);
    assert.deepEqual(order, ['local'], 'the hive\'s free bees still serve everyone else');
});

test('the privacy gate still forbids the owner\'s key when privacy says no', async () => {
    const r = makeRouter();
    const order = [];
    r.keysByProvider = new Map([[7, [{ key: ownedKey }]]]);
    r._tryCloudTier = async () => { order.push('cloud'); return { ok: true }; };
    r.tryLocalAI = async () => { order.push('local'); return { ok: true, provider: 'a-bee' }; };
    r._localSaturated = () => false;
    await r.routeWithFailover([{ role: 'user', content: 'hi' }], {
        userId: 5, keyScopes: ['user:5'], privacy: 'hive', route: {},
    });
    assert.deepEqual(order, ['local'], 'privacy wins over the owner\'s own key');
});

test('the cloud tier NAMES ITSELF in the receipt', async () => {
    // Without this the receipt said 'unknown' and X-Hivv-Answered-By was
    // absent — so a client could not tell whether their OWN key had been used
    // at all. The local tier names itself 'node/model (direct)'; the cloud
    // names itself 'provider/model (cloud)'.
    const r = Object.create(AIRouter.prototype);
    r.maxRetries = 1;
    r._cloudCandidates = () => ({ candidates: [
        { name: 'minimax', provider: { id: 4, name: 'minimax', is_cloud: true } },
    ] });
    r.selectKey = () => ({ key: { id: 1, keyName: 'mine' } });
    r._clientFor = () => ({
        makeRequest: async () => ({ ok: true, latency: 5, data: { choices: [{ message: { content: 'hi' } }] } }),
    });
    r._noteProviderSpend = () => {};
    const res = await r._tryCloudTier([{ role: 'user', content: 'hi' }], null,
        { privacy: 'any' }, null, null);
    assert.equal(res.ok, true);
    assert.equal(res.provider, 'minimax');
    assert.equal(res.answeredBy, 'minimax/auto (cloud)',
        'the receipt must NAME the provider that answered');
});
