'use strict';

// api/tests/responses-adapter.test.js - the OpenAI RESPONSES surface.
//
// Codex speaks /v1/responses, and HIVV speaks /v1/chat/completions. This
// file pins the TRANSLATION between them - the shapes, the event names,
// and the one rule that matters most: a code-model client must get a
// code-model answer, or its tools are decoration.
//
// THE LAWS PINNED HERE
//   R1  the routing is not reimplemented (the door reuses the chat handler)
//   R2  a tool call crosses in the Responses SHAPE - flat on the way in,
//       flat function_call on the way out
//   R3  the SSE sequence is a contract, and the data.type MUST equal the
//       event name (a client dispatches on data.type)
//   R4  a refusal crosses as a refusal

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..', '..');
const adapter = require(path.join(ROOT, 'api', 'lib', 'responses-adapter.js'));
const server = fs.readFileSync(path.join(ROOT, 'api', 'server.js'), 'utf8');
const door = fs.readFileSync(path.join(ROOT, 'api', 'lib', 'responses-door.js'), 'utf8');

function frames(text) {
    const out = [];
    for (const block of text.split('\n\n')) {
        if (!block.trim()) continue;
        const ev = (block.split('event: ')[1] || '').split('\n')[0];
        const data = JSON.parse(block.split('data: ')[1]);
        out.push({ event: ev, data });
    }
    return out;
}

// ── R1 · the routing is not reimplemented ──────────────────────────────────
test('the responses door REUSES the chat handler', () => {
    assert.match(door, /chatHandler/);
    assert.ok(server.includes("responses-door').register(app, chatCompletionsHandler)"),
        'the responses door must be registered with the chat handler');
    // and the chat handler is a NAMED function, so there is ONE handler and
    // not two that can drift apart
    assert.ok(server.includes("async function chatCompletionsHandler(req, res) {"),
        'the chat handler must be a named function');
    assert.ok(server.includes("app.post('/v1/chat/completions', chatCompletionsHandler)"),
        'the chat handler must be the named one');
});

test('the door does not decide where a request goes', () => {
    // no router, no pool, no provider table: it TRANSLATES and delegates.
    assert.ok(!door.includes("require('./router')"),
        'the door must not route by itself');
    assert.ok(!door.includes("pool.query"),
        'the door must not query the database itself');
    assert.ok(door.includes("await chatHandler(req, res)"),
        'the door must delegate to the chat handler');
});

// ── the request: Responses -> chat ─────────────────────────────────────────
test('the instructions become the system message', () => {
    const body = adapter.toChatBody({
        model: 'auto',
        instructions: 'you are a coder',
        input: [{ role: 'user', content: [{ type: 'input_text', text: 'hi' }] }],
    });
    assert.equal(body.messages[0].role, 'system');
    assert.equal(body.messages[0].content, 'you are a coder');
    assert.equal(body.messages[1].role, 'user');
    assert.equal(body.messages[1].content, 'hi');
});

test('the input parts become text', () => {
    const body = adapter.toChatBody({
        input: [{ role: 'user', content: [
            { type: 'input_text', text: 'first' },
            { type: 'input_text', text: 'second' },
        ] }],
    });
    assert.equal(body.messages[0].content, 'first\nsecond');
});

// ── reasoning -> thinking (the coercion that used to force thinking OFF) ──
test('reasoning OBJECTS become a real thinking boolean', () => {
    // OpenAI's Responses API sends reasoning as an OBJECT. The chat door
    // coerces thinking with `=== true || === 'true' || === '1'`, so passing
    // the object across read as FALSE — a client that explicitly asked for
    // reasoning was answered with thinking switched off.
    assert.equal(adapter.toChatBody({ reasoning: { effort: 'high' } }).thinking, true);
    assert.equal(adapter.toChatBody({ reasoning: {} }).thinking, true);
    assert.equal(adapter.toChatBody({ reasoning: { effort: 'none' } }).thinking, false);
});

test('reasoning booleans and strings cross as themselves', () => {
    assert.equal(adapter.toChatBody({ reasoning: true }).thinking, true);
    assert.equal(adapter.toChatBody({ reasoning: false }).thinking, false);
    assert.equal(adapter.toChatBody({ reasoning: 'none' }).thinking, false);
    assert.equal(adapter.toChatBody({ reasoning: '' }).thinking, false);
    assert.equal(adapter.toChatBody({ reasoning: 'high' }).thinking, true);
});

test('an ABSENT reasoning field sets no thinking at all', () => {
    // Absent must stay absent: the hub's own default decides, and forcing
    // thinking:false here would override it for every client that never
    // mentioned reasoning.
    assert.ok(!('thinking' in adapter.toChatBody({})));
    assert.ok(!('thinking' in adapter.toChatBody({ reasoning: null })));
});

test('a function call in the input is replayed as a tool call', () => {
    const body = adapter.toChatBody({
        input: [
            { role: 'user', content: 'run it' },
            { type: 'function_call', call_id: 'call_1', name: 'exec', arguments: '{"cmd":"ls"}' },
        ],
    });
    const tc = body.messages[1].tool_calls[0];
    assert.equal(tc.id, 'call_1');
    assert.equal(tc.function.name, 'exec');
    assert.equal(tc.function.arguments, '{"cmd":"ls"}');
});

test('a function call output is replayed as the tool answer', () => {
    const body = adapter.toChatBody({
        input: [{ type: 'function_call_output', call_id: 'call_1', output: 'done' }],
    });
    assert.equal(body.messages[0].role, 'tool');
    assert.equal(body.messages[0].tool_call_id, 'call_1');
    assert.equal(body.messages[0].content, 'done');
});

// ── R2 · the tools cross in the right SHAPE ────────────────────────────────
test('a Responses tool becomes a NESTED chat tool', () => {
    const tool = adapter.toChatTool({
        type: 'function', name: 'exec_command', description: 'Runs a command',
        strict: false, parameters: { type: 'object', properties: { cmd: { type: 'string' } } },
    });
    assert.equal(tool.type, 'function');
    assert.equal(tool.function.name, 'exec_command');
    assert.equal(tool.function.description, 'Runs a command');
    assert.equal(tool.function.parameters.properties.cmd.type, 'string');
    assert.equal(tool.function.strict, false);
    // the FLAT shape must be gone
    assert.equal(tool.name, undefined);
});

test('a chat tool is left alone', () => {
    const tool = { type: 'function', function: { name: 'x' } };
    assert.deepStrictEqual(adapter.toChatTool(tool), tool);
});

test('the tools cross in the chat shape', () => {
    const body = adapter.toChatBody({
        tools: [{ type: 'function', name: 'exec_command', parameters: { type: 'object' } }],
    });
    assert.equal(body.tools[0].function.name, 'exec_command');
});

// ── the answer: chat -> Responses ───────────────────────────────────────────
test('a chat answer becomes a Responses body', () => {
    const body = adapter.toResponseBody({
        id: 'chatcmpl-1', model: 'auto',
        choices: [{ message: { role: 'assistant', content: 'Ok.' } }],
        usage: { prompt_tokens: 10, completion_tokens: 3, total_tokens: 13 },
    }, 'auto');
    assert.equal(body.object, 'response');
    assert.equal(body.status, 'completed');
    assert.equal(body.output_text, 'Ok.');
    assert.equal(body.output[0].type, 'message');
    assert.equal(body.output[0].content[0].type, 'output_text');
    assert.equal(body.output[0].content[0].text, 'Ok.');
    assert.equal(body.usage.input_tokens, 10);
    assert.equal(body.usage.output_tokens, 3);
    assert.equal(body.usage.total_tokens, 13);
});

test('a chat TOOL CALL becomes a Responses function_call', () => {
    // R2 - this is the whole point: a code-model client that cannot see
    // its tool calls is just a chat client.
    const body = adapter.toResponseBody({
        id: 'chatcmpl-2',
        choices: [{ message: { role: 'assistant', content: '',
            tool_calls: [{ id: 'call_abc', type: 'function',
                function: { name: 'exec_command', arguments: '{"cmd":"echo hi"}' } }] } }],
    }, 'auto');
    const fc = body.output[0];
    assert.equal(fc.type, 'function_call');
    assert.equal(fc.call_id, 'call_abc');
    assert.equal(fc.name, 'exec_command');
    assert.equal(fc.arguments, '{"cmd":"echo hi"}');
});

// ── R3 · the SSE sequence is a contract ────────────────────────────────────
test('the data type EQUALS the event name', () => {
    // A client that dispatches on data.type (Codex does) never matches a
    // frame whose type says just "response" - and a frame it cannot match
    // is a frame it drops.
    const chat = {
        id: 'chatcmpl-1', model: 'auto',
        choices: [{ message: { role: 'assistant', content: 'ok' } }],
    };
    for (const f of frames(adapter.toResponseEvents(chat, 'auto'))) {
        assert.equal(f.data.type, f.event, 'the type must equal the event name');
    }
});

test('the event sequence is the one Codex reads', () => {
    const chat = {
        id: 'chatcmpl-1', model: 'auto',
        choices: [{ message: { role: 'assistant', content: 'ok' } }],
    };
    const names = frames(adapter.toResponseEvents(chat, 'auto')).map(f => f.event);
    assert.deepStrictEqual(names, [
        'response.created',
        'response.in_progress',
        'response.output_item.added',
        'response.content_part.added',
        'response.output_text.delta',
        'response.output_text.done',
        'response.content_part.done',
        'response.output_item.done',
        'response.completed',
    ]);
});

test('a streamed tool call crosses as a function_call', () => {
    const state = { seq: 0, text: '', started: false, closed: false, model: 'auto' };
    const frame = JSON.stringify({
        id: 'c1', model: 'auto',
        choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_abc', type: 'function',
            function: { name: 'exec_command', arguments: '{"cmd":"echo hi"}' } }] } }],
    });
    const got = frames(adapter.chatFrameToResponses('data: ' + frame, state));
    const added = got.find(f => f.event === 'response.output_item.added');
    assert.ok(added, 'the tool call must be announced');
    assert.equal(added.data.item.type, 'function_call');
    assert.equal(added.data.item.call_id, 'call_abc');
    assert.equal(added.data.item.name, 'exec_command');
});

test('the arguments arrive in PIECES and are accumulated', () => {
    // The chat stream sends the arguments a few characters at a time; a
    // client that gets half a command cannot run it.
    const state = { seq: 0, text: '', started: false, closed: false, model: 'auto' };
    adapter.chatFrameToResponses('data: ' + JSON.stringify({
        choices: [{ delta: { tool_calls: [{ index: 0, id: 'c1', type: 'function',
            function: { name: 'exec', arguments: '{"cmd":' } }] } }],
    }), state);
    adapter.chatFrameToResponses('data: ' + JSON.stringify({
        choices: [{ delta: { tool_calls: [{ index: 0,
            function: { arguments: '"ls"}' } }] } }],
    }), state);
    assert.equal(state.toolCalls[0].args, '{"cmd":"ls"}');
});

test('a refusal crosses as a refusal', () => {
    // R4 - the door must not turn a 403 into a 200 with an apology.
    assert.ok(door.includes("payload && payload.error"),
        'a refusal must be recognised as a refusal');
    assert.ok(door.includes("return realJson(payload)"),
        'a refusal must cross unchanged');
});

test('the door does not eat the JSON body of a non-stream answer', () => {
    // EXPRESS 5 routes res.json through res.send -> res.write, so a naive
    // interceptor eats the answer and the client gets an EMPTY one.
    assert.ok(door.includes("if (!/^data:/.test(text.trimStart())) {"),
        'the write interceptor must only claim real stream frames');
});
