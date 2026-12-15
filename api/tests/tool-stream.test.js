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


// ── THE FINISH-ORDER LAW (2026-12-15) ──────────────────────────────────────
//
// THE BUG THIS PINS (reproduced 2/2 live against https://hivv.org on
// 2026-12-15, and it is what broke OpenCode):
//   a finish_reason frame has an EMPTY delta → classifyFrame() called it
//   'other' → _forward() put it on the wire at once, while the tool_call
//   frames it describes were still held for release(). The client received
//     ... finish_reason:"tool_calls" … tool_calls … [DONE]
//   and AI-SDK threw "OpenAI Chat received content after the finish reason"
//   on every tool-using turn. Content-only rounds were fine, which is why
//   it looked intermittent.
//
// THE LAW: no payload frame (content or tool_calls) may be written after a
// finish frame. release() emits: held tools → finish → trailers → [DONE].

const finFrame = (reason) =>
  `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: reason }] })}\n\n`;
const usageFrame = `data: ${JSON.stringify({ id: 'chatcmpl-x', choices: [], usage: { total_tokens: 7 } })}\n\n`;

// The frame kinds, in the order they were WRITTEN to the client.
// Read the JSON, never substrings: a finish frame reading
// finish_reason:"tool_calls" also contains the letters "tool_calls".
function kindOf(f) {
  if (f.includes('[DONE]')) return 'D';
  let p = null;
  const m = /data:\s*(\{.*\})\s*$/s.exec(f);
  if (m) { try { p = JSON.parse(m[1]); } catch (_e) { p = null; } }
  const ch = p && Array.isArray(p.choices) ? p.choices[0] : null;
  const d = (ch && ch.delta) || {};
  if (ch && ch.finish_reason === 'stats') return 'U';      // the stats trailer
  if (ch && ch.finish_reason) return 'F';
  if (Array.isArray(d.tool_calls) && d.tool_calls.length) return 'T';
  if (p && (p.hivv_stats || p.usage)) return 'U';
  if (typeof d.content === 'string' && d.content) return 'C';
  return '?';
}
function kinds(sent) { return sent.map(kindOf); }

// The AI-SDK rule itself: once a finish is on the wire, nothing that carries
// content or tool_calls may follow it.
function violationsAfterFinish(sent) {
  const k = kinds(sent);
  const out = [];
  k.forEach((kind, i) => {
    if (kind !== 'F') return;
    for (let j = i + 1; j < k.length; j++) {
      if (k[j] === 'T' || k[j] === 'C') out.push(`${k[j]}@${j} after F@${i}`);
    }
  });
  return out;
}

test('THE FIX: a client-owned round puts the tool frames BEFORE the finish (the live OpenCode trace)', () => {
  const { sent, res } = fakeRes();
  const i = new s.ToolStreamInterceptor(res, { clientOwnedTools: true });
  // the exact shape the hub served live: content, tool frames, finish,
  // a usage frame, then [DONE]
  i.write(frame({ content: 'Let me run that.' }));
  i.write(frame({ tool_calls: [{ index: 0, id: 'c9', function: { name: 'execute', arguments: '{}' } }] }));
  i.write(finFrame('tool_calls'));
  i.write(usageFrame);
  i.write(DONE);
  assert.deepStrictEqual(kinds(sent), ['C'], 'nothing but content may be live before release()');
  i.release();
  assert.deepStrictEqual(kinds(sent), ['C', 'T', 'F', 'U', 'D'],
    'tools must be written BEFORE the finish, [DONE] last');
  assert.deepStrictEqual(violationsAfterFinish(sent), [], 'the AI-SDK rule: no payload after the finish');
});

test('THE FIX: a hub-owned round never leaks its finish in front of the next round content', () => {
  // A hub round that continues does NOT call release() — the interceptor is
  // discarded and a fresh one takes over. Nothing may have reached the wire.
  const { sent, res } = fakeRes();
  const i = new s.ToolStreamInterceptor(res, { hubToolNames: ['calculator'] });
  i.write(frame({ tool_calls: [{ index: 0, id: 'c10', function: { name: 'calculator', arguments: '{}' } }] }));
  i.write(finFrame('tool_calls'));
  i.write(DONE);
  assert.deepStrictEqual(sent, [], 'a continuing round must emit NOTHING — the old code leaked the finish here');
  // round 2, a fresh interceptor on the same response
  const i2 = new s.ToolStreamInterceptor(res, { hubToolNames: ['calculator'] });
  i2.write(frame({ content: 'The answer is 4.' }));
  i2.write(finFrame('stop'));
  i2.write(DONE);
  i2.release();
  assert.deepStrictEqual(kinds(sent), ['C', 'F', 'D']);
  assert.deepStrictEqual(violationsAfterFinish(sent), []);
});

test('THE FIX: finish() without release() still closes the stream cleanly (no held frames lost)', () => {
  const { sent, res } = fakeRes();
  const i = new s.ToolStreamInterceptor(res, { clientOwnedTools: true });
  i.write(frame({ tool_calls: [{ index: 0, id: 'c11', function: { name: 'execute', arguments: '{}' } }] }));
  i.write(finFrame('tool_calls'));
  i.write(DONE);
  i.finish();   // no release() on purpose — the safety net must flush
  assert.deepStrictEqual(kinds(sent), ['T', 'F', 'D'],
    'finish() must release first, or the client sees a stream with no finish at all');
  assert.deepStrictEqual(violationsAfterFinish(sent), []);
  i.finish();   // idempotent
  assert.strictEqual(sent.filter((f) => f.includes('[DONE]')).length, 1, '[DONE] exactly once');
});

test('THE FIX: a second release() forwards nothing (release is idempotent)', () => {
  const { sent, res } = fakeRes();
  const i = new s.ToolStreamInterceptor(res, { clientOwnedTools: true });
  i.write(frame({ tool_calls: [{ index: 0, id: 'c12', function: { name: 'execute', arguments: '{}' } }] }));
  i.write(finFrame('tool_calls'));
  i.write(DONE);
  i.release();
  const first = kinds(sent);
  i.release();
  assert.deepStrictEqual(kinds(sent), first, 'a repeated release() must not duplicate frames');
});

test('THE FIX: a stats trailer behind the finish keeps its order, and [DONE] is always last', () => {
  const { sent, res } = fakeRes();
  const i = new s.ToolStreamInterceptor(res, { clientOwnedTools: true });
  i.write(frame({ content: 'hi' }));
  i.write(finFrame('stop'));
  i.write(`data: ${JSON.stringify({ choices: [{ finish_reason: 'stats', index: 0, delta: {}, hivv_stats: { total_tokens: 3 } }] })}\n\n`);
  i.write(DONE);
  i.release();
  assert.deepStrictEqual(kinds(sent), ['C', 'F', 'U', 'D']);
  assert.deepStrictEqual(violationsAfterFinish(sent), []);
});

test('THE FIX: content that arrives after the finish is spliced in FRONT of it', () => {
  const { sent, res } = fakeRes();
  const i = new s.ToolStreamInterceptor(res, { clientOwnedTools: true });
  i.write(finFrame('stop'));
  i.write(frame({ content: 'late' }));
  i.write(DONE);
  i.release();
  assert.deepStrictEqual(kinds(sent), ['C', 'F', 'D']);
  assert.deepStrictEqual(violationsAfterFinish(sent), [], 'a late content frame must not survive the finish');
});

test('server.js: the opted-out branch still guards before any ownership forwarding', () => {
  const src = stripJsComments(serverSrc);
  const optOuts = [...src.matchAll(/if \(!toolsAttached\) \{/g)];
  assert.ok(optOuts.length >= 4, 'every tool loop keeps its "client opted out" branch');
});
