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
