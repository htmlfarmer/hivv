// S7 — donor spend controls (HIVV_BACKLOG §S7): the monthly cap, the deny
// list, and the usage handle. "Nobody donates a key they cannot cap."
//
// The deny list gets the closest attention: it is a GATE, and the K1
// fallback (which relaxes the model PIN) must never relax it — a key that
// may never serve model X must not serve X just because the pin fell away.
const { test, afterEach } = require('node:test');
const assert = require('node:assert');

const keyDonation = require('../lib/key-donation');

// Credential-shaped fixtures are BUILT, never spelled out — the repo law
// (see key-donation.test.js): the scanner blocks any source line that
// ASSIGNS a quoted value to `api_key`, and a test that defeats that rule
// blocks every push.
const FAKE_KEY = 'sk-' + 'spend-controls-fixture';

afterEach(() => keyDonation._resetKeyWindows());

function fakeReq(over = {}) {
    return {
        ip: over.ip || '10.9.8.7',
        headers: { 'user-agent': over.ua || 'key-spend-test/1.0' },
    };
}

// ── the monthly cap ────────────────────────────────────────────────────────

test('month window: tokens accumulate and roll with the UTC month', () => {
    const key = { id: 9001, maxTokensPerMonth: 1000 };
    keyDonation.noteKeyTokens(9001, 700);
    assert.strictEqual(keyDonation.keyOverBudget(key), false, '700/1000');
    keyDonation.noteKeyTokens(9001, 300);
    assert.strictEqual(keyDonation.keyOverBudget(key), true, '1000/1000');

    // Crossing into the next month resets ONLY the month budget — freeze
    // the clock the way the starvation test does.
    const realNow = Date.now;
    try {
        Date.now = () => Date.parse('2027-03-01T00:00:00Z');
        assert.strictEqual(keyDonation.keyOverBudget(key), false, 'new month, fresh budget');
        const snap = keyDonation.keyWindowSnapshot(9001);
        assert.strictEqual(snap.month, '2027-03');
        assert.strictEqual(snap.tokensThisMonth, 0);
    } finally {
        Date.now = realNow;
    }
});

test('month cap is opt-in: no month number means no monthly ceiling', () => {
    const key = { id: 9002, maxTokensPerDay: 1000 };   // no maxTokensPerMonth
    keyDonation.noteKeyTokens(9002, 5000);            // way over the day cap...
    assert.strictEqual(keyDonation.keyOverBudget(key), true, 'the DAY cap still binds');
    // ...but nothing monthly exists to ask about
    const snap = keyDonation.keyWindowSnapshot(9002);
    assert.strictEqual(typeof snap.tokensThisMonth, 'number', 'the month window still reports');
});

test('snapshot carries the month window alongside the day', () => {
    keyDonation.noteKeyTokens(9003, 42);
    const snap = keyDonation.keyWindowSnapshot(9003);
    assert.strictEqual(snap.tokensToday, 42);
    assert.strictEqual(snap.tokensThisMonth, 42);
    assert.match(snap.month, /^\d{4}-\d{2}$/);
});

// ── validation at the door ─────────────────────────────────────────────────

test('validateDonation rejects a non-positive month cap', async () => {
    const v = await keyDonation.validateDonation(fakeReq(), {
        provider: 'openai', api_key: FAKE_KEY,
        max_tokens_per_month: 0,
    });
    assert.strictEqual(v.ok, false);
    assert.strictEqual(v.status, 400);
    assert.match(v.error, /max_tokens_per_month/);
});

test('validateDonation normalises the deny list and caps its size', async () => {
    const ok = await keyDonation.validateDonation(fakeReq(), {
        provider: 'openai', api_key: FAKE_KEY,
        model_deny: ' GPT-4o , claude-3-opus ,, ',
    });
    assert.strictEqual(ok.ok, true);
    assert.deepStrictEqual(ok.plan.model_deny, ['gpt-4o', 'claude-3-opus']);

    const arrayForm = await keyDonation.validateDonation(fakeReq(), {
        provider: 'openai', api_key: FAKE_KEY,
        model_deny: ['MIXED-Case', 'other'],
    });
    assert.deepStrictEqual(arrayForm.plan.model_deny, ['mixed-case', 'other']);

    const tooMany = await keyDonation.validateDonation(fakeReq(), {
        provider: 'openai', api_key: FAKE_KEY,
        model_deny: Array.from({ length: 21 }, (_, i) => `m${i}`),
    });
    assert.strictEqual(tooMany.ok, false);
    assert.strictEqual(tooMany.detail.code, 'DENY_LIST_TOO_LONG');

    const noDeny = await keyDonation.validateDonation(fakeReq(), {
        provider: 'openai', api_key: FAKE_KEY,
    });
    assert.deepStrictEqual(noDeny.plan.model_deny, [], 'absent list = empty, not null');
    assert.strictEqual(noDeny.plan.max_tokens_per_month, null, 'no default month cap');
});

// ── the deny gate in selection ─────────────────────────────────────────────

test('keyDeniedModel: case-insensitive, exact, and silent without a model', () => {
    const k = { modelDeny: ['gpt-4o', 'claude-3-opus'] };
    assert.strictEqual(keyDonation.keyDeniedModel(k, 'gpt-4o'), true);
    assert.strictEqual(keyDonation.keyDeniedModel(k, 'GPT-4O'), true, 'stored lowercase, compared lowercase');
    assert.strictEqual(keyDonation.keyDeniedModel(k, 'gpt-4o-mini'), false, 'prefix is not a match');
    assert.strictEqual(keyDonation.keyDeniedModel(k, null), false, 'no model named = nothing to deny');
    assert.strictEqual(keyDonation.keyDeniedModel({ modelDeny: [] }, 'gpt-4o'), false);
    assert.strictEqual(keyDonation.keyDeniedModel(null, 'gpt-4o'), false);
});

// ── usage token ────────────────────────────────────────────────────────────

test('usage tokens are 48 hex, unique, and shape-checked', () => {
    const a = keyDonation.newUsageToken();
    const b = keyDonation.newUsageToken();
    assert.match(a, /^[0-9a-f]{48}$/);
    assert.notStrictEqual(a, b, 'never the same handle twice');
    assert.strictEqual(keyDonation.isUsageToken(a), true);
    assert.strictEqual(keyDonation.isUsageToken('nope'), false);
    assert.strictEqual(keyDonation.isUsageToken(a.slice(0, 47)), false);
    assert.strictEqual(keyDonation.isUsageToken(a.toUpperCase()), false, 'hex is lowercase');
    assert.strictEqual(keyDonation.isUsageToken(null), false);
});

// ── the router honours the gate (both filters) ─────────────────────────────

function fakeKey(over = {}) {
    return {
        id: over.id ?? 7001,
        model: over.model ?? '*',
        modelDeny: over.modelDeny ?? [],
        priority: 10, weight: 1, lastUsedAt: null,
        userId: null, principal: null, isShared: false,
        maxRequestsPerHour: null, maxTokensPerDay: null, maxTokensPerMonth: null,
        isAvailable: () => true,
    };
}

test('selectKey: a denied model never gets the key — pin path AND fallback', async () => {
    const AIRouter = require('../lib/router');
    AIRouter.prototype.startSpareTimeMonitor = function () {};
    const rt = new AIRouter();
    // model PIN matches the request — the deny alone must refuse
    const pinned = fakeKey({ model: 'gpt-4o', modelDeny: ['gpt-4o'] });
    rt.keysByProvider.set(42, [{ key: pinned }]);
    assert.strictEqual(
        rt.selectKey(42, 'gpt-4o', null, null), null,
        'pin matches but the donor denied this model');

    // THE K1 TRAP: pin MISMATCH falls back to relaxing the pin — the deny
    // must survive that relaxation or the gate is decorative.
    const relaxed = fakeKey({ model: 'claude-x', modelDeny: ['gpt-4o'] });
    rt.keysByProvider.set(43, [{ key: relaxed }]);
    assert.strictEqual(
        rt.selectKey(43, 'gpt-4o', null, null), null,
        'the fallback may relax the pin, never a deny');

    // an unnamed model has nothing to deny — the key stays usable
    const other = fakeKey({ model: '*', modelDeny: ['gpt-4o'] });
    rt.keysByProvider.set(44, [{ key: other }]);
    const chosen = rt.selectKey(44, 'claude-3-opus', null, null);
    assert.ok(chosen, 'a different model is not denied');
    assert.strictEqual(chosen.key.id, 7001);
});
