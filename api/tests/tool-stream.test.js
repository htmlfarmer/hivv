// api/tests/tool-stream.test.js — THE OWNERSHIP LAW of the streaming tool loop.
//
// THE BUG THIS PINS (proven live 2026-12-08, reproduced 3/3)
//   When OpenCode (or any OpenAI-compatible client) sends its OWN `tools`
//   array to https://hivv.org/v1/chat/completions, the hub's streaming tool
//   loop still intercepted EVERY tool_call frame and executed it hub-side via
//   execToolCall(). The model called a client-owned tool (`execute`, `bash`),
//   the hub's toolkit answered `unknown tool 'execute'`, the model burned its
//   rounds, and the stream ended on finish_reason:"tool_calls" with NO
//   content — every tool-using OpenCode session through hivv.org returned an
//   empty answer.
//
// THE LAW
//   The hub may only execute tool calls for tools IT attached to the request.
//   A tool_call naming anything else belongs to the CLIENT: its frame is
//   FORWARDED untouched (the client executes it and posts the tool result
//   back with its next request), never run hub-side, never counted as a hub
//   round.
//
// Run: node --test api/tests/tool-stream.test.js
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const s = require('../lib/tool-stream');
const tk = require('../lib/toolkit');

const REPO = path.join(__dirname, '..', '..');
const serverSrc = fs.readFileSync(path.join(REPO, 'api', 'server.js'), 'utf8');

// A fake express response that records every frame written to it.
function fakeRes() {
  const sent = [];
  return {
    sent,
    res: { setHeader() {}, write(x) { sent.push(x); }, end() {} },
  };
}

const frame = (delta) => `data: ${JSON.stringify({ choices: [{ delta }] })}\n\n`;
const DONE = 'data: [DONE]\n\n';
const order = (sent) => sent.map((f) => (f.includes('tool_calls') ? 'T' : f.includes('[DONE]') ? 'D' : 'C'));

// ── toolOwnership: who owns a tool call, decided once per request ──────────

test('client-supplied tools → every tool_call is the CLIENT\'s', () => {
  const clientTools = [
    { type: 'function', function: { name: 'execute', parameters: { type: 'object' } } },
    { type: 'function', function: { name: 'bash', parameters: { type: 'object' } } },
  ];
  const own = s.toolOwnership(clientTools, clientTools);
  assert.strictEqual(own.clientOwned, true, 'the client sent its own tools');
  assert.strictEqual(own.hubNames, null, 'the hub attached nothing of its own');
  assert.strictEqual(own.hubOwns({ function: { name: 'execute' } }), false);
});

test('hub-attached tools → the hub owns its own names (aliases included), nothing else', () => {
  const own = s.toolOwnership(null, tk.openaiSchemas());
  assert.strictEqual(own.clientOwned, false);
  assert.strictEqual(own.hubOwns({ function: { name: 'calculator' } }), true);
  // an alias of an attached tool is still the hub's tool
  assert.strictEqual(own.hubOwns({ function: { name: 'tz' } }), true);
  assert.strictEqual(own.hubOwns({ function: { name: 'calc' } }), true);
  // a name in NO attached schema — a client tool the model hallucinated —
  // is NOT the hub's: it must reach the client untouched.
  assert.strictEqual(own.hubOwns({ function: { name: 'execute' } }), false);
  assert.strictEqual(own.hubOwns({ function: { name: 'bash' } }), false);
});

test('opted-out request → neither side owns it (the old branch still guards)', () => {
  const own = s.toolOwnership(false, null);
  assert.strictEqual(own.clientOwned, false, 'opted-out is NOT client-owned');
  assert.strictEqual(own.hubNames, null);
});

// ── the interceptor: forwarding vs holding ─────────────────────────────────

test('client-owned round: tool frames are HELD during the round, then FORWARDED in order with the terminator last', () => {
  const { sent, res } = fakeRes();
  const i = new s.ToolStreamInterceptor(res, { clientOwnedTools: true });
  i.write(frame({ content: 'Let me run that.' }));           // content → live
  i.write(frame({ tool_calls: [{ index: 0, id: 'c1', function: { name: 'execute', arguments: '{}' } }] }));
  i.write(DONE);
  assert.deepStrictEqual(order(sent), ['C'], 'the tool frame must be held until release()');
  assert.strictEqual(i.passthroughRound(), true, 'the caller must be able to decide BEFORE release()');
  i.release();
  assert.deepStrictEqual(order(sent), ['C', 'T', 'D'],
    'frames must be forwarded in arrival order, terminator last');
  assert.strictEqual(sent.filter((f) => f.includes('tool_calls')).length, 1, 'exactly once');
});

test('hub-owned round: the hub\'s own tool frames are still held and dropped, the terminator is kept', () => {
  const { sent, res } = fakeRes();
  const i = new s.ToolStreamInterceptor(res, { hubToolNames: ['calculator', 'current_time'] });
  i.write(frame({ tool_calls: [{ index: 0, id: 'c2', function: { name: 'calculator', arguments: '{}' } }] }));
  i.write(DONE);
  assert.strictEqual(i.passthroughRound(), false, 'a hub tool is the hub\'s to run');
  i.release();
  assert.strictEqual(sent.filter((f) => f.includes('tool_calls')).length, 0, 'the hub ran it — the client never sees it');
  assert.ok(sent.some((f) => f.includes('[DONE]')), 'the stream still closes cleanly');
});

test('hub set given, model calls a CLIENT name → the frame passes through (defensive)', () => {
  const { sent, res } = fakeRes();
  const i = new s.ToolStreamInterceptor(res, { hubToolNames: ['calculator'] });
  i.write(frame({ tool_calls: [{ index: 0, id: 'c3', function: { name: 'bash', arguments: '{}' } }] }));
  i.write(DONE);
  assert.strictEqual(i.passthroughRound(), true, 'a name outside the hub\'s set belongs to the client');
  i.release();
  assert.deepStrictEqual(order(sent), ['T', 'D']);
});

test('legacy construction (no ownership opts) still holds everything — old behaviour preserved', () => {
  const { sent, res } = fakeRes();
  const i = new s.ToolStreamInterceptor(res);
  i.write(frame({ tool_calls: [{ index: 0, id: 'c4', function: { name: 'anything', arguments: '{}' } }] }));
  i.write(DONE);
  assert.strictEqual(i.passthroughRound(), false);
  i.release();
  assert.strictEqual(sent.filter((f) => f.includes('tool_calls')).length, 0);
  assert.ok(sent.some((f) => f.includes('[DONE]')));
});

test('a plain content round is untouched: live frames, terminator released, no passthrough', () => {
  const { sent, res } = fakeRes();
  const i = new s.ToolStreamInterceptor(res, { clientOwnedTools: true });
  i.write(frame({ content: 'hello' }));
  i.write(DONE);
  assert.deepStrictEqual(order(sent), ['C'], 'content is forwarded live');
  assert.strictEqual(i.passthroughRound(), false, 'no tool calls → not a passthrough round');
  i.release();
  assert.deepStrictEqual(order(sent), ['C', 'D']);
});

// ── the SERVER wiring: the law must be in the request path ─────────────────
// Source-shape pins (repo law: gate wiring by source shape, never a
// hardcoded verdict). Comments are stripped first — the comments on these
// branches literally mention execToolCall.

function stripJsComments(src) {
  return String(src)
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:])\/\/.*$/gm, '$1');
}

test('server.js: BOTH streaming loops branch to release/finish/break on a client-owned round — before any hub execution', () => {
  const src = stripJsComments(serverSrc);
  const blocks = [...src.matchAll(/if \(interceptor\.passthroughRound\(\)\) \{([\s\S]*?)break;/g)].map((m) => m[1]);
  assert.strictEqual(blocks.length, 2, 'the /v1 and /api/chat streaming loops each need the branch');
  for (const b of blocks) {
    assert.ok(b.includes('interceptor.release()'), 'the held frames must be released (forwarded)');
    assert.ok(b.includes('interceptor.finish()'), 'the stream must be closed');
    assert.ok(!b.includes('execToolCall'), 'a forwarded tool call must NEVER be executed hub-side');
    assert.ok(!b.includes('toolCallCount'), 'a client-owned round must not spend/count a hub round');
  }
});

test('server.js: BOTH non-streaming loops hand client-owned tool_calls back untouched', () => {
  const src = stripJsComments(serverSrc);
  // /v1 non-stream: break out of the loop on any call the hub does not own
  assert.ok(src.includes('if (toolCalls.some((tc) => !toolOwn.hubOwns(tc))) break;'),
    '/v1 non-stream must return client-owned tool_calls unchanged');
  // /api/chat non-stream: the round is decided BEFORE counting, and
  // execToolCall sits behind the clientOwnedRound guard
  assert.ok(src.includes('const clientOwnedRound'), '/api/chat non-stream must decide ownership');
  const guardIdx = src.indexOf('if (clientOwnedRound)');
  const execIdx = src.indexOf('await execToolCall(tc)');
  assert.ok(guardIdx > -1 && execIdx > -1 && guardIdx < execIdx,
    'the ownership guard must come before execToolCall');
  const guardBlock = src.slice(guardIdx, execIdx);
  assert.ok(guardBlock.includes('break;'), 'a client-owned round must exit the loop, not execute');
  // ownership is computed from the ATTACHMENT decision at both handlers
  const ownCalls = [...src.matchAll(/toolStreamLib\.toolOwnership\(tools, effectiveTools\)/g)];
  assert.strictEqual(ownCalls.length, 2, 'both /v1 and /api/chat must compute ownership');
});

test('server.js: the opted-out branch still guards before any ownership forwarding', () => {
  const src = stripJsComments(serverSrc);
  const optOuts = [...src.matchAll(/if \(!toolsAttached\) \{/g)];
  assert.ok(optOuts.length >= 4, 'every tool loop keeps its "client opted out" branch');
});
