// api/tests/control-metrics.test.js — pins the Command Center's numbers.
//
// THE FAILURE THIS GUARDS AGAINST
// ────────────────────────────────
// 2026-12-01: hivv.org/control.html showed
//
//     Metric | Value
//     total tokens all time .... 0
//     avg tokens per second .... 0.0
//
// while the panel beside it — /api/control/metrics/global — published
// total_all_time_tokens: 22663 for the SAME hive. The nodes table read
// "Tasks Done 0" for every bee, Request Logs was empty although the ledger
// held 6236 rows, and the System tab's three cards were blank.
//
// ROOT CAUSE — three generations of counter live on a node, oldest first:
//
//   1. node.tasks_completed / node.total_tokens_processed (top-level)
//      written ONLY by handleTaskSuccess(), the orchestrator's internal
//      job-dispatch path. Ordinary chat never goes near it, so on a gateway
//      that serves LLM traffic these are STRUCTURAL ZEROS.
//   2. node.stats.* from the bee's heartbeat delta — only ever saw RELAY.
//   3. node.stats.routed_* — what THIS hub handed to the bee, both transports.
//      The truth.
//
// control.html read (1). These tests pin that every surface reads ONE chain,
// so the two endpoints on one page can never publish different numbers again.
//
// Run with:  cd api && node --test tests/control-metrics.test.js

const { test, describe, before } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const REPO = path.resolve(__dirname, '..', '..');
const ROUTES = fs.readFileSync(path.join(REPO, 'api', 'routes', 'control-routes.js'), 'utf8');
const PAGE = fs.readFileSync(path.join(REPO, 'public_html', 'control.html'), 'utf8');

// Pull one GET route's source out of the file (up to its own closing "});").
function routeSrc(name) {
  const m = ROUTES.match(new RegExp("router\\.get\\('" + name + "'[\\s\\S]*?\\n\\}\\);"));
  assert.ok(m, 'route ' + name + ' must exist');
  return m[0];
}

describe('servedCounters — ONE chain for a bee\'s traffic', () => {
  // Load the orchestrator the isolated way traffic-count.test.js does, so a
  // test never reads or writes the PRODUCTION roster.
  let Orchestrator;
  before(() => {
    process.env.HIVV_NODES_FILE = path.join(
      require('node:os').tmpdir(), 'hivv-control-metrics-nodes-' + process.pid + '.json');
    Orchestrator = require('../lib/orchestrator');
  });

  const makeOrch = () => { const o = new Orchestrator(); o.nodes.clear(); return o; };

  test('prefers routed_*, then bee-reported, then the legacy top-level', () => {
    const orch = makeOrch();
    // Generation 3 only — what a hub that has served traffic looks like.
    assert.deepEqual(
      orch.servedCounters({ stats: { routed_requests: 7, routed_tokens: 700 } }),
      { requests: 7, failed: 0, tokens: 700, cost: 0 });
    // Generation 2 only — a bee that has reported but never been routed to.
    assert.equal(
      orch.servedCounters({ stats: { tasks_completed: 3, total_tokens_processed: 30 } }).requests, 3);
    // Generation 1 only — the legacy counter, still honoured as a last resort.
    assert.equal(orch.servedCounters({ tasks_completed: 5 }).requests, 5);
    // Nothing at all is 0, never undefined and never NaN.
    assert.deepEqual(orch.servedCounters({}), { requests: 0, failed: 0, tokens: 0, cost: 0 });
    assert.deepEqual(orch.servedCounters(null), { requests: 0, failed: 0, tokens: 0, cost: 0 });
  });

  // A registered, freshly-heartbeated bee — getGlobalStats scopes its
  // aggregates to LIVE bees, which is correct: a dead bee contributes no
  // capacity. (The all-time figure is a separate door; see /metrics/throughput.)
  const bee = (orch, id) => {
    orch.nodes.set(id, {
      node_id: id, name: id, stats: {}, capabilities: [], local_models: [],
      last_heartbeat: Date.now(), status: 'online',
    });
    return orch.nodes.get(id);
  };

  test('a bee the hub has served is never a structural zero', () => {
    const orch = makeOrch();
    const node = bee(orch, 'bee1');
    orch.creditNodeAnswer('bee1', { tokens: 100, transport: 'direct' });
    // The OLD read (top-level total_tokens_processed) is 0 here — that is the
    // whole bug. The chain must not be.
    assert.equal(node.total_tokens_processed || 0, 0, 'the dead counter really is 0');
    assert.equal(orch.servedCounters(node).tokens, 100);
    assert.equal(orch.servedCounters(node).requests, 1);
  });

  test('getGlobalStats aggregates through the same chain', () => {
    const orch = makeOrch();
    bee(orch, 'bee1');
    bee(orch, 'bee2');
    orch.creditNodeAnswer('bee1', { tokens: 100, transport: 'direct' });
    orch.creditNodeAnswer('bee2', { tokens: 50, transport: 'relay' });
    const g = orch.getGlobalStats();
    assert.equal(g.performance.total_all_time_tokens, 150);
    assert.equal(g.performance.total_all_time_completions, 2);
    // A live bee that has served NOTHING contributes 0 — the presence of a
    // registered bee must never manufacture a number.
    bee(orch, 'bee3');
    assert.equal(orch.getGlobalStats().performance.total_all_time_completions, 2);
    assert.equal(orch.getGlobalStats().performance.total_all_time_tokens, 150);
  });
});

describe('the doors read the chain, never the dead counter', () => {
  test('/metrics/throughput sums servedCounters, not bare total_tokens_processed', () => {
    const src = routeSrc('/metrics/throughput');
    assert.ok(/orchestrator\.servedCounters\(n\)\.tokens/.test(src),
      'throughput must read the shared chain so it cannot disagree with /metrics/global');
    assert.ok(!/reduce\(\(s, n\) => s \+ \(n\.total_tokens_processed/.test(src),
      'the bare top-level counter is the structural zero that produced the bug');
    // Guard the exact symptom the user reported.
    assert.ok(/total_tokens_all_time/.test(src));
    assert.ok(/avg_tokens_per_second/.test(src));
  });

  test('/metrics/throughput MEASURES tokens/sec instead of dividing by uptime', () => {
    const src = routeSrc('/metrics/throughput');
    assert.ok(/perf\.snapshot/.test(src),
      'avg tokens/sec must come from the perf EWMA — the only REAL speed number here');
    assert.ok(!/totalTokens\s*\/\s*totalUptime/.test(src),
      'all-time tokens / summed bee lifetime uptime is utilisation, not speed — it reads 0.0');
    assert.ok(/avg_tokens_per_second: avgTps/.test(src));
    assert.ok(/avgTps = null/.test(src),
      'no measurement means null — no data, never a fabricated 0');
  });

  test('/control/nodes "Tasks Done" reads the chain', () => {
    const block = ROUTES.match(/stats:\s*\{[\s\S]*?tokens_per_sec/);
    assert.ok(block, 'the nodes stats block must exist');
    assert.ok(/tasks_completed:\s*c\.requests/.test(block[0]),
      'Tasks Done must come from servedCounters — n.tasks_completed is the dead counter');
    assert.ok(!/tasks_completed:\s*n\.tasks_completed/.test(block[0]),
      'the bare n.tasks_completed reads 0 for every bee');
  });
});

describe('Request Logs — the durable ledger, not the dead ring buffer', () => {
  test('/logs reads provenance and never the orchestrator ring', () => {
    const src = routeSrc('/logs');
    assert.ok(/request-provenance/.test(src), 'the door must source hivv_request_provenance');
    assert.ok(/listRequests/.test(src));
    assert.ok(!/orchestrator\.getRequestLogs/.test(src),
      'orchestrator.requestLog is written only by handleTaskSuccess — always empty');
    assert.ok(!/orchestrator\.getTotalRequestCount/.test(src));
  });

  test('/logs still forwards ?node= — /track/ filters by bee', () => {
    // track.test.js pins this too; kept here because the rewrite is where it
    // would most easily be lost.
    assert.ok(/req\.query\.node/.test(routeSrc('/logs')));
  });

  test('/logs is anonymous-safe: it asks for the public projection', () => {
    const src = routeSrc('/logs');
    assert.ok(/'public'/.test(src),
      'GETs on this router are public — a principal or IP must never ride this door');
    assert.ok(!/'operator'/.test(src), 'the operator projection is never the default here');
  });

  test('/logs degrades to an empty ledger instead of a 500', () => {
    // local-first: no database is a VALID configuration, and a log panel that
    // throws takes the whole tab with it.
    const src = routeSrc('/logs');
    assert.ok(!/res\.status\(500\)/.test(src));
    assert.ok(/logs:\s*\[\],\s*total:\s*0/.test(src));
  });

  test('a ledger row maps onto the exact legacy shape', () => {
    const control = require('../routes/control-routes');
    const log = control.provRowToLog({
      request_id: 'req_abc123',
      created_at: new Date('2026-12-01T12:00:00Z'),
      endpoint: '/api/chat',
      feature: 'chat',
      model: 'gemma-4',
      answered_by_node: 'yalla',
      status: 'success',
      success: true,
      duration_ms: 900,
      input_tokens: 10,
      output_tokens: 20,
      error_message: 'internal: https://10.0.0.1/secret',
      error_code: 'upstream_5xx',
    });
    // The shape is a CONTRACT: control.html AND /track/ render these keys.
    assert.deepEqual(Object.keys(log).sort(), [
      'assigned_node', 'error', 'id', 'latency_ms', 'model', 'status',
      'timestamp', 'tokens_in', 'tokens_out', 'type',
    ]);
    assert.equal(log.id, 'req_abc123');
    assert.equal(log.timestamp, Date.parse('2026-12-01T12:00:00Z'),
      'epoch ms — new Date(log.timestamp) in the page');
    assert.equal(log.type, '/api/chat');
    assert.equal(log.assigned_node, 'yalla');
    assert.equal(log.status, 'completed');
    assert.equal(log.latency_ms, 900);
    assert.equal(log.tokens_in, 10);
    assert.equal(log.tokens_out, 20);
    assert.equal(log.error, null, 'a success carries no error');
  });

  test('the Error column never carries an error MESSAGE', () => {
    const control = require('../routes/control-routes');
    const failed = control.provRowToLog({
      request_id: 'r', endpoint: '/api/chat', status: 'error', success: false,
      error_message: 'connect ECONNREFUSED 10.0.0.1:8080',
      error_code: 'upstream_5xx',
      created_at: new Date(),
    });
    assert.equal(failed.status, 'failed');
    assert.ok(failed.error, 'a failure must show a warning');
    assert.ok(!String(failed.error).includes('ECONNREFUSED'),
      'error_message can quote upstream URLs and internals — it is operator-only');
    assert.ok(!String(failed.error).includes('10.0.0.1'));
  });
});

describe('the System tab', () => {
  test('all three cards have a JS writer (they were markup with none)', () => {
    // The original bug: sys-gateway / sys-memory / sys-db appeared ONLY in
    // the HTML and were written by no script anywhere in public_html.
    for (const id of ['sys-gateway', 'sys-memory', 'sys-db']) {
      const writers = PAGE.split("getElementById('" + id + "')").length - 1;
      assert.ok(writers >= 1, id + ' must be written by the page script');
    }
    assert.ok(/function renderSystem\(/.test(PAGE), 'renderSystem must exist');
    assert.ok(/renderSystem\(system\)/.test(PAGE), 'renderSystem must be called from refreshAll');
    assert.ok(/apiGet\('\/control\/system'\)/.test(PAGE), 'the tab must fetch its own door');
  });

  test('/control/system probes the database instead of claiming it is up', () => {
    const src = routeSrc('/system');
    assert.ok(/SELECT 1/.test(src), 'db status must be measured');
    assert.ok(!/db_connected:\s*true/.test(src),
      'the old hardcoded "placeholder — check actual DB status" is a green light that checks nothing');
    assert.ok(/status: 'disabled'/.test(src),
      'local-first: no pool is a VALID answer, not an error');
  });
});

// ── the last two doors that still read the dead ring buffer ────────────────

describe('model-performance and errors read the ledger', () => {
  const LIB = fs.readFileSync(path.join(REPO, 'api', 'lib', 'request-provenance.js'), 'utf8');

  test('/metrics/model-performance reads provenance, not orchestrator.requestLog', () => {
    const src = routeSrc('/metrics/model-performance');
    assert.ok(/byModel/.test(src), 'must aggregate from hivv_request_provenance');
    assert.ok(!/orchestrator\.requestLog/.test(src),
      'requestLog is written only by handleTaskSuccess — always empty');
    assert.ok(!/for \(const entry of/.test(src),
      'the page table rendered "No performance data" forever while the ledger had rows');
    assert.ok(/latency_p50/.test(src) && /latency_p95/.test(src) && /latency_p99/.test(src));
  });

  test('/metrics/errors reads provenance, not the dead top-level counters', () => {
    const src = routeSrc('/metrics/errors');
    assert.ok(/byModel/.test(src));
    assert.ok(!/n\.tasks_failed/.test(src) && !/n\.tasks_completed/.test(src),
      'the top-level task counters are the structural zero this whole branch is about');
    assert.ok(/window_days/.test(src), 'a windowed number must name its window');
  });

  test('no measurement is null — never a fabricated 0', () => {
    const src = routeSrc('/metrics/errors');
    assert.ok(/total: null/.test(src) && /error_rate: null/.test(src),
      'local-first: no database means no data, not zero errors observed');
    assert.ok(/total > 0 \?/.test(src), 'a measured zero needs requests to have happened');
  });

  test('null percentiles stay null instead of becoming 0 ms', () => {
    const src = routeSrc('/metrics/model-performance');
    assert.ok(/== null \? null : Number\(/.test(src),
      'Number(null) is 0 — a fabricated 0 ms is exactly the lie this door told');
  });

  test('byModel carries the p50/p95/p99 distribution', () => {
    for (const p of ['0.5', '0.95', '0.99']) {
      const needle = 'percentile_cont(' + p + ') WITHIN GROUP (ORDER BY duration_ms)';
      assert.ok(LIB.includes(needle), 'byModel must compute ' + needle);
    }
    assert.ok(LIB.includes('AS p50_duration_ms'), 'named for the door that reads it');
    assert.ok(/GROUP BY model/.test(LIB), 'still an aggregate');
  });
});
