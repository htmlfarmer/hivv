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

const NL = String.fromCharCode(10);

function fakeProvider(handler) {
    return new Promise((resolve) => {
        const server = http.createServer((req, res) => handler(req, res));
        server.listen(0, '127.0.0.1', () => {
            resolve({ server, port: server.address().port });
        });
    });
}

function clientFor(port) {
    const key = { id: 1, keyValue: 'k', keyName: 'x', model: 'm' };
    const provider = { name: 'fake', format: 'openai', defaultEndpoint: `http://127.0.0.1:${port}/v1/chat/completions` };
    return new ProviderClient(key, provider);
}

function streamFrames() {
    return [
        'data: ' + JSON.stringify({ choices: [{ delta: { content: 'he' } }], usage: null }) + NL + NL,
        'data: ' + JSON.stringify({ choices: [{ delta: { content: 'llo' } }], usage: null }) + NL + NL,
        'data: ' + JSON.stringify({ choices: [], usage: { total_tokens: 229, prompt_tokens: 212, completion_tokens: 17 } }) + NL + NL,
        'data: [DONE]' + NL,
    ];
}

test('a streamed reply reports the usage the provider sent', async () => {
    const { server, port } = await fakeProvider((req, res) => {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        for (const f of streamFrames()) { res.write(f); }
        res.end();
    });
    try {
        const res = await clientFor(port).makeRequest('m', [{ role: 'user', content: 'hi' }], new StreamCapture(), { timeout: 10000 });
        assert.equal(res.ok, true);
        assert.ok(res.usage, 'the stream must report a usage');
        assert.equal(res.usage.totalTokens, 229);
        assert.equal(res.usage.inputTokens, 212);
        assert.equal(res.usage.outputTokens, 17);
    } finally {
        server.close();
    }
});

test('the request ASKS for the usage (without asking, the provider sends none)', async () => {
    let asked = null;
    const { server, port } = await fakeProvider((req, res) => {
        let body = '';
        req.on('data', c => { body += c; });
        req.on('end', () => {
            asked = JSON.parse(body || '{}');
            res.writeHead(200, { 'Content-Type': 'text/event-stream' });
            for (const f of streamFrames()) { res.write(f); }
            res.end();
        });
    });
    try {
        await clientFor(port).makeRequest('m', [{ role: 'user', content: 'hi' }], new StreamCapture(), { timeout: 10000 });
        assert.deepStrictEqual(asked.stream_options, { include_usage: true },
            'the usage must be REQUESTED — otherwise the provider sends none');
    } finally {
        server.close();
    }
});

test('a frame SPLIT across two TCP reads is still read', async () => {
    // A TCP read can end in the MIDDLE of an SSE frame, and the usage block
    // is the frame we most want. Parsing each chunk on its own found nothing
    // half the time — and the reply size fell back to the delta count.
    const usageFrame = 'data: ' + JSON.stringify({ choices: [], usage: { total_tokens: 229, prompt_tokens: 212, completion_tokens: 17 } }) + NL + NL;
    const cut = Math.floor(usageFrame.length / 2);
    const { server, port } = await fakeProvider((req, res) => {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.write('data: ' + JSON.stringify({ choices: [{ delta: { content: 'hi' } }] }) + NL + NL);
        res.write(usageFrame.slice(0, cut));   // half a frame ...
        setTimeout(() => {
            res.write(usageFrame.slice(cut));   // ... and the rest
            res.write('data: [DONE]' + NL);
            res.end();
        }, 40);
    });
    try {
        const res = await clientFor(port).makeRequest('m', [{ role: 'user', content: 'hi' }], new StreamCapture(), { timeout: 10000 });
        assert.equal(res.ok, true);
        assert.ok(res.usage, 'a split frame must still be read');
        assert.equal(res.usage.totalTokens, 229);
    } finally {
        server.close();
    }
});

test('a provider that does not know stream_options is asked AGAIN without it', async () => {
    const bodies = [];
    const { server, port } = await fakeProvider((req, res) => {
        let body = '';
        req.on('data', c => { body += c; });
        req.on('end', () => {
            bodies.push(body);
            if (body.includes('stream_options')) {
                res.writeHead(400, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ error: { message: 'unknown field stream_options' } }));
                return;
            }
            res.writeHead(200, { 'Content-Type': 'text/event-stream' });
            for (const f of streamFrames()) { res.write(f); }
            res.end();
        });
    });
    try {
        const res = await clientFor(port).makeRequest('m', [{ role: 'user', content: 'hi' }], new StreamCapture(), { timeout: 10000 });
        assert.equal(res.ok, true, 'a 400 on a field we added must not cost the reply');
        assert.equal(bodies.length, 2, 'it asked twice: once with, once without');
        assert.ok(bodies[0].includes('stream_options'));
        assert.ok(!bodies[1].includes('stream_options'));
    } finally {
        server.close();
    }
});

test('a stream with NO usage still counts something (never a silent zero)', async () => {
    const { server, port } = await fakeProvider((req, res) => {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.write('data: ' + JSON.stringify({ choices: [{ delta: { content: 'hello there' } }] }) + NL + NL);
        res.write('data: [DONE]' + NL);
        res.end();
    });
    try {
        const res = await clientFor(port).makeRequest('m', [{ role: 'user', content: 'hi' }], new StreamCapture(), { timeout: 10000 });
        assert.equal(res.ok, true);
        assert.ok(res.usage, 'a usage block is always returned');
        assert.ok(res.usage.totalTokens > 0, 'a reply that says nothing about its size is a lie');
    } finally {
        server.close();
    }
});
