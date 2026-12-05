// api/tests/feedback-ledger.test.js — pins THE LEDGER and the chat door.
//
// The ledger is the ONE write path for every report: the CLI, the MCP tool,
// the chat toolkit and the browser form. The laws:
//
//   · ONE queue — one table, one set of rules
//   · BOUNDED — the subject, the message and the evidence are capped
//   · RATE LIMITED per principal, not per IP (a flooder rotates an IP; the
//     visitor id is the identity the reply comes back to)
//   · AUDITED — every filing lands in hivv_feedback_events
//   · the chat door: a model on hivv.org can FILE, and it can read back
//     whether anyone answered
//
// Fully offline: no gateway, no database, no network.
//
// Run with:  cd api && node --test tests/feedback-ledger.test.js

const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');

const ledger = require('../lib/feedback');
const toolkit = require('../lib/toolkit');
const caps = require('../lib/capabilities');

function fakePool(opts = {}) {
    const calls = [];
    return {
        calls,
        async query(sql, params) {
            const s = String(sql);
            calls.push({ sql: s, params });
            if (s.includes('INSERT INTO hivv_feedback')) {
                return { rows: [{ id: 42, type: params[3], subject: params[4],
                                  message: params[5], status: 'open',
                                  created_at: '2026-12-03T00:00:00.000Z' }] };
            }
            if (s.includes('count(*)::int AS n FROM hivv_feedback')) {
                return { rows: [{ n: opts.usedInHour || 0 }] };
            }
            if (s.includes('INSERT INTO hivv_feedback_events')) return { rows: [] };
            if (s.includes('FROM hivv_feedback')) return { rows: opts.own || [] };
            return { rows: [] };
        },
    };
}

beforeEach(() => { ledger.inject({ pool: null }); });

// ── the ledger ──────────────────────────────────────────────────────────────

test('a report needs a message', async () => {
    ledger.inject({ pool: fakePool() });
    const out = await ledger.submit({ visitor_id: 'v1', message: '   ' });
    assert.equal(out.ok, false);
    assert.match(out.error, /message is required/);
});

test('the ledger refuses without a database instead of pretending', async () => {
    const out = await ledger.submit({ visitor_id: 'v1', message: 'x' });
    assert.equal(out.ok, false);
    assert.match(out.error, /database unavailable/);
});

test('a filed report comes back with an id and a status', async () => {
    ledger.inject({ pool: fakePool() });
    const out = await ledger.submit({
        visitor_id: 'v1', type: 'bug', subject: 'chat hangs', message: 'posting an empty message hangs',
    });
    assert.equal(out.ok, true);
    assert.equal(out.id, 42);
    assert.equal(out.status, 'open');
    assert.equal(out.type, 'bug');
});

test('an unknown type becomes other — never a type the table rejects', async () => {
    const pool = fakePool();
    ledger.inject({ pool });
    const out = await ledger.submit({ visitor_id: 'v1', type: 'banana', message: 'x' });
    assert.equal(out.ok, true);
    const insert = pool.calls.find(c => c.sql.includes('INSERT INTO hivv_feedback'));
    assert.equal(insert.params[3], 'other');
});

test('the message, the subject and the evidence are capped', async () => {
    const pool = fakePool();
    ledger.inject({ pool });
    await ledger.submit({
        visitor_id: 'v1',
        subject: 'x'.repeat(5000),
        message: 'y'.repeat(50000),
        evidence: 'z'.repeat(9000),
    });
    const insert = pool.calls.find(c => c.sql.includes('INSERT INTO hivv_feedback'));
    assert.ok(insert.params[4].length <= 300, 'the subject is not capped');
    assert.ok(insert.params[5].length <= 20000, 'the message is not capped');
    const meta = JSON.parse(insert.params[6]);
    assert.ok(meta.evidence.length <= 4000, 'the evidence is not capped');
});

test('the rate limit is per principal, per hour', async () => {
    ledger.inject({ pool: fakePool({ usedInHour: ledger.CFG.ratePerHour }) });
    const out = await ledger.submit({ visitor_id: 'v1', message: 'x' });
    assert.equal(out.ok, false);
    assert.equal(out.rate_limited, true);
    assert.match(out.error, /too many reports/);
});

test('every filing is audited', async () => {
    const pool = fakePool();
    ledger.inject({ pool });
    await ledger.submit({ visitor_id: 'v1', message: 'x' });
    const event = pool.calls.find(c => c.sql.includes('INSERT INTO hivv_feedback_events'));
    assert.ok(event, 'a filing left no trace in the ledger trail');
    assert.equal(event.params[1], 'filed');
});

test('the audit trail is best-effort, never a failed filing', async () => {
    const pool = {
        async query(sql) {
            if (String(sql).includes('INSERT INTO hivv_feedback_events')) {
                throw new Error('no events table');
            }
            if (String(sql).includes('INSERT INTO hivv_feedback')) {
                return { rows: [{ id: 7, type: 'bug', subject: 's', status: 'open' }] };
            }
            return { rows: [] };
        },
    };
    ledger.inject({ pool });
    const out = await ledger.submit({ visitor_id: 'v1', message: 'x' });
    assert.equal(out.ok, true, 'a missing audit table must not fail a filing');
});

test('the read half returns only the caller own reports', async () => {
    const pool = fakePool({ own: [{ id: 1, status: 'reviewed', review_notes: 'the reply' }] });
    ledger.inject({ pool });
    const out = await ledger.listFor({ visitor_id: 'v1' });
    assert.equal(out.ok, true);
    assert.equal(out.items.length, 1);
    assert.equal(out.items[0].review_notes, 'the reply');
});

// ── the chat door ───────────────────────────────────────────────────────────

test('the MCP server registers every tool name EXACTLY once', () => {
    // The toolkit grew a `feedback` tool while the MCP already had one.
    // Registering the same name twice makes the MCP SDK THROW while the
    // server is built — and it threw on EVERY /mcp request ("Tool feedback
    // is already registered"), so the AI door was dead until this was
    // caught. The fake server throws exactly like the SDK does.
    const routes = require('../routes/mcp-routes');
    assert.equal(typeof routes._registerTools, 'function',
        'the MCP route does not expose its registration for testing');
    const registered = new Set();
    const server = {
        registerTool(name) {
            if (registered.has(name)) throw new Error(`Tool ${name} is already registered`);
            registered.add(name);
        },
    };
    routes._registerTools(server, { principal: 'test', ip: '127.0.0.1' });
    assert.ok(registered.has('feedback'), 'the MCP does not advertise the feedback tool');
});

test('ONE bad tool name cannot take the whole MCP door down', () => {
    // The SDK throws on a duplicate name, and it throws while the server is
    // BUILT — so one collision answered every /mcp request with a 500. The
    // registration is now guarded: a tool that cannot be registered is
    // SKIPPED, and the rest of the door still opens.
    const routes = require('../routes/mcp-routes');
    const registered = [];
    const server = {
        registerTool(name) {
            if (name === 'feedback') throw new Error('Tool feedback is already registered');
            registered.push(name);
        },
    };
    assert.doesNotThrow(() => routes._registerTools(server, { principal: 'test' }),
        'one colliding tool name killed the whole MCP door');
    assert.ok(registered.length > 3, 'the door registered nothing at all');
    assert.ok(!registered.includes('feedback'), 'the colliding tool was registered anyway');
});

test('the toolkit has a feedback tool, gated on the reporting capability', () => {
    const tool = toolkit.resolveTool('feedback');
    assert.ok(tool, 'the toolkit has no feedback tool — a chat model cannot file');
    assert.equal(tool.capability, 'feedback.report');
    assert.equal(caps.toolToCap('feedback'), 'feedback.report');
    assert.equal(caps.toolToCap('feedback'), tool.capability);
});

test('the feedback tool is advertised to models on the chat path', () => {
    const names = toolkit.advertisedTools().map(t => t.name);
    assert.ok(names.includes('feedback'), 'the chat never learns it can file');
});

test('the tool can both file and read back', () => {
    const tool = toolkit.resolveTool('feedback');
    const props = tool.parameters.properties;
    assert.deepEqual(props.action.enum, ['submit', 'list']);
    assert.ok(props.message, 'the tool takes no message');
    assert.ok(props.type, 'the tool takes no type');
});

test('the identity is recovered from the verified scopes', async () => {
    const pool = fakePool();
    ledger.inject({ pool });
    const tool = toolkit.resolveTool('feedback');
    // The chat path hands over SCOPES, not the raw visitor id.
    const out = await tool.handler({ message: 'x' }, {
        keyScopes: ['visitor:abc123'], principal: 'visitor:abc123',
    });
    assert.equal(out.ok, true);
    const insert = pool.calls.find(c => c.sql.includes('INSERT INTO hivv_feedback'));
    assert.equal(insert.params[0], 'abc123', 'the reply would go to the wrong visitor');
});

test('a signed-in member is filed under their user id', async () => {
    const pool = fakePool();
    ledger.inject({ pool });
    const tool = toolkit.resolveTool('feedback');
    const out = await tool.handler({ message: 'x' }, { keyScopes: ['user:77'] });
    assert.equal(out.ok, true);
    const insert = pool.calls.find(c => c.sql.includes('INSERT INTO hivv_feedback'));
    assert.equal(insert.params[1], 77);
});

test('the tool refuses an empty report', async () => {
    ledger.inject({ pool: fakePool() });
    const tool = toolkit.resolveTool('feedback');
    const out = await tool.handler({ message: '  ' }, { keyScopes: ['visitor:abc'] });
    assert.equal(out.ok, false);
    assert.match(out.error, /message is required/);
});

test('the tool can read back the caller own reports', async () => {
    ledger.inject({ pool: fakePool({ own: [{ id: 9, status: 'reviewed', review_notes: 'fixed' }] }) });
    const tool = toolkit.resolveTool('feedback');
    const out = await tool.handler({ action: 'list' }, { keyScopes: ['visitor:abc'] });
    assert.equal(out.ok, true);
    assert.equal(out.data.items[0].reply, 'fixed');
});
