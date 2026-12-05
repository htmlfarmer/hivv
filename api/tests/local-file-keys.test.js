// api/tests/local-file-keys.test.js — P6's gateway seam.
//
// THE GAP THIS PINS: server.js read keys/*.json ONLY when there was no
// database (if (!pool)), and a company install REQUIRES Postgres — so on
// the install that most needs it, a file-backed provider was never read
// at all. router.loadKeys() now merges the file after every DB fill (and
// refreshes it in no-database mode), which makes
// "hivv company provider add" land within 60 seconds with no restart.
//
// Pure: a stub pool, a temp HIVV_DATA_DIR, no sockets.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const AIRouter = require('../lib/router');

// The constructor starts a REF'D 10s spare-time interval that keeps this
// file alive forever after the last assertion — the same neutralization
// route-prefs.test.js uses. The monitor is not what P6 pins.
AIRouter.prototype.startSpareTimeMonitor = function () {};

async function withDataDir(fn) {
    const saved = process.env.HIVV_DATA_DIR;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hivv-p6-'));
    process.env.HIVV_DATA_DIR = dir;
    const writeKey = (name, spec) => {
        const kd = path.join(dir, 'keys');
        fs.mkdirSync(kd, { recursive: true, mode: 0o700 });
        fs.writeFileSync(path.join(kd, name + '.json'), JSON.stringify(spec));
    };
    const stubPool = { query: async () => ({ rows: [] }) };
    try {
        return await fn({ dir, writeKey, stubPool });
    } finally {
        if (saved === undefined) delete process.env.HIVV_DATA_DIR;
        else process.env.HIVV_DATA_DIR = saved;
        fs.rmSync(dir, { recursive: true, force: true });
    }
}

const VLLM = {
    name: 'vllm',
    api_key: 'none',
    api_endpoint: 'http://10.0.0.5:8000/v1',
    model: 'qwen3-32b',
};

test('P6: loadKeys merges keys/*.json even WITH a database (the company seam)', async () => {
    await withDataDir(async ({ writeKey, stubPool }) => {
        writeKey('vllm', VLLM);
        const r = new AIRouter(stubPool);
        await r.loadKeys();
        // vllm is isLocal in PROVIDER_DEFAULTS → the local bucket
        const local = r.localProviderKeys.get('local:vllm') || [];
        const cloud = r.keysByProvider.get('local:vllm') || [];
        const entry = local[0] || cloud[0];
        assert.ok(entry, 'the file key must be loaded alongside the DB fill');
        // AIKey stores camelCase (providers.js): apiEndpoint / keyValue
        assert.equal(entry.key.apiEndpoint, 'http://10.0.0.5:8000/v1');
        assert.equal(entry.key.model, 'qwen3-32b');
        assert.equal(entry.key.keyValue, 'none');
    });
});

test('P6: repeated cycles never duplicate a file key (loadKeys clears first)', async () => {
    await withDataDir(async ({ writeKey, stubPool }) => {
        writeKey('vllm', VLLM);
        const r = new AIRouter(stubPool);
        await r.loadKeys();
        await r.loadKeys();
        await r.loadKeys();
        const n = (r.localProviderKeys.get('local:vllm') || []).length
                + (r.keysByProvider.get('local:vllm') || []).length;
        assert.equal(n, 1, 'three cycles must leave exactly one entry');
    });
});

test('P6: a removed file disappears on the next cycle', async () => {
    await withDataDir(async ({ dir, writeKey, stubPool }) => {
        writeKey('vllm', VLLM);
        const r = new AIRouter(stubPool);
        await r.loadKeys();
        assert.equal((r.localProviderKeys.get('local:vllm') || []).length
            + (r.keysByProvider.get('local:vllm') || []).length, 1);
        fs.rmSync(path.join(dir, 'keys', 'vllm.json'));
        await r.loadKeys(); // the 60s tick after an operator deletes the file
        const n = (r.localProviderKeys.get('local:vllm') || []).length
                + (r.keysByProvider.get('local:vllm') || []).length;
        assert.equal(n, 0, 'the deleted file must not linger until a restart');
    });
});

test('P6: merge mode APPENDS — it never clears the DB fill', async () => {
    await withDataDir(async ({ stubPool }) => {
        const r = new AIRouter(stubPool);
        // a DB-style key already sitting in the map (no loadKeys here: the
        // point is merge's contract, not the cycle)
        const sentinel = { key: { keyValue: 'db-key', priority: 90 }, provider: {} };
        r.keysByProvider.set('openai', [sentinel]);
        await r.loadLocalFileKeys([{ name: 'vllm', api_key: 'none',
            api_endpoint: 'http://10.0.0.5:8000/v1' }], { merge: true });
        assert.equal(r.keysByProvider.get('openai')[0], sentinel,
            'merge mode must not clear pre-existing (DB) keys');
        assert.equal((r.localProviderKeys.get('local:vllm') || []).length, 1,
            'and must append the file key');
        // non-merge (the boot path) DOES clear — that is its contract
        await r.loadLocalFileKeys([{ name: 'vllm', api_key: 'none',
            api_endpoint: 'http://10.0.0.5:8000/v1' }]);
        assert.equal(r.keysByProvider.has('openai'), false,
            'non-merge rebuilds from scratch (the no-database boot path)');
    });
});

test('P6: no-database mode refreshes file keys too (loadKeys, not just boot)', async () => {
    await withDataDir(async ({ writeKey }) => {
        writeKey('ollama', { name: 'ollama', api_key: 'none',
            api_endpoint: 'http://127.0.0.1:11434/v1' });
        const r = new AIRouter(null); // pool === null → local-first
        await r.loadKeys();
        const n = (r.localProviderKeys.get('local:ollama') || []).length
                + (r.keysByProvider.get('local:ollama') || []).length;
        assert.equal(n, 1, 'the 60s refresh must work without a database too');
    });
});

// ── 4B (HIVV_FAILOVER_PLAN): THE DIALECT WAS ALWAYS LOST ──────────────────
//
// Two lookups that could never match: readLocalKeys() did not forward the
// file's `format` (which `hivv keys add` writes), and loadLocalFileKeys
// asked PROVIDER_DEFAULTS for `api_format` / `defaultEndpoint` — keys it
// calls `format` / `url`. Both always missed, so a local Anthropic key
// was sent in the OPENAI dialect (404 on /v1/messages) with no default
// endpoint. These pin the LOOKUPS (the fields themselves), red-before.

test('4B: the file dialect reaches the provider — anthropic is not openai', async () => {
    await withDataDir(async ({ writeKey, stubPool }) => {
        // no endpoint on purpose: the default must come from PROVIDER_DEFAULTS
        writeKey('anthropic', { api_key: 'fake-ant', format: 'anthropic' });
        const r = new AIRouter(stubPool);
        await r.loadKeys();
        const entry = (r.keysByProvider.get('local:anthropic') || [])[0];
        assert.ok(entry, 'the anthropic file key must load');
        assert.equal(entry.provider.format, 'anthropic',
            'the FILE dialect must win — openai-by-default is the bug');
        assert.equal(entry.key.apiEndpoint,
            'https://api.anthropic.com/v1/messages',
            'a provider with no file endpoint gets PROVIDER_DEFAULTS.url');
        assert.equal(entry.provider.defaultEndpoint,
            'https://api.anthropic.com/v1/messages');
    });
});

test('4B: a bare PROVIDER_DEFAULTS file loads its own format and url', async () => {
    await withDataDir(async ({ writeKey, stubPool }) => {
        writeKey('mimo', { api_key: 'fake-mimo' });
        const r = new AIRouter(stubPool);
        await r.loadKeys();
        const entry = (r.keysByProvider.get('local:mimo') || [])[0];
        assert.ok(entry, 'a key file with only api_key must still load');
        assert.equal(entry.provider.format, 'openai',
            'mimo speaks the openai dialect — PROVIDER_DEFAULTS.format');
        assert.equal(entry.key.apiEndpoint,
            'https://token-plan-sgp.xiaomimimo.com/v1/chat/completions',
            'PROVIDER_DEFAULTS.url is the default endpoint (the old lookup asked for defaultEndpoint and got nothing)');
    });
});

test('4B: the FILE endpoint beats the provider default', async () => {
    await withDataDir(async ({ writeKey, stubPool }) => {
        writeKey('anthropic', {
            api_key: 'fake-ant', format: 'anthropic',
            api_endpoint: 'https://proxy.example/v1',
        });
        const r = new AIRouter(stubPool);
        await r.loadKeys();
        const entry = (r.keysByProvider.get('local:anthropic') || [])[0];
        assert.ok(entry);
        assert.equal(entry.key.apiEndpoint, 'https://proxy.example/v1',
            'an explicit file endpoint always wins');
        assert.equal(entry.provider.format, 'anthropic');
    });
});
