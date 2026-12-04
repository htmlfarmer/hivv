'use strict';

// api/tests/stream-usage.test.js — a STREAM that reports its usage.
//
//   cd api && node --test tests/stream-usage.test.js
//
// THE BUG THIS PINS
// The hub talks to a cloud provider through a CAPTURE (not the socket), so
// the provider took the STREAMING branch — and that branch reported only a
// rough delta count and NO usage at all. The owner's tokens were therefore
// counted as ZERO, the share's base ('2% of YOUR daily tokens') was
// therefore always zero, and the hive's share could never open — no matter
// how much the owner spent.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');

const { ProviderClient, StreamCapture } = require('../lib/providers');

// A fake provider that streams like a real one: content deltas, then the
// usage block in the LAST frame (which is where OpenAI-compatible providers
// put it).
function fakeProvider(frames) {
    return new Promise((resolve) => {
        const server = http.createServer((req, res) => {
            res.writeHead(200, { 'Content-Type': 'text/event-stream' });
            for (const f of frames) { res.write(f); }
            res.end();
        });
        server.listen(0, '127.0.0.1', () => {
            resolve({ server, port: server.address().port });
        });
    });
}

const NL = String.fromCharCode(10);

test('a streamed reply reports the usage the provider sent', async () => {
    const frames = [
        'data: ' + JSON.stringify({ choices: [{ delta: { content: 'he' } }], usage: null }) + NL + NL,
        'data: ' + JSON.stringify({ choices: [{ delta: { content: 'llo' } }], usage: null }) + NL + NL,
        'data: ' + JSON.stringify({ choices: [], usage: { total_tokens: 229, prompt_tokens: 212, completion_tokens: 17 } }) + NL + NL,
        'data: [DONE]' + NL,
    ];
    const { server, port } = await fakeProvider(frames);
    try {
        const key = { id: 1, keyValue: 'k', keyName: 'x', model: 'm' };
        const provider = { name: 'fake', format: 'openai', defaultEndpoint: `http://127.0.0.1:${port}/v1/chat/completions` };
        const client = new ProviderClient(key, provider);
        const capture = new StreamCapture();
        const res = await client.makeRequest('m', [{ role: 'user', content: 'hi' }], capture, { timeout: 10000 });
        assert.equal(res.ok, true);
        assert.ok(res.usage, 'the stream must report a usage');
        assert.equal(res.usage.totalTokens, 229);
        assert.equal(res.usage.inputTokens, 212);
        assert.equal(res.usage.outputTokens, 17);
    } finally {
        server.close();
    }
});

test('a stream with NO usage still counts something (never a silent zero)', async () => {
    const frames = [
        'data: ' + JSON.stringify({ choices: [{ delta: { content: 'hello there' } }] }) + NL + NL,
        'data: [DONE]' + NL,
    ];
    const { server, port } = await fakeProvider(frames);
    try {
        const key = { id: 1, keyValue: 'k', keyName: 'x', model: 'm' };
        const provider = { name: 'fake', format: 'openai', defaultEndpoint: `http://127.0.0.1:${port}/v1/chat/completions` };
        const client = new ProviderClient(key, provider);
        const res = await client.makeRequest('m', [{ role: 'user', content: 'hi' }], new StreamCapture(), { timeout: 10000 });
        assert.equal(res.ok, true);
        assert.ok(res.usage, 'a usage block is always returned');
        assert.ok(res.usage.totalTokens > 0, 'a reply that says nothing about its size is a lie');
    } finally {
        server.close();
    }
});
