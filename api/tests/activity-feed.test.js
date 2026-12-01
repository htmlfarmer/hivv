// api/tests/activity-feed.test.js — the /api/activity/recent assembly.
//
// The endpoint used to SELECT from `activity_log`, a table that has never
// existed, and swallow the error into `{events:[]}` — a 200 that read as
// "quiet day" instead of "wrong table". These tests pin the replacement:
//
//   1. FOUR SOURCES, ONE SHAPE   — a consumer never learns which table it came from
//   2. PER-SOURCE DEGRADATION    — one dead source costs one voice, not the page
//   3. NO SOURCE OWNS THE FEED  — a burst cannot bury the other three
//   4. PUBLIC-SAFE BY CONSTRUCTION — no SELECT *, actors shortened, hostile
//                                    rows and the online-minute flood excluded
//   5. LOCAL-FIRST               — a null pool is an empty feed, not a throw
//
// Run: node --test api/tests/activity-feed.test.js
const test = require('node:test');
const assert = require('node:assert');

const feed = require('../lib/activity-feed');

// The envelope BOTH consumers depend on: system.html reads
// event_type/who/what/detail/created_at, hivv-page.html reads
// who/what/gate/time/detail. Drop one and a page renders an empty cell.
const ENVELOPE = ['id', 'source', 'event_type', 'who', 'what', 'detail',
                  'gate', 'severity', 'time', 'created_at', 'ref'].sort();

/** A pool whose handler is chosen by which table the SQL names. */
function fakePool(byTable) {
  return {
    async query(sql, params) {
      for (const key of Object.keys(byTable)) {
        if (sql.includes(key)) {
          const v = byTable[key];
          if (v instanceof Error) throw v;
          if (typeof v === 'function') return { rows: v(params) };
          return { rows: v };
        }
      }
      throw new Error('unexpected query: ' + sql.replace(/\s+/g, ' ').slice(0, 80));
    },
  };
}

// Keyed by the table each query names — the fake pool picks its answer by
// substring match, so a short key like 'policy' would never match
// 'FROM hivv_audit'.
const ROWS = {
  'FROM hivv_audit': [{
    id: 7563,
    ts: new Date('2026-11-30T22:12:01.767Z'),
    actor: 'hivv_' + 'a'.repeat(40),
    action: { capability: 'github.write', kind: 'ask' },
    verdict: 'ask',
    rule: 'default:side-effect',
    risk: 3,
  }],
  'FROM hivv_incidents': [{
    id: 'b1e2-incident',
    incident_type: 'node_stale',
    severity: 'critical',
    state: 'active',
    node_id: 'Akadefus-MacBook-Air',
    title: 'Node Akadefus-MacBook-Air heartbeat stale (4m)',
    detected_at: new Date('2026-11-30T22:18:08.686Z'),
  }],
  'FROM hivv_proposals': [{
    id: 'prop_1',
    title: 'a busy server is not a dead server',
    type: 'suggestion',
    state: 'studied',
    node_id: 'yalla',
    principal: 'visitor:' + 'f'.repeat(40),
    created_at: 1796070000000,     // bigint epoch, exactly as pg hands it back
    merged_at: null,
  }],
  'FROM hivv_honey_events': [{
    id: 257225,
    node_id: 'wahi',
    kind: 'job',
    amount: 10,
    created_at: new Date('2026-11-25T11:02:07.129Z'),
  }],
};

function fullPool(overrides = {}) {
  return fakePool(Object.assign({}, ROWS, overrides));
}

// ═══════════════════════════════════════════════════════════════════════════
// 1 · FOUR SOURCES, ONE SHAPE
// ═══════════════════════════════════════════════════════════════════════════

test('every source maps onto the identical envelope', async () => {
  const out = await feed.recent(fullPool(), 15);
  assert.strictEqual(out.events.length, 4, 'one event from each source');
  for (const ev of out.events) {
    assert.deepStrictEqual(Object.keys(ev).sort(), ENVELOPE,
      `${ev.source} does not carry the shared envelope`);
    assert.strictEqual(typeof ev.time, 'number', `${ev.source}.time must be epoch ms`);
    assert.ok(Number.isFinite(ev.time), `${ev.source}.time must be finite`);
    assert.strictEqual(new Date(ev.time).toISOString(), ev.created_at,
      `${ev.source}: created_at must be the ISO form of time`);
  }
  assert.deepStrictEqual(out.sources, { policy: 1, incident: 1, proposal: 1, honey: 1 });
  assert.strictEqual(out.count, 4);
});

test('the feed is newest-first across sources, not grouped by source', async () => {
  const out = await feed.recent(fullPool(), 15);
  const times = out.events.map(e => e.time);
  const sorted = [...times].sort((a, b) => b - a);
  assert.deepStrictEqual(times, sorted, 'events must be sorted newest first');
  // the newest thing here is the incident (22:18), then policy (22:12)
  assert.strictEqual(out.events[0].source, 'incident');
  assert.strictEqual(out.events[1].source, 'policy');
});

test('gate is YES/NO/MAYBE for every source — a badge cannot be guessed', async () => {
  const out = await feed.recent(fullPool(), 15);
  for (const ev of out.events) {
    assert.ok(['yes', 'no', 'maybe'].includes(ev.gate),
      `${ev.source} produced gate ${JSON.stringify(ev.gate)}`);
  }
  const policy = out.events.find(e => e.source === 'policy');
  assert.strictEqual(policy.gate, 'maybe', 'verdict ask → maybe');
  const honey = out.events.find(e => e.source === 'honey');
  assert.strictEqual(honey.gate, 'yes');
});

test('a proposal contributes filed and merged from its two real timestamps', async () => {
  const out = await feed.recent(fullPool({
    'FROM hivv_proposals': [{ ...ROWS['FROM hivv_proposals'][0], merged_at: 1796075000000 }],
  }), 15);
  const kinds = out.events.filter(e => e.source === 'proposal').map(e => e.event_type);
  assert.deepStrictEqual(kinds.sort(), ['proposal_filed', 'proposal_merged']);
  assert.strictEqual(out.sources.proposal, 2, 'both rows are counted');
});

// ═══════════════════════════════════════════════════════════════════════════
// 2 · PER-SOURCE DEGRADATION
// ═══════════════════════════════════════════════════════════════════════════

test('a missing table drops that source and never the others', async () => {
  const out = await feed.recent(fakePool({
    'FROM hivv_audit': new Error('relation "hivv_audit" does not exist'),
    'FROM hivv_incidents': ROWS['FROM hivv_incidents'],
    'FROM hivv_proposals': ROWS['FROM hivv_proposals'],
    'FROM hivv_honey_events': ROWS['FROM hivv_honey_events'],
  }), 15);
  assert.strictEqual(out.sources.policy, 0, 'the dead source reports zero');
  assert.strictEqual(out.count, 3, 'the other three still answer');
  assert.ok(!out.events.some(e => e.source === 'policy'));
});

test('every source down still answers 200 with an empty feed, not a throw', async () => {
  const dead = () => new Error('relation does not exist');
  const out = await feed.recent(fakePool({
    'FROM hivv_audit': dead(),
    'FROM hivv_incidents': dead(),
    'FROM hivv_proposals': dead(),
    'FROM hivv_honey_events': dead(),
  }), 15);
  assert.deepStrictEqual(out, {
    count: 0, events: [],
    sources: { policy: 0, incident: 0, proposal: 0, honey: 0 },
  });
});

test('a source returning a non-array still contributes nothing', async () => {
  const out = await feed.recent(fakePool({
    'FROM hivv_audit': {},
    'FROM hivv_incidents': ROWS['FROM hivv_incidents'],
    'FROM hivv_proposals': ROWS['FROM hivv_proposals'],
    'FROM hivv_honey_events': ROWS['FROM hivv_honey_events'],
  }), 15);
  assert.strictEqual(out.sources.policy, 0);
  assert.strictEqual(out.count, 3);
});

// ═══════════════════════════════════════════════════════════════════════════
// 3 · NO SOURCE OWNS THE FEED
// ═══════════════════════════════════════════════════════════════════════════

test('each source is asked for at most ceil(limit/2) rows', async () => {
  for (const [limit, cap] of [[15, 8], [100, 50], [1, 1], [10, 5], [7, 4]]) {
    const asked = [];
    const pool = fakePool({
      'FROM hivv_audit': (p) => { asked.push(p[0]); return []; },
      'FROM hivv_incidents': (p) => { asked.push(p[0]); return []; },
      'FROM hivv_proposals': (p) => { asked.push(p[0]); return []; },
      'FROM hivv_honey_events': (p) => { asked.push(p[0]); return []; },
    });
    await feed.recent(pool, limit);
    assert.deepStrictEqual(asked, [cap, cap, cap, cap],
      `limit=${limit} must ask every source for ceil(${limit}/2) = ${cap}`);
  }
});

test('a runaway source cannot fill the whole feed', async () => {
  const many = (n, base) => Array.from({ length: n }, (_, i) => ({
    ...ROWS['FROM hivv_honey_events'][0], id: base + i,
    created_at: new Date(Date.parse('2026-11-30T20:00:00Z') + i * 1000),
  }));
  const audit = (n) => Array.from({ length: n }, (_, i) => ({
    ...ROWS['FROM hivv_audit'][0], id: 7000 + i,
    ts: new Date(Date.parse('2026-11-30T21:00:00Z') + i * 1000),
  }));
  const out = await feed.recent(fakePool({
    'FROM hivv_honey_events': many(40, 1000),
    'FROM hivv_audit': audit(20),
    'FROM hivv_incidents': ROWS['FROM hivv_incidents'],
    'FROM hivv_proposals': ROWS['FROM hivv_proposals'],
  }), 15);
  const honeyCount = out.events.filter(e => e.source === 'honey').length;
  assert.ok(honeyCount <= 8, `honey took ${honeyCount} of 15 slots (cap is 8)`);
  assert.ok(out.events.some(e => e.source === 'policy'), 'policy kept a slot');
  assert.ok(out.events.some(e => e.source === 'incident'), 'incident kept a slot');
  assert.strictEqual(out.count, 15);
});

// ═══════════════════════════════════════════════════════════════════════════
// 4 · PUBLIC-SAFE BY CONSTRUCTION
// ═══════════════════════════════════════════════════════════════════════════

test('no source query is a SELECT * — a new column must not leak by default', () => {
  for (const [name, spec] of Object.entries(feed.FETCH)) {
    assert.ok(!/\bSELECT\s+\*/i.test(spec.sql),
      `${name} selects * — add the column you need, on purpose`);
  }
});

test('a policy actor is shortened exactly the way /api/policy/audit shortens it', async () => {
  const out = await feed.recent(fullPool(), 15);
  const policy = out.events.find(e => e.source === 'policy');
  assert.ok(policy.who.length <= 15, `actor was ${policy.who.length} chars`);
  assert.ok(policy.who.endsWith('…'), 'truncated actors end with an ellipsis');
  assert.strictEqual(policy.who.length, 15, '14 chars + …');
});

test('hostile-testing proposals are excluded, as /api/proposals excludes them', () => {
  const sql = feed.FETCH.proposal.sql;
  assert.ok(/NOT\s+COALESCE\(\s*red_team\s*,\s*false\s*\)/i.test(sql),
    'a red_team row would be recorded-but-never-published anywhere else');
});

test('the online-minute flood and the duplicate merge are excluded', () => {
  const sql = feed.FETCH.honey.sql;
  assert.ok(sql.includes("kind <> 'online_minute'"),
    '33,505 rows/week of "this bee was online" would drown every other voice');
  assert.ok(sql.includes("kind <> 'proposal_merged'"),
    'the proposal source already reports that merge');
});

test('no principal, no IP, no payload column is ever selected', () => {
  const forbidden = ['ip_address', 'user_agent', 'principal_hash', 'request_sha256',
                     'payload', 'body', 'prompt', 'email'];
  for (const [name, spec] of Object.entries(feed.FETCH)) {
    for (const f of forbidden) {
      assert.ok(!new RegExp('\\b' + f + '\\b').test(spec.sql),
        `${name} selects ${f}`);
    }
  }
});

test('unparseable time becomes null, never a fabricated epoch', () => {
  assert.strictEqual(feed._ms(null), null);
  assert.strictEqual(feed._ms(''), null);
  assert.strictEqual(feed._ms('not a date'), null);
  assert.strictEqual(feed._ms(new Date('nope')), null);
  assert.strictEqual(feed._ms(1796070000000), 1796070000000);
  assert.strictEqual(feed._ms('1796070000000'), 1796070000000);
  assert.strictEqual(feed._ms(new Date('2026-11-30T22:00:00Z')),
    Date.parse('2026-11-30T22:00:00Z'));
});

// ═══════════════════════════════════════════════════════════════════════════
// 5 · LOCAL-FIRST AND THE LIMIT CONTRACT
// ═══════════════════════════════════════════════════════════════════════════

test('a null pool is an empty feed, not a throw', async () => {
  const out = await feed.recent(null, 15);
  assert.deepStrictEqual(out, {
    count: 0, events: [],
    sources: { policy: 0, incident: 0, proposal: 0, honey: 0 },
  });
});

test('limit is clamped to 1..100 and defaults to 15', () => {
  assert.strictEqual(feed._limit(undefined), 15);
  assert.strictEqual(feed._limit('nonsense'), 15);
  assert.strictEqual(feed._limit(0), 1);
  assert.strictEqual(feed._limit(-5), 1);
  assert.strictEqual(feed._limit(1000), 100);
  assert.strictEqual(feed._limit('25'), 25);
});
