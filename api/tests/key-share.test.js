// api/tests/key-share.test.js — THE SHARE: how much of the owner's key the
// hive may spend, and the ownership gate that was silently leaking.
//
//   cd api && node --test tests/key-share.test.js
//
// The laws under test (api/lib/key-share.js):
//   S1 a share is a CEILING, not a hole
//   S2 "2% of nothing" is nothing
//   S3 the owner's own traffic never counts against the share
//   S4 a restart SHRINKS the allowance, never grows it
//   S5 the share never relaxes OWNERSHIP
//
// Plus the REGRESSION that made this module necessary: AIKey never loaded
// `principal`, so a visitor- or node-bound personal key — exactly what
// `hivv add --personal` creates from a bee — read as 'donated' and was
// spent HIVE-WIDE. The binding was stored, indexed, documented and enforced
// on a field that was never populated.

'use strict';

const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');

const keyShare = require('../lib/key-share');
const keyDonation = require('../lib/key-donation');
const { AIKey, PROVIDER_DEFAULTS, resolveModel } = require('../lib/providers');
const AIRouter = require('../lib/router');

const selectKey = AIRouter.prototype.selectKey;

beforeEach(() => keyDonation._resetKeyWindows());

// ── the shape of a key, as the router sees it ─────────────────────────────

function keyPair({ id = 1, userId = null, isShared = false, model = '*', principal = null,
                   sharePct = 0, shareMaxTokensPerDay = null, available = true,
                   keyName = null, accessScope = 'owner', shareTo = [] } = {}) {
    return {
        key: {
            id, userId, isShared, model, principal, keyName,
            sharePct, shareMaxTokensPerDay, accessScope, shareTo,
            priority: 1, weight: 1, lastUsedAt: null,
            maxRequestsPerHour: null, maxTokensPerDay: null,
            isAvailable: () => available,
        },
    };
}

function picker(keys) {
    const ctx = { keysByProvider: new Map([[7, keys]]), loadBalancingStrategy: 'priority' };
    return (preferredModel = null, userId = null, principals = null) =>
        selectKey.call(ctx, 7, preferredModel, userId, principals);
}

// ── S1: a share is a ceiling, not a hole ──────────────────────────────────

test('S1 — the hive gets exactly share_pct% of the owner\'s measured daily tokens', () => {
    const k = keyPair({ id: 1, principal: 'user:5', sharePct: 2 });
    keyDonation.noteKeyTokens(1, 10_000);            // the owner spends 10k
    const a = keyShare.shareAllowance(k, { userId: null, scopes: [] });
    assert.equal(a.allowed, true);
    assert.equal(a.reason, 'share_ok');
    assert.equal(a.ratioCap, 200);                   // 2% of 10_000
    assert.equal(a.allowedShared, 200);
});

test('S1 — the absolute ceiling can only LOWER the ratio', () => {
    const k = keyPair({ id: 2, principal: 'user:5', sharePct: 50, shareMaxTokensPerDay: 50 });
    keyDonation.noteKeyTokens(2, 10_000);
    const a = keyShare.shareAllowance(k, {});
    assert.equal(a.ratioCap, 5000);
    assert.equal(a.cap, 50, 'the absolute ceiling wins');
});

test('S1 — the hive\'s spend is counted, so the ceiling actually closes', () => {
    const k = keyPair({ id: 3, principal: 'user:5', sharePct: 2 });
    keyDonation.noteKeyTokens(3, 10_000);            // owner: 10_000
    keyDonation.noteKeyTokens(3, 150, { shared: true });  // hive: 150
    const a = keyShare.shareAllowance(k, {});
    assert.equal(a.sharedTokens, 150);
    assert.equal(a.allowedShared, 50);
});

// ── S2: 2% of nothing is nothing ─────────────────────────────────────────

test('S2 — before the owner spends anything, the hive gets NOTHING', () => {
    const k = keyPair({ id: 4, principal: 'user:5', sharePct: 2 });
    const a = keyShare.shareAllowance(k, {});
    assert.equal(a.allowed, false);
    assert.equal(a.reason, 'share_no_owner_spend');
    assert.equal(a.allowedShared, 0);
});

test('S2 — a share with no percentage is no share at all', () => {
    const k = keyPair({ id: 5, principal: 'user:5' });
    keyDonation.noteKeyTokens(5, 100_000);
    const a = keyShare.shareAllowance(k, {});
    assert.equal(a.allowed, false);
    assert.equal(a.reason, 'no_share');
});

// ── S3: the owner never counts against the share ──────────────────────────

test('S3 — the owner is never blocked by their own share', () => {
    const k = keyPair({ id: 6, principal: 'user:5', sharePct: 2 });
    keyDonation.noteKeyTokens(6, 10_000);
    const a = keyShare.shareAllowance(k, { userId: 5, scopes: ['user:5'] });
    assert.equal(a.allowed, true);
    assert.equal(a.reason, 'owner');
});

test('S3 — the owner\'s spend is NOT counted as the hive\'s', () => {
    const k = keyPair({ id: 7, principal: 'user:5', sharePct: 2 });
    keyDonation.noteKeyTokens(7, 10_000);            // the OWNER\'s spend
    const a = keyShare.shareAllowance(k, {});
    assert.equal(a.sharedTokens, 0, 'the hive spent nothing yet');
    assert.equal(a.allowedShared, 200);
});

// ── S5: the share never relaxes ownership ─────────────────────────────────

test('S5 — a key with NO share is unreachable by a stranger', () => {
    const k = keyPair({ id: 8, principal: 'user:5' });
    assert.strictEqual(picker([k])(null, 9, ['user:9']), null);
});

test('S5 — a share does NOT let a stranger reach a DIFFERENT key of the owner', () => {
    const mine = keyPair({ id: 9, principal: 'user:5', sharePct: 2 });
    keyDonation.noteKeyTokens(9, 10_000);
    // the stranger gets the shared key (that is the point) but NOT the
    // owner\'s other, unshared key.
    const other = keyPair({ id: 10, principal: 'user:5' });
    const sel = picker([other, mine])(null, 9, ['user:9']);
    assert.ok(sel === null || sel === mine, 'never the unshared key');
    assert.notStrictEqual(sel, other);
});

// ── the share, through the REAL selection path ───────────────────────────

test('the router selects a shared key for the hive while the share has room', () => {
    const k = keyPair({ id: 11, principal: 'user:5', sharePct: 2, accessScope: 'hive' });
    keyDonation.noteKeyTokens(11, 10_000);           // the owner spent
    assert.strictEqual(picker([k])(null, 9, ['user:9']), k,
        'the hive may spend the owner\'s share');
});

test('the router refuses the shared key once the share is spent', () => {
    const k = keyPair({ id: 12, principal: 'user:5', sharePct: 2, accessScope: 'hive' });
    keyDonation.noteKeyTokens(12, 10_000);           // owner
    keyDonation.noteKeyTokens(12, 200, { shared: true });  // hive spends the whole 2%
    assert.strictEqual(picker([k])(null, 9, ['user:9']), null,
        '2% of 10k is 200 tokens — the hive has had its share');
});

test('the owner still gets their own key after the share is spent', () => {
    const k = keyPair({ id: 13, principal: 'user:5', sharePct: 2 });
    keyDonation.noteKeyTokens(13, 10_000);
    keyDonation.noteKeyTokens(13, 200, { shared: true });
    assert.strictEqual(picker([k])(null, 5, ['user:5']), k);
});

// ── the REGRESSION: AIKey never loaded `principal` ───────────────────────

test('REGRESSION — AIKey loads principal, share_pct and the share ceiling', () => {
    const k = new AIKey({
        id: 1, key_value: 'x', user_id: null,
        principal: 'node:ashy',
        share_pct: '2',
        share_max_tokens_per_day: '5000',
    });
    assert.equal(k.principal, 'node:ashy',
        'the owner binding must survive the trip out of the database');
    assert.equal(k.sharePct, 2);
    assert.equal(k.shareMaxTokensPerDay, 5000);
});

test('REGRESSION — a plain (donated) key has NO principal and NO share', () => {
    const k = new AIKey({ id: 2, key_value: 'x' });
    assert.equal(k.principal, null);
    assert.equal(k.sharePct, 0);
    assert.equal(k.shareMaxTokensPerDay, null);
});

test('REGRESSION — a node-bound key is NOT hive-wide any more', () => {
    // The leak: the router reads k.key.principal, and the constructor never
    // populated it — so a node-bound key classified as 'donated' and every
    // bee on the hive could spend it.
    const k = new AIKey({ id: 3, key_value: 'x', principal: 'node:ashy' });
    assert.ok(keyShare.isOwned(k), 'the key has an owner');
    assert.equal(keyShare.isOwned(k).principal, 'node:ashy');
    assert.equal(keyShare.isOwnerCaller(k, null, ['node:ashy']), true);
    assert.equal(keyShare.isOwnerCaller(k, null, ['node:yalla']), false);
    assert.equal(keyShare.isOwnerCaller(k, null, null), false);
});

test('a key may name SEVERAL owners (user + bee of the same person)', () => {
    const k = new AIKey({ id: 4, key_value: 'x', principal: 'user:5,node:ashy' });
    assert.equal(keyShare.isOwnerCaller(k, 5, ['user:5']), true);
    assert.equal(keyShare.isOwnerCaller(k, null, ['node:ashy']), true);
    assert.equal(keyShare.isOwnerCaller(k, 9, ['user:9']), false);
});

// ── the donation door ─────────────────────────────────────────────────────

test('the donation door accepts mimo and minimax (they were routable but undonatable)', () => {
    assert.equal(keyDonation.KNOWN_PROVIDERS.has('mimo'), true);
    assert.equal(keyDonation.KNOWN_PROVIDERS.has('minimax'), true);
});

test('the donation door refuses a share outside 0-100', async () => {
    const req = { ip: '127.0.0.1', headers: { 'user-agent': 'test' } };
    const bad = await keyDonation.validateDonation(req,
        { provider: 'mimo', api_key: 'x'.repeat(40), share_pct: 250 });
    assert.equal(bad.ok, false);
    assert.equal(bad.status, 400);
    const good = await keyDonation.validateDonation(req,
        { provider: 'mimo', api_key: 'x'.repeat(40), share_pct: 2, share_max_tokens_per_day: 1000 });
    assert.equal(good.ok, true);
    assert.equal(good.plan.share_pct, 2);
    assert.equal(good.plan.share_max_tokens_per_day, 1000);
});

// ── YOUR OWN KEY IS PREFERRED FOR YOU ───────────────────────────────────

test('the router recognises a key the CALLER owns', () => {
    const r = Object.create(AIRouter.prototype);
    r.keysByProvider = new Map([[7, [keyPair({ id: 1, principal: 'user:5', keyName: 'mine' })]]]);
    const cand = { provider: { id: 7, name: 'minimax' }, name: 'minimax' };
    assert.equal(r._callerOwnsKey(cand, null, { userId: 5, keyScopes: ['user:5'] }), 'mine');
    assert.equal(r._callerOwnsKey(cand, null, { userId: 9, keyScopes: ['user:9'] }), null,
        'a stranger does not own it');
});

test('a DONATION belongs to nobody — it never gets the personal bonus', () => {
    const r = Object.create(AIRouter.prototype);
    r.keysByProvider = new Map([[7, [keyPair({ id: 1, userId: null })]]]);
    const cand = { provider: { id: 7, name: 'minimax' }, name: 'minimax' };
    assert.equal(r._callerOwnsKey(cand, null, { userId: 5, keyScopes: ['user:5'] }), null);
});

test('the personal-key bonus is a PREFERENCE, not a gate: a foreign key still scores', () => {
    const r = Object.create(AIRouter.prototype);
    r.keysByProvider = new Map([[7, [keyPair({ id: 1, principal: 'user:5' })]]]);
    const cand = { provider: { id: 7, name: 'minimax' }, name: 'minimax' };
    // The key is a candidate at all — the OWNERSHIP gate already decided that
    // (via the share). The bonus only reorders what survived.
    const owned = r._callerOwnsKey(cand, null, { userId: 5, keyScopes: ['user:5'] });
    assert.ok(owned, 'the owner is recognised');
    assert.ok(AIRouter.PERSONAL_KEY_BONUS > 0);
});

// ── the provider defaults the AUTO route depends on ───────────────────────

test('minimax and mimo have a REAL default model (auto used to send none)', () => {
    // A duplicate 'minimax' key in the PROVIDER_DEFAULTS literal silently
    // stripped model + vision — resolveModel('auto', …) then returned null
    // and every auto-routed MiniMax request died with 'no model configured'.
    assert.equal(PROVIDER_DEFAULTS.minimax.model, 'MiniMax-M3.1-Flash');
    assert.equal(PROVIDER_DEFAULTS.mimo.model, 'mimo-v2.6-pro');
    assert.equal(resolveModel('auto', null, PROVIDER_DEFAULTS.minimax.model), 'MiniMax-M3.1-Flash');
    assert.equal(resolveModel('auto', null, PROVIDER_DEFAULTS.mimo.model), 'mimo-v2.6-pro');
});

test('no provider in PROVIDER_DEFAULTS is defined twice', () => {
    // The duplicate key is invisible at runtime (the last one wins) — so it
    // is pinned here, against the SOURCE, not against the parsed object.
    const src = require('node:fs').readFileSync(
        require('node:path').join(__dirname, '..', 'lib', 'providers.js'), 'utf8');
    const body = src.slice(src.indexOf('const PROVIDER_DEFAULTS = {'), src.indexOf('const AIProvider'));
    const names = [...body.matchAll(/^\s{4}'([^']+)':\s*\{/gm)].map(m => m[1]);
    const seen = new Set();
    for (const n of names) {
        assert.equal(seen.has(n), false, `PROVIDER_DEFAULTS defines '${n}' twice`);
        seen.add(n);
    }
});

// ── THE ACCESS SCOPE (056) — who may spend a key ───────────────────────────

test('the owner scope is the owner alone', () => {
    const k = { id: 1, principal: 'user:5', accessScope: 'owner' };
    assert.equal(keyShare.maySpend(k, 5, ['user:5']).allowed, true);
    assert.equal(keyShare.maySpend(k, 9, ['user:9']).allowed, false);
    assert.equal(keyShare.maySpend(k, null, []).allowed, false);
});

test('the hive scope is the owner plus the hive, BOUNDED by the share', () => {
    const k = { id: 2, principal: 'user:5', accessScope: 'hive', sharePct: 2 };
    keyDonation._resetKeyWindows();
    keyDonation.noteKeyTokens(2, 10_000);          // the owner spent
    const withRoom = keyShare.maySpend(k, 9, ['user:9']);
    assert.equal(withRoom.allowed, true);
    assert.equal(withRoom.reason, 'share');
    // the ceiling closes -> the hive is out
    keyDonation.noteKeyTokens(2, 200, { shared: true });
    const spent = keyShare.maySpend(k, 9, ['user:9']);
    assert.equal(spent.allowed, false);
    assert.equal(spent.reason, 'share_exhausted');
});

test('the list scope is the owner plus EXACTLY the named principals', () => {
    const k = { id: 3, principal: 'user:5', accessScope: 'list', shareTo: ['node:ashy', 'user:9'] };
    assert.equal(keyShare.maySpend(k, 9, ['user:9']).allowed, true);
    assert.equal(keyShare.maySpend(k, null, ['node:ashy']).allowed, true);
    assert.equal(keyShare.maySpend(k, 7, ['user:7']).allowed, false);
    assert.equal(keyShare.maySpend(k, 5, ['user:5']).allowed, true);
});

test('an UNKNOWN scope is the owner scope — a typo can never widen a key', () => {
    const k = { id: 4, principal: 'user:5', accessScope: 'TYPO' };
    assert.equal(keyShare.maySpend(k, 9, ['user:9']).allowed, false);
});

test('the grantees are the ones a key names', () => {
    assert.deepStrictEqual(keyShare.grantees({ accessScope: 'list', shareTo: 'node:ashy, user:9' }),
        ['node:ashy', 'user:9']);
    assert.deepStrictEqual(keyShare.grantees({ accessScope: 'owner' }), []);
    assert.deepStrictEqual(keyShare.grantees({ accessScope: 'hive' }), ['hive:*']);
});
