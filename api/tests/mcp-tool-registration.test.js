// api/tests/mcp-tool-registration.test.js — ONE name, ONE seat.
//
// The bug: `_registerTools` walked TWO catalogs that both contained
// `feedback` — the MCP-native door (TOOL_DEFS, a33243f) and the toolkit's
// chat-path twin (advertisedTools(), 89bf466). The MCP SDK throws
// `Tool feedback is already registered` on the second registration, and that
// throw happened OUTSIDE the try in _handlePost, so Express answered 500 to
// EVERY POST /mcp — including `initialize`. OpenCode never negotiated and
// reported the server as failed.
//
// The laws, pinned here:
//
//   1. registration NEVER throws — a duplicate costs one skipped tool
//   2. TOOL_DEFS keeps the seat for a shared name (its `feedback` door is
//      what tests/test_submission.py pins, and MCP's ctx has no keyScopes,
//      so the toolkit's identity recovery would file anonymously)
//   3. fail-soft — a registration that throws for ANY reason costs that one
//      tool, not the other 21
//   4. the SDK still enforces duplicates — so this test can go red
//
// Fully offline: no gateway, no database, no network.
//
// Run with:  cd api && node --test tests/mcp-tool-registration.test.js

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { McpServer } = require('@modelcontextprotocol/sdk/server/mcp.js');

const router = require('../routes/mcp-routes');
const toolkit = require('../lib/toolkit');

const register = router._registerTools;

function freshServer() {
  return new McpServer({ name: 'hivv-test', version: '0.0.0' });
}

test('the route exports the registration seam', () => {
  assert.equal(typeof register, 'function', 'router._registerTools is missing — the canary cannot run');
});

test('registration does NOT throw — the bug that 500’d every POST /mcp', () => {
  const server = freshServer();
  assert.doesNotThrow(
    () => register(server, { principal: 'test' }),
    'Tool feedback is already registered — a duplicate name took the whole endpoint down again'
  );
});

test('every tool lands, and no name is registered twice', () => {
  const server = freshServer();
  register(server, { principal: 'test' });

  const names = Object.keys(server._registeredTools);
  assert.equal(new Set(names).size, names.length, 'a name was registered twice: ' + names.join(', '));

  // 8 MCP-native doors + the toolkit's advertised catalog, minus the one
  // shared name (feedback) — which must still appear exactly once.
  const native = ['chat', 'route', 'nodes', 'search', 'news', 'honey', 'proposals', 'feedback'];
  const toolkitNames = toolkit.advertisedTools().map((t) => t.name);
  const expected = new Set([...native, ...toolkitNames]);

  for (const n of expected) {
    assert.ok(names.includes(n), `tool '${n}' never registered`);
  }
  assert.equal(names.length, expected.size,
    'registered count drifted from the expected union: ' + names.join(', '));
});

test('TOOL_DEFS keeps the seat when both catalogs carry the name', () => {
  const server = freshServer();
  register(server, { principal: 'test' });

  const fb = server._registeredTools.feedback;
  assert.ok(fb, 'feedback is not registered at all');
  // The MCP-native door's title; the toolkit twin's would be plain 'feedback'.
  assert.equal(fb.title, 'Send feedback or report a bug',
    'the toolkit twin took the seat — MCP needs the door with action/list + DB enum parity');
});

test('the toolkit copy still reaches the chat path', () => {
  // Skipping it over MCP must NOT remove it from advertisedTools() — that is
  // the catalog the chat tool loop and the briefing read.
  const names = toolkit.advertisedTools().map((t) => t.name);
  assert.ok(names.includes('feedback'), 'the chat path lost its feedback tool');
  assert.equal(toolkit.resolveTool('feedback').capability, 'feedback.report');
});

test('fail-soft: one registration that throws costs that tool, not the endpoint', () => {
  const real = freshServer();
  const attempted = [];
  const broken = 'calculator';
  const server = {
    registerTool(name, config, cb) {
      attempted.push(name);
      if (name === broken) throw new Error('synthetic: schema rejected');
      return real.registerTool(name, config, cb);
    },
  };

  assert.doesNotThrow(() => register(server, { principal: 'test' }),
    'a single bad tool took the whole registration down');

  const registered = Object.keys(real._registeredTools);
  assert.ok(!registered.includes(broken), 'the broken tool should be absent');
  assert.equal(attempted.length - 1, registered.length,
    'every other tool must still register after one failure');
  assert.ok(registered.includes('feedback') && registered.includes('chat'),
    'the endpoint lost more than the one broken tool');
});

test('the SDK still refuses a duplicate — so this canary can go red', () => {
  // Proves the guard is load-bearing: without dedupe, the SDK really does
  // throw on the second registration of the same name.
  const server = freshServer();
  server.registerTool('feedback', { title: 'a', description: 'a', inputSchema: {} }, async () => ({ content: [] }));
  assert.throws(
    () => server.registerTool('feedback', { title: 'b', description: 'b', inputSchema: {} }, async () => ({ content: [] })),
    /Tool feedback is already registered/
  );
});
