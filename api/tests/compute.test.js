// api/tests/compute.test.js — C4, discovery that cannot leak.
//
// WHY: an endpoint list is ATTACKER-INFLUENCED input. Point
// HIVV_LOCAL_ENDPOINTS at a public host and a naive discovery pass connects
// to it, announcing which models this box was looking for. Discovery is
// egress, so it is governed like egress.

const { test } = require('node:test');
const assert = require('node:assert/strict');

const privacyMode = require('../lib/privacy-mode');
const compute = require('../lib/compute');

// A strict company box, rebuilt per test so one allowlist cannot leak.
function strictCompany(fn) {
  const prev = { ...process.env };
  Object.assign(process.env, {
    HIVV_EDITION: 'company', HIVV_PRIVACY_MODE: 'strict',
    HIVV_LOCAL_ENDPOINTS: '',
  });
  privacyMode.reset();
  try { return fn(); } finally {
    for (const k of ['HIVV_EDITION', 'HIVV_PRIVACY_MODE', 'HIVV_LOCAL_ENDPOINTS']) delete process.env[k];
    Object.assign(process.env, prev);
    privacyMode.reset();
  }
}

test('D1: discovery filters the endpoint list — it is never trusted', () => {
  strictCompany(() => {
    process.env.HIVV_LOCAL_ENDPOINTS = [
      'http://127.0.0.1:8080',
      'http://10.0.0.5:8000',
      'https://api.openai.com/v1',
      'http://evil.example:9000',
    ].join(',');
    const r = compute.allowedEndpoints({});
    const ok = r.allowed.map((x) => x.url);
    const no = r.refused.map((x) => x.url);

    assert.deepEqual(ok, ['http://127.0.0.1:8080', 'http://10.0.0.5:8000'],
      'loopback and company LAN may be probed');
    assert.ok(no.includes('https://api.openai.com/v1'), 'cloud must be refused');
    assert.ok(no.includes('http://evil.example:9000'), 'an unknown public host must be refused');
    // every refusal carries a category and a reason an operator can act on
    for (const x of r.refused) {
      assert.ok(x.category, 'a refusal names its category');
      assert.ok(x.reason, 'a refusal says why');
    }
  });
});

test('D1: an invalid policy refuses EVERY probe, not some', () => {
  const broken = { failed: true, error: 'boom' };
  const c = compute.classifyTarget('http://127.0.0.1:8080/v1', { policy: broken });
  assert.equal(c.allowed, false);
  assert.match(c.reason, /D5/);
});

test('D2: a company request never falls back to an external AI', () => {
  strictCompany(() => {
    const refused = compute.assertNoExternalFallback(null, 'https://api.openai.com/v1');
    assert.equal(refused.ok, false, 'cloud must be refused');
    assert.match(refused.reason, /D2/);
    assert.match(refused.reason, /LOCAL_ONLY_VIOLATION/,
      'the refusal must name what the CALLER sees, not just that we said no');

    // …and the things it SHOULD reach are fine
    assert.equal(compute.assertNoExternalFallback(null, 'http://127.0.0.1:8080/v1').ok, true);
    assert.equal(compute.assertNoExternalFallback(null, 'http://10.0.0.5:8000/v1').ok, true);
  });
});

test('D2: a public hive instance may still fall back — that is what it is for', () => {
  const prev = { ...process.env };
  delete process.env.HIVV_EDITION;
  delete process.env.HIVV_PRIVACY_MODE;
  privacyMode.reset();
  try {
    const r = compute.assertNoExternalFallback(null, 'https://api.openai.com/v1');
    assert.equal(r.ok, true, 'the public hive must keep its cloud fallback');
  } finally {
    Object.assign(process.env, prev);
    privacyMode.reset();
  }
});

test('D3: the contribution ledger is LOCAL — it has no way to send', () => {
  const led = compute.createLedger();
  led.record({ backend: 'llama.cpp', tokensIn: 100, tokensOut: 50 });
  led.record({ backend: 'llama.cpp', tokensIn: 10, tokensOut: 5, ok: false });

  const snap = led.snapshot();
  assert.equal(snap['llama.cpp'].requests, 2);
  assert.equal(snap['llama.cpp'].errors, 1);
  assert.deepEqual(led.totals(), {
    requests: 2, tokens_in: 110, tokens_out: 55, errors: 1, backends: 1,
  });

  // The law, stated structurally: a usage counter that reports outward is
  // telemetry with extra steps. There must be no method that can.
  for (const verb of ['send', 'report', 'flush', 'post', 'publish', 'upload']) {
    assert.equal(typeof led[verb], 'undefined',
      'the ledger must not expose a way to transmit — D3 says it stays here');
  }
});

test('D4: capability describes capacity, never permission', () => {
  const caps = compute.capabilitiesFor([
    { model: 'gemma-4-E2B' }, { model: 'nomic-embed-text' },
    { model: 'qwen2-vl-7b' }, { model: 'deepseek-r1' },
  ]);
  assert.ok(caps.includes('llm_inference'));
  assert.ok(caps.includes('embedding'), 'an embedding model advertises embedding');
  assert.ok(caps.includes('vision'), 'a vision model advertises vision');
  assert.ok(caps.includes('mathematical_reasoning'));
  // It must NOT contain anything that reads like an authorisation.
  for (const c of caps) {
    assert.ok(!/allow|grant|permission|approve|authorized/i.test(c),
      c + ' is a permission word — D4: capability is not authorisation');
  }
});

test('scheduling puts ALLOWED backends first, never the fastest-but-forbidden', () => {
  strictCompany(() => {
    const ordered = compute.orderBackends([
      { url: 'https://api.openai.com/v1', tps: 900 },
      { url: 'http://127.0.0.1:8080/v1', tps: 40 },
      { url: 'http://10.0.0.5:8000/v1', tps: 120 },
    ]);
    assert.equal(ordered[0].url, 'http://10.0.0.5:8000/v1',
      'the fastest ALLOWED backend wins');
    assert.equal(ordered[ordered.length - 1].url, 'https://api.openai.com/v1',
      'the forbidden one sorts last even though it is fastest — a weight must never buy back a gate');
    assert.equal(ordered[ordered.length - 1].allowed, false);
  });
});

// ── D6/D7: measurement joins (C4 remainder) ─────────────────────────────────
// WHY: perf.js and system-metrics.js already measure this box. Scheduling
// that reads a config field instead is reading a rumor — and a join that
// borrows ANOTHER node's row is the sibling-borrowing bug the router already
// learned (a model that failed 6/6 must not look fast because a healthy
// sibling shares its name).

test('D6: a backend\'s own MEASUREMENT overrides its own claim', () => {
  strictCompany(() => {
    const perfRows = [
      { node: 'bee-a', model: 'gemma-4', tps: 40, samples: 9 },
      { node: 'bee-b', model: 'gemma-4', tps: 120, samples: 9 },
    ];
    const [first] = compute.orderBackends(
      [{ url: 'http://10.0.0.5:8000/v1', model: 'gemma-4', tps: 900, node: 'bee-a' }],
      { perfRows });
    assert.equal(first.tps, 40, 'bee-a\'s measurement (40) beats its config claim (900)');
    assert.equal(first.tps_source, 'measured');
    assert.equal(first.tps_claimed, 900, 'the claim is kept, just demoted');
    assert.equal(first.measured.join, 'node+model');
  });
});

test('D6: a node-named backend NEVER borrows a sibling row (the sibling-borrowing law)', () => {
  strictCompany(() => {
    const perfRows = [
      { node: 'bee-dead', model: 'gemma-4', tps: 0, samples: 6, ok: 0 },
      { node: 'bee-well', model: 'gemma-4', tps: 500, samples: 6 },
    ];
    const [row] = compute.orderBackends(
      [{ url: 'http://10.0.0.6:8000/v1', model: 'gemma-4', node: 'bee-dead' }],
      { perfRows });
    assert.equal(row.tps, 0, 'bee-dead\'s own 0 must stand — a healthy sibling cannot mask it');
    assert.equal(row.tps_source, 'measured', 'a measured 0 is still measured');
    assert.equal(row.measured.join, 'node+model');
    assert.equal(row.measured.node, 'bee-dead');
  });
});

test('D6: no node id → model join, and the label admits it might be another box', () => {
  strictCompany(() => {
    const perfRows = [{ node: 'someone-else', model: 'gemma-4', tps: 77, samples: 3 }];
    const [row] = compute.orderBackends(
      [{ url: 'http://127.0.0.1:8080/v1', model: 'gemma-4' }],
      { perfRows });
    assert.equal(row.tps, 77);
    assert.equal(row.measured.join, 'model', 'labelled weaker than node+model');
  });
});

test('D6: fragment join is the weakest label; unknown stays 0/none', () => {
  strictCompany(() => {
    const perfRows = [{ node: 'x', model: 'gemma-4-E2B', tps: 55, samples: 2 }];
    const [frag] = compute.orderBackends(
      [{ url: 'http://127.0.0.1:8080/v1', model: 'gemma-4' }],
      { perfRows });
    assert.equal(frag.tps, 55);
    assert.equal(frag.measured.join, 'model_fragment');

    const [unknown] = compute.orderBackends(
      [{ url: 'http://127.0.0.1:8080/v1', model: 'never-heard-of-it' }],
      { perfRows });
    assert.equal(unknown.tps, 0, 'never-measured sorts as 0');
    assert.equal(unknown.tps_source, 'none', 'and SAYS so — no data, not zero speed');
    assert.equal(unknown.measured, null);
  });
});

test('D6: measurement never mutates the perf rows it reads (input is read-only)', () => {
  strictCompany(() => {
    const perfRows = [{ node: 'bee-a', model: 'gemma-4', tps: 40, samples: 9 }];
    const before = JSON.stringify(perfRows);
    compute.orderBackends(
      [{ url: 'http://10.0.0.5:8000/v1', model: 'gemma-4', node: 'bee-a' }],
      { perfRows });
    assert.equal(JSON.stringify(perfRows), before, 'the join must not stamp fields onto caller data');
  });
});

test('D6: perfRows [] forces claim-only (the test seam, and a valid degraded mode)', () => {
  strictCompany(() => {
    const [row] = compute.orderBackends(
      [{ url: 'http://10.0.0.5:8000/v1', model: 'gemma-4', tps: 88 }],
      { perfRows: [] });
    assert.equal(row.tps, 88);
    assert.equal(row.tps_source, 'claimed');
  });
});

test('D7: capacity joins host + models; a GPU-less box reports available:false, not 0', async () => {
  const cap = await compute.capacity({
    getGpu: async () => { throw new Error('nvidia-smi absent'); },
    perfRows: [
      { node: 'me', model: 'gemma-4', tps: 42, latency_ms: 900, ttfb_ms: null, samples: 7 },
      { node: 'me', model: 'gemma-4', tps: 40, samples: 7 },   // slower twin: fastest wins
      { node: 'me', model: 'nomic-embed', tps: 300, samples: 2 },
    ],
  });
  assert.equal(cap.ok, true);
  assert.ok(cap.host, 'host block present (rowFor ran with the injected probe)');
  assert.equal(cap.host.gpu.available, false,
    'probe threw → available:false with a reason — never utilization 0');
  assert.match(cap.host.gpu.reason, /null, not zero/);
  assert.equal(cap.models.length, 2, 'one row per model');
  const g = cap.models.find((m) => m.model === 'gemma-4');
  assert.equal(g.tps, 42, 'the FASTEST measured pair represents the model');
  assert.equal(g.ttfb_ms, null, 'never-measured TTFT stays null, not 0');
  assert.equal(cap.measured_models, 2);
  assert.equal(cap.note, undefined, 'with data there is no caveat note');
});

test('D7: a host probe that fails entirely → host null WITH a reason, never a crash', async () => {
  const cap = await compute.capacity({
    getGpu: undefined,
    perfRows: [],
  });
  // rowFor() with the REAL probe: either it returns a host block (box has os)
  // or it threw and we reported null+reason. Both are legal; a THROW is not.
  assert.equal(cap.ok, true);
  if (cap.host === null) {
    assert.match(cap.host_reason, /no data, not zero/);
  } else {
    assert.ok(cap.host.sampled_at !== undefined, 'a real host block carries its sample time');
  }
  assert.deepEqual(cap.models, []);
  assert.equal(cap.measured_models, 0);
  assert.match(cap.note, /no data, not zero speed/, 'empty measurements carry the caveat');
});

test('D7: capacity never rejects — even a hostile getGpu cannot take the door down', async () => {
  const cap = await compute.capacity({
    getGpu: async () => 'not-a-gpu-object',
    perfRows: null,   // hostile: not an array
  });
  assert.equal(cap.ok, true);
  assert.deepEqual(cap.models, [], 'null perfRows → empty list, not a crash');
});
