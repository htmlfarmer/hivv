// api/tests/private-mode.test.js — HIVV_PRIVATE (company mode) contracts.
//
// Pure tests (no database, no network) — they run anywhere, like the
// local-mode suite they extend. Plan: HIVV_PRIVATE_PLAN.md §3 (D1/D8), §5.

const test = require('node:test');
const assert = require('node:assert');

function fresh(env = {}) {
    const saved = { ...process.env };
    for (const k of Object.keys(process.env)) {
        if (k.startsWith('HIVV_')) delete process.env[k];
    }
    Object.assign(process.env, env);
    delete require.cache[require.resolve('../lib/private-mode')];
    delete require.cache[require.resolve('../lib/local-mode')];
    const mod = require('../lib/private-mode');
    const local = require('../lib/local-mode');
    return {
        mod,
        local,
        restore() {
            for (const k of Object.keys(process.env)) if (k.startsWith('HIVV_')) delete process.env[k];
            Object.assign(process.env, saved);
            delete require.cache[require.resolve('../lib/private-mode')];
            delete require.cache[require.resolve('../lib/local-mode')];
        },
    };
}

test('isPrivate reads HIVV_PRIVATE and accepts the usual truthy spellings', () => {
    for (const on of ['1', 'true', 'yes', 'on', 'ON']) {
        const t = fresh({ HIVV_PRIVATE: on });
        assert.equal(t.mod.isPrivate(), true, `HIVV_PRIVATE=${on} must be private`);
        t.restore();
    }
    for (const off of ['', '0', 'false', 'no', 'banana']) {
        const t = fresh({ HIVV_PRIVATE: off });
        assert.equal(t.mod.isPrivate(), false, `HIVV_PRIVATE=${off} must not be private`);
        t.restore();
    }
});

test('private IMPLIES local (isLocalOnly short-circuits for it)', () => {
    // The whole point of D-implies: every isLocalOnly() guard in server.js
    // (DB gating, health, hive joins) must hold under HIVV_PRIVATE=1 too,
    // even when HIVV_MODE says "auto".
    const t = fresh({ HIVV_PRIVATE: '1', HIVV_MODE: 'auto', HIVV_HIVE_JOIN: '1' });
    assert.equal(t.mod.isPrivate(), true);
    assert.equal(t.local.isLocalOnly(), true, 'isLocalOnly() must be true under private mode');
    assert.equal(t.local.isHiveAllowed(), false, 'private mode never joins the hive');
    t.restore();

    const n = fresh({ HIVV_MODE: 'auto' });
    assert.equal(n.local.isLocalOnly(), false, 'non-private auto mode unchanged');
    n.restore();
});

test('D9: HIVV_EDITION=company triggers enforcement too (B\'s contract)', () => {
    // Session B's installer sets ONLY the edition — enforcement keyed to
    // HIVV_PRIVATE alone would be inert on the installs it protects.
    const t = fresh({ HIVV_EDITION: 'company' });
    assert.equal(t.mod.isPrivate(), true, 'isPrivate must see the edition');
    assert.equal(t.local.isLocalOnly(), true, 'local-mode must see it');
    assert.equal(t.local.isHiveAllowed(), false, 'company never joins the hive');
    assert.equal(t.mod.assertSafeStartup().ok, true, 'loopback default still fine');
    const d = t.mod.describe();
    assert.equal(d.private, true, 'health posture reports private');
    t.restore();

    // Other editions do NOT arm enforcement.
    for (const ed of ['', 'personal', 'global', 'COMPANYX']) {
        const e = fresh({ HIVV_EDITION: ed });
        assert.equal(e.mod.isPrivate(), false, `edition='${ed}' must not arm`);
        e.restore();
    }
    // Both at once is fine (idempotent).
    const both = fresh({ HIVV_PRIVATE: '1', HIVV_EDITION: 'company' });
    assert.equal(both.mod.isPrivate(), true);
    both.restore();
});

test('bind: BOTH names reach the socket (HIVV_BIND + installer HIVV_BIND_HOST)', () => {
    // Session B's installer writes HIVV_BIND_HOST (--bind flag); plan D8
    // named HIVV_BIND. One concept, two names — the socket, the startup
    // gate and the posture must all read both (they used to disagree:
    // --bind was silently ignored by listen()).
    const a = fresh({ HIVV_PRIVATE: '1', HIVV_BIND_HOST: '0.0.0.0',
                      HIVV_ADMIN_TOKEN: 'a'.repeat(64) });
    assert.equal(a.mod.bindAddress(), '0.0.0.0');
    assert.equal(a.mod.effectiveBind(), '0.0.0.0');
    assert.equal(a.mod.assertSafeStartup().ok, true, 'LAN bind + strong token is allowed');
    a.restore();

    // The installer's --bind LAN WITHOUT a token must now be caught by the
    // startup gate (before the fix it was ignored entirely).
    const b = fresh({ HIVV_PRIVATE: '1', HIVV_BIND_HOST: '192.168.1.9' });
    assert.equal(b.mod.effectiveBind(), '192.168.1.9');
    assert.equal(b.mod.assertSafeStartup().ok, false,
        'installer --bind to LAN must demand HIVV_ADMIN_TOKEN');
    b.restore();

    // HIVV_BIND (plan name) wins when both are set.
    const c = fresh({ HIVV_BIND: '127.0.0.1', HIVV_BIND_HOST: '0.0.0.0' });
    assert.equal(c.mod.bindAddress(), '127.0.0.1');
    c.restore();

    // Mode defaults: private → loopback, hosted → the historical 0.0.0.0.
    const d = fresh({ HIVV_PRIVATE: '1' });
    assert.equal(d.mod.effectiveBind(), '127.0.0.1');
    d.restore();
    const e = fresh({});
    assert.equal(e.mod.effectiveBind(), '0.0.0.0');
    e.restore();
});

test('egressAllowlist parses HIVV_EGRESS_ALLOW into lowercase hosts', () => {
    const t = fresh({ HIVV_EGRESS_ALLOW: ' VLLM.corp.local, api.openai.com:443 , ,llm.internal/' });
    const list = t.mod.egressAllowlist();
    assert.ok(list instanceof Set);
    assert.deepEqual([...list].sort(), ['api.openai.com:443', 'llm.internal', 'vllm.corp.local']);
    t.restore();

    const e = fresh({});
    assert.equal(e.mod.egressAllowlist().size, 0, 'empty env → empty set, never undefined');
    e.restore();
});

test('assertSafeStartup: loopback bind is always fine', () => {
    const a = fresh({ HIVV_PRIVATE: '1', HIVV_BIND: '127.0.0.1' });
    assert.deepEqual(a.mod.assertSafeStartup(), { ok: true });
    a.restore();

    const b = fresh({ HIVV_PRIVATE: '1' }); // no HIVV_BIND → loopback default
    assert.equal(b.mod.assertSafeStartup().ok, true);
    b.restore();
});

test('assertSafeStartup: non-loopback bind WITHOUT a token refuses (R2)', () => {
    const t = fresh({ HIVV_PRIVATE: '1', HIVV_BIND: '0.0.0.0' });
    const res = t.mod.assertSafeStartup();
    assert.equal(res.ok, false);
    assert.match(res.reason, /HIVV_ADMIN_TOKEN/);
    assert.match(res.reason, /0\.0\.0\.0/);
    t.restore();
});

test('assertSafeStartup: non-loopback bind WITH a strong token proceeds', () => {
    const t = fresh({ HIVV_PRIVATE: '1', HIVV_BIND: '192.168.1.20', HIVV_ADMIN_TOKEN: 'a'.repeat(64) });
    assert.deepEqual(t.mod.assertSafeStartup(), { ok: true });
    t.restore();

    // A short token is not a token (32+ chars required).
    const s = fresh({ HIVV_PRIVATE: '1', HIVV_BIND: '0.0.0.0', HIVV_ADMIN_TOKEN: 'short' });
    assert.equal(s.mod.assertSafeStartup().ok, false);
    s.restore();
});

test('assertSafeStartup is a NO-OP when not private (hosted unchanged)', () => {
    // Production binds 0.0.0.0 with no HIVV_PRIVATE — this must never exit.
    const t = fresh({ HIVV_BIND: '0.0.0.0' });
    assert.deepEqual(t.mod.assertSafeStartup(), { ok: true });
    t.restore();
});

test('describe() feeds /api/health (R7) and is always JSON-safe', () => {
    const t = fresh({ HIVV_PRIVATE: '1', HIVV_DATA_DIR: '/home/co/hivv-company' });
    const d = t.mod.describe();
    assert.equal(d.private, true);
    assert.equal(d.egress, 'allowlist');
    assert.equal(d.bind, '127.0.0.1');
    assert.equal(d.data_dir, '/home/co/hivv-company');
    assert.doesNotThrow(() => JSON.stringify(d));
    t.restore();

    const n = fresh({});
    const pub = n.mod.describe();
    assert.equal(pub.private, false);
    assert.equal(pub.egress, 'open');
    assert.doesNotThrow(() => JSON.stringify(pub));
    n.restore();
});

test('isKeptPath is FAIL-CLOSED: unknown paths are not kept (D1)', () => {
    const t = fresh({ HIVV_PRIVATE: '1' });
    const k = t.mod.isKeptPath;
    // kept
    assert.equal(k('/v1/chat/completions'), true);
    assert.equal(k('/api/health'), true);
    assert.equal(k('/api/memory/search'), true, 'prefix match keeps subpaths');
    assert.equal(k('/api/mind/cards'), true);
    // dropped (from PRIVATE_DROP)
    assert.equal(k('/api/relay/jobs'), false);
    assert.equal(k('/api/hive/leaderboard'), false);
    assert.equal(k('/api/keys/donate'), false, 'the donate door can never be kept');
    assert.equal(k('/api/ip-info'), false, 'the ipapi.co leak is dropped');
    // FAIL-CLOSED: a route nobody has classified yet
    assert.equal(k('/api/brand-new-thing'), false, 'unclassified must default to 404');
    assert.equal(k('/v1/brand-new'), false);
    t.restore();
});

test('PRIVATE_KEEP and PRIVATE_DROP partition with no overlap', () => {
    const t = fresh({});
    const { PRIVATE_KEEP, PRIVATE_DROP } = t.mod;
    assert.ok(PRIVATE_KEEP.length > 0 && PRIVATE_DROP.length > 0);
    const keep = new Set(PRIVATE_KEEP);
    for (const p of PRIVATE_DROP) {
        assert.equal(keep.has(p), false, `${p} is on BOTH lists — pick one`);
    }
    // The doors a company must never lose, pinned:
    for (const must of ['/v1/chat/completions', '/api/health', '/api/private']) {
        assert.ok(keep.has(must), `${must} must be kept`);
    }
    // The doors a company must never get, pinned (prefixes):
    for (const never of ['/api/keys', '/api/relay', '/api/control', '/api/ip-info']) {
        assert.ok(PRIVATE_DROP.includes(never), `${never} must be dropped`);
    }
    // and their specific paths really are fail-closed at runtime:
    assert.equal(t.mod.isKeptPath('/api/keys/donate'), false, 'donate must 404 in private mode');
    t.restore();
});

test('local-mode isLocalOnly unchanged for ordinary configs (regression)', () => {
    const a = fresh({}); // no HIVV_* at all
    assert.equal(a.local.isLocalOnly(), false);
    a.restore();
    const b = fresh({ HIVV_MODE: 'local' });
    assert.equal(b.local.isLocalOnly(), true);
    b.restore();
});


test('egressAllowlist reads $HIVV_DATA_DIR/privacy.json too (A0.11)', () => {
    const fs = require('fs');
    const os = require('os');
    const path = require('path');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hivv-pm-allow-'));
    try {
        fs.writeFileSync(path.join(dir, 'privacy.json'),
            JSON.stringify({ allow: ['VLLM.corp.local', ' ', 'files.internal/'] }));
        const t = fresh({ HIVV_DATA_DIR: dir, HIVV_EGRESS_ALLOW: ' env.corp ' });
        const list = t.mod.egressAllowlist();
        assert.deepEqual([...list].sort(),
            ['env.corp', 'files.internal', 'vllm.corp.local'],
            'env half + file half, one normalization');
        t.restore();

        // malformed file → env half survives, never throws
        fs.writeFileSync(path.join(dir, 'privacy.json'), '{{{');
        const m = fresh({ HIVV_DATA_DIR: dir, HIVV_EGRESS_ALLOW: 'env.corp' });
        assert.deepEqual([...m.mod.egressAllowlist()], ['env.corp']);
        m.restore();
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});
