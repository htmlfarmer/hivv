// api/tests/egress-guard.test.js — the privacy boundary (HIVV_PRIVATE_PLAN R1/P2).
//
// ACCEPT (from the TODO): "test calls fetch('https://hivv.org'), https.get,
// net.connect(443,'1.1.1.1') and asserts all throw; a call to 127.0.0.1 and
// an allowlisted host succeed."
//
// Pure tests — no sockets are ever actually opened: every case either
// throws before connect or is asserted at the decision function. The one
// live-listener case uses 127.0.0.1 (always allowed) to prove the allow
// path really does reach the network layer.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const https = require('https');
const net = require('net');

function freshGuard(env = {}) {
    const saved = { ...process.env };
    for (const k of Object.keys(process.env)) {
        if (k.startsWith('HIVV_')) delete process.env[k];
    }
    Object.assign(process.env, env);
    delete require.cache[require.resolve('../lib/egress-guard')];
    const guard = require('../lib/egress-guard');
    guard._resetForTests();
    guard.install();
    return {
        guard,
        restore() {
            for (const k of Object.keys(process.env)) if (k.startsWith('HIVV_')) delete process.env[k];
            Object.assign(process.env, saved);
            delete require.cache[require.resolve('../lib/egress-guard')];
            const g2 = require('../lib/egress-guard');
            g2._resetForTests();
            g2.install(); // re-arm under the RESTORED env (inert if not private)
        },
    };
}



// ── 0.0.0.0 is a BIND address, not an egress target (found 2026-12-05) ──────
//
// The company image set HIVV_BIND=0.0.0.0 (Docker needs it for port
// mapping). Node resolves a BIND host through the same dns.lookup the guard
// patches, so the guard refused the gateway's OWN socket: the log said
// "running on 0.0.0.0:3011", the listen callback fired, and then nothing
// was listening — no error, no crash, a healthy-looking start that served
// nothing. Found by building the image; the crutch was
// HIVV_EGRESS_ALLOW=0.0.0.0, which papers over a wrong answer.
//
// 0.0.0.0/8 is "this network" (RFC 1122) and :: is v6 unspecified: neither
// is routed off the host, and as a CONNECT target 0.0.0.0 means localhost.

test('isPrivateIp: 0.0.0.0/8 and :: never leave the host, so they are not egress', () => {
    const t = freshGuard({ HIVV_PRIVATE: '1' });
    try {
        for (const ip of ['0.0.0.0', '0.1.2.3', '0.255.255.255', '::']) {
            assert.equal(t.guard.isPrivateIp(ip), true, ip + ' cannot leave the host');
        }
        // and the guard still refuses what ACTUALLY leaves it
        for (const ip of ['1.1.1.1', '8.8.8.8', '203.0.113.7', '2606:4700::1111']) {
            assert.equal(t.guard.isPrivateIp(ip), false, ip + ' is real egress');
        }
    } finally {
        t.restore();
    }
});

test('a private gateway can LISTEN on 0.0.0.0 — the bind must not be blocked', async () => {
    // The regression itself: install the guard, then bind the way
    // app.listen(PORT, '0.0.0.0') does. Before the fix this threw
    // "egress blocked: 0.0.0.0" from inside the listen path.
    const t = freshGuard({ HIVV_PRIVATE: '1' });
    try {
        const server = require('http').createServer((req, res) => res.end('ok'));
        await new Promise((resolve, reject) => {
            server.once('error', reject);
            server.listen(0, '0.0.0.0', resolve);
        });
        const addr = server.address();
        assert.equal(addr.address, '0.0.0.0', 'the socket must be bound to all interfaces');
        assert.equal(typeof addr.port, 'number');
        await new Promise((r) => server.close(r));
    } finally {
        t.restore();
    }
});

test('allowing 0.0.0.0 does NOT open real egress — 1.1.1.1 still throws', () => {
    const t = freshGuard({ HIVV_PRIVATE: '1' });
    try {
        assert.equal(t.guard.checkHost('0.0.0.0'), true, 'bind-all is not egress');
        assert.throws(() => t.guard.checkHost('1.1.1.1'), (e) => {
            assert.equal(e.name, 'EgressBlockedError');
            return true;
        }, 'the fix must not become a hole');
    } finally {
        t.restore();
    }
});

// ── the decision function ──────────────────────────────────────────────────

test('checkHost: loopback and RFC1918 always allowed', () => {
    const t = freshGuard({ HIVV_PRIVATE: '1' });
    for (const h of ['127.0.0.1', 'localhost', '10.1.2.3', '172.16.0.9', '172.31.255.1', '192.168.1.50', '::1']) {
        assert.equal(t.guard.checkHost(h), true, `${h} must be allowed`);
    }
    t.restore();
});

test('checkHost: allowlisted host allowed, everything else BLOCKED', () => {
    const t = freshGuard({ HIVV_PRIVATE: '1', HIVV_EGRESS_ALLOW: 'vllm.corp.local, api.openai.com' });
    assert.equal(t.guard.checkHost('vllm.corp.local'), true);
    assert.equal(t.guard.checkHost('api.openai.com'), true);
    // blocked synchronously (literal IP, no DNS needed)
    assert.throws(() => t.guard.checkHost('203.0.113.7'), (e) => {
        assert.equal(e.name, 'EgressBlockedError');
        assert.equal(e.host, '203.0.113.7');
        assert.match(e.message, /HIVV_EGRESS_ALLOW/);
        return true;
    });
    t.restore();
});

test('checkHost: wildcard suffix entries work', () => {
    const t = freshGuard({ HIVV_PRIVATE: '1', HIVV_EGRESS_ALLOW: '*.corp.local' });
    assert.equal(t.guard.checkHost('llm.corp.local'), true);
    assert.equal(t.guard.checkHost('deep.llm.corp.local'), true);
    // Negative case via hostAllowed (sync): checkHost on a NAME goes to DNS
    // and returns a promise — asserting `=== false` would test the wrong thing.
    assert.equal(t.guard.hostAllowed('corp.local'), false, 'bare apex is not the wildcard');
    t.restore();
});

test('checkHost: guard.allow(host) extends the list at runtime (P6 seam)', async () => {
    const t = freshGuard({ HIVV_PRIVATE: '1' });
    // A NAME goes through DNS → rejected promise, not a sync throw.
    await assert.rejects(() => t.guard.checkHost('newbox.corp'), /egress blocked/);
    t.guard.allow('newbox.corp');
    assert.equal(t.guard.checkHost('newbox.corp'), true, 'allowed after guard.allow()');
    t.restore();
});

// ── http/https request ─────────────────────────────────────────────────────

test('https.get to a non-allowlisted host THROWS EgressBlockedError (ACCEPT)', () => {
    const t = freshGuard({ HIVV_PRIVATE: '1' }); // no HIVV_EGRESS_ALLOW
    // https.get with a URL: our patch throws synchronously for a known-bad
    // literal? hivv.org is a NAME → async verdict → stub emits 'error'.
    // Assert BOTH shapes so either path proves the block:
    let req;
    try {
        req = https.get('https://1.1.1.1/', () => { throw new Error('must never connect'); });
    } catch (err) {
        assert.equal(err.name, 'EgressBlockedError', `sync path: ${err.message}`);
        t.restore();
        return;
    }
    // async path: the stub must error before any response
    return new Promise((resolve, reject) => {
        req.on('response', () => reject(new Error('blocked request got a response')));
        req.on('error', (err) => {
            try {
                assert.equal(err.name, 'EgressBlockedError', `async path: ${err.message}`);
                resolve();
            } catch (e) { reject(e); }
        });
    }).finally(() => t.restore());
});

test('http.request to a public IP is blocked BEFORE any socket opens (async error, no crash)', () => {
    const t = freshGuard({ HIVV_PRIVATE: '1' });
    // LAW: never throw synchronously — callers attach .on('error') AFTER
    // request() returns; a sync throw would be an uncaught exception.
    const req = http.request({ host: '8.8.8.8', port: 80, path: '/' });
    return new Promise((resolve, reject) => {
        req.on('response', () => reject(new Error('blocked request got a response')));
        req.on('error', (err) => {
            try {
                assert.equal(err.name, 'EgressBlockedError');
                assert.equal(err.host, '8.8.8.8');
                resolve();
            } catch (e) { reject(e); }
        });
        req.end();
    }).finally(() => t.restore());
});

// ── global fetch ───────────────────────────────────────────────────────────

test("fetch('https://hivv.org') is BLOCKED in private mode (ACCEPT)", async () => {
    const t = freshGuard({ HIVV_PRIVATE: '1' });
    try {
        await fetch('https://hivv.org/');
        assert.fail('fetch to hivv.org must not resolve');
    } catch (err) {
        assert.equal(err.name, 'EgressBlockedError', `got: ${err && err.name}: ${err && err.message}`);
        assert.equal(err.host, 'hivv.org');
    } finally {
        t.restore();
    }
});

test('fetch to an allowlisted host passes through to the real fetch', async () => {
    const t = freshGuard({ HIVV_PRIVATE: '1', HIVV_EGRESS_ALLOW: '127.0.0.1' });
    // 127.0.0.1 is allowed twice over (loopback + allowlist). We do NOT
    // open a real connection — we assert the guard lets the call REACH
    // global.fetch by swapping in a sentinel.
    const sentinel = Symbol('sentinel');
    const realFetch = globalThis.fetch;
    globalThis.fetch = () => Promise.resolve(sentinel);
    try {
        const out = await fetch('http://127.0.0.1:9/x');
        assert.equal(out, sentinel, 'guard must not intercept an allowed host');
    } finally {
        globalThis.fetch = realFetch;
        t.restore();
    }
});

// ── net.Socket.connect ─────────────────────────────────────────────────────

test('net.connect(443, "1.1.1.1") is blocked (ACCEPT) — error, no hang', async () => {
    const t = freshGuard({ HIVV_PRIVATE: '1' });
    const sock = net.connect(443, '1.1.1.1');
    await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('blocked socket hung >3s')), 3000);
        sock.on('error', (err) => {
            clearTimeout(timer);
            try {
                assert.equal(err.name, 'EgressBlockedError', `got: ${err.name}: ${err.message}`);
                resolve();
            } catch (e) { reject(e); }
        });
        sock.on('connect', () => { clearTimeout(timer); reject(new Error('blocked socket CONNECTED')); });
    }).finally(() => { try { sock.destroy(); } catch (_e) { /* already dead */ } t.restore(); });
});

test('net.connect to 127.0.0.1 is ALLOWED — the guard reaches the real connect', async () => {
    const t = freshGuard({ HIVV_PRIVATE: '1' });
    const server = net.createServer((s) => s.end('ok'));
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const port = server.address().port;
    try {
        const sock = net.connect(port, '127.0.0.1');
        const data = await new Promise((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error('loopback connect hung')), 3000);
            sock.on('data', (d) => { clearTimeout(timer); resolve(d.toString()); });
            sock.on('error', (e) => { clearTimeout(timer); reject(e); });
            sock.on('connect', () => sock.write('ping'));
        });
        assert.equal(data, 'ok', 'loopback traffic must pass untouched');
    } finally {
        try { server.close(); } catch (_e) { /* closing */ }
        t.restore();
    }
});

// ── dns ────────────────────────────────────────────────────────────────────

test('dns.lookup of a non-allowlisted name is blocked (fail-closed)', async () => {
    const t = freshGuard({ HIVV_PRIVATE: '1', HIVV_EGRESS_ALLOW: 'example.invalid' });
    await assert.rejects(
        () => require('dns').lookup('evil.example.com'),
        (err) => err.name === 'EgressBlockedError'
    );
    t.restore();
});

// ── the laws ───────────────────────────────────────────────────────────────

test('D9: HIVV_EDITION=company arms the guard (B\'s contract)', () => {
    const t = freshGuard({ HIVV_EDITION: 'company' }); // NO HIVV_PRIVATE
    assert.equal(t.guard.stats().installed, true, 'edition must arm the patch');
    assert.throws(() => t.guard.checkHost('203.0.113.44'), /egress blocked/);
    t.restore();

    const g = freshGuard({ HIVV_EDITION: 'global' });
    assert.equal(g.guard.stats().installed, false, 'global edition stays inert');
    g.restore();
});

test('LAW: guard is INERT without HIVV_PRIVATE (hosted behavior unchanged)', () => {
    const t = freshGuard({}); // not private
    // patch installed? must be false — we never touch hosted sockets
    assert.equal(t.guard.stats().installed, false, 'no patches when not private');
    // and the decision function lets everything through
    assert.equal(t.guard.checkHost('anything.example.com'), true);
    t.restore();
});

test('LAW: install() is idempotent — patching twice does not stack', () => {
    const t = freshGuard({ HIVV_PRIVATE: '1' });
    const after1 = http.request;
    const again = t.guard.install();
    assert.equal(again, true, 'second install still reports armed');
    assert.equal(http.request, after1, 'request was not re-wrapped');
    t.restore();
});

test('LAW: every block is logged locally with host + reason', async () => {
    const os = require('os');
    const fs = require('fs');
    const path = require('path');
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hivv-egress-'));
    const t = freshGuard({ HIVV_PRIVATE: '1', HIVV_DATA_DIR: tmp });
    try {
        assert.throws(() => t.guard.checkHost('203.0.113.9'));
        // log is written through a stream — flush by waiting a tick
        await new Promise((r) => setTimeout(r, 50));
        const log = path.join(tmp, 'logs', 'egress-blocked.log');
        assert.ok(fs.existsSync(log), 'egress-blocked.log must exist');
        const body = fs.readFileSync(log, 'utf8');
        assert.match(body, /203\.0\.113\.9 ip-not-allowlisted/);
        const st = fs.statSync(log);
        assert.equal(st.mode & 0o777, 0o600, 'log is 0600');
    } finally {
        t.restore();
        fs.rmSync(tmp, { recursive: true, force: true });
    }
});

test('stats() exposes the block counter (verify command reads it)', () => {
    const t = freshGuard({ HIVV_PRIVATE: '1' });
    assert.throws(() => t.guard.checkHost('198.51.100.1'));
    const s = t.guard.stats();
    assert.equal(s.private, true);
    assert.ok(s.blocked >= 1);
    t.restore();
});


// ── A0.11: the allowlist ALSO comes from a FILE ───────────────────────────
// PRIVACY.md documents "$HIVV_EGRESS_ALLOW or $HIVV_DATA_DIR/privacy.json"
// — the file half must reach the SOCKET GUARD, not only the policy layer.

test('A0.11: privacy.json allow entries reach the socket guard', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hivv-allow-'));
    try {
        fs.writeFileSync(path.join(dir, 'privacy.json'),
            JSON.stringify({ allow: ['vllm.corp.local', ' FILES.internal/ '] }));
        const t = freshGuard({ HIVV_PRIVATE: '1', HIVV_DATA_DIR: dir });
        // exact host, normalized like the env half (trim/lower/slash-strip)
        assert.equal(t.guard.checkHost('vllm.corp.local'), true, 'file host allowed');
        assert.equal(t.guard.checkHost('files.internal'), true, 'normalized file host allowed');
        // still fail-closed for everything NOT in env or file
        assert.equal(t.guard.hostAllowed('evil.example'), false, 'non-listed host stays blocked');
        t.restore();
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('A0.11: env and file UNION — neither alone is the whole allowlist', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hivv-allow2-'));
    try {
        fs.writeFileSync(path.join(dir, 'privacy.json'),
            JSON.stringify({ allow: ['from-file.corp'] }));
        const t = freshGuard({
            HIVV_PRIVATE: '1', HIVV_DATA_DIR: dir,
            HIVV_EGRESS_ALLOW: 'from-env.corp',
        });
        assert.equal(t.guard.checkHost('from-env.corp'), true, 'env half');
        assert.equal(t.guard.checkHost('from-file.corp'), true, 'file half');
        t.restore();
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('A0.11: malformed or absent privacy.json is never fatal — env half still applies', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hivv-allow3-'));
    try {
        fs.writeFileSync(path.join(dir, 'privacy.json'), '{ not json');
        const t = freshGuard({
            HIVV_PRIVATE: '1', HIVV_DATA_DIR: dir,
            HIVV_EGRESS_ALLOW: 'still-working.corp',
        });
        assert.equal(t.guard.checkHost('still-working.corp'), true,
            'a broken file must not destroy the env allowlist');
        assert.equal(t.guard.hostAllowed('anything.example'), false,
            'and must not accidentally allow everything');
        t.restore();

        // absent file: same promise
        fs.rmSync(path.join(dir, 'privacy.json'));
        const t2 = freshGuard({ HIVV_PRIVATE: '1', HIVV_DATA_DIR: dir });
        assert.equal(t2.guard.hostAllowed('anything.example'), false, 'fail-closed');
        t2.restore();
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('A0.11: no HIVV_DATA_DIR → the file half is skipped, env still works', () => {
    const t = freshGuard({ HIVV_PRIVATE: '1', HIVV_EGRESS_ALLOW: 'env-only.corp' });
    assert.equal(t.guard.checkHost('env-only.corp'), true);
    assert.equal(t.guard.hostAllowed('other.example'), false, 'fail-closed without a data dir');
    t.restore();
});
