// api/tests/models-page.test.js — the MODELS hub (/models/).
//
// WHY THIS FILE EXISTS
// The page is a discovery hub over EIGHT public doors plus six route
// dry-runs. It can fail three ways a human would only notice in the
// browser: a door that answers 401 for everyone (console noise, PR #68),
// a number invented because a door had no data, and an inline handler that
// compiles against the page instead of the tile (database.html). All three
// are source-level laws, so all three are checked here — and the maths is
// executed for real, not read off the page twice.
//
// Run with:  cd api && node --test tests/models-page.test.js

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('node:child_process');

// The real require, in this process too: tests/TESTMAP.json is built from
// require('../…') literals, so THIS line is what makes
// `hivv tests-for public_html/js/models.js` find this file instead of
// falling back to "run the full suite". It is safe — models.js touches no
// DOM at load time; it only assigns window.ModelsHub.
require('../../public_html/js/models.js');

const REPO = path.resolve(__dirname, '..', '..');
const PUBLIC = path.join(REPO, 'public_html');
const PAGE = path.join(PUBLIC, 'models', 'index.html');
const JS = path.join(PUBLIC, 'js', 'models.js');
const NAV = path.join(PUBLIC, 'js', 'hivv-nav.js');

const page = () => fs.readFileSync(PAGE, 'utf8');
const js = () => fs.readFileSync(JS, 'utf8');
const nav = () => fs.readFileSync(NAV, 'utf8');

// ── the console law: every door the page may ask for ───────────────────────
// Each answers an anonymous caller with 200. An operator-gated URL here
// would 401 in every browser that is not on loopback — noise, not graceful
// degradation (AGENTS.md, the observatory console law).
const PUBLIC_DOORS = new Set([
  '/api/models',
  '/api/free/models',
  '/api/partner/models',
  '/api/control/nodes',
  '/api/hive/perf',
  '/api/control/costs/summary',
  '/api/provenance/by-model',        // ?view=public is appended — asserted below
  '/v1/free/observatory/models',
  '/api/capabilities/route/dry-run',
  '/api/eval/board',
]);

// ── run the REAL composer in a bare node process ───────────────────────────
// models.js is an IIFE that touches no DOM at load time, so it can be
// required and its maths executed. The body returns a value (sync or
// promise); everything else is thrown away.
function runNode(body) {
  const script = [
    'global.window = {};',
    'require(' + JSON.stringify(JS) + ');',
    'const H = global.window.ModelsHub._helpers;',
    'let out;',
    'try { out = (function () {' + body + '})(); }',
    'catch (e) { out = { __err: String((e && e.stack) || e) }; }',
    'Promise.resolve(out).then(',
    '  (v) => console.log(JSON.stringify(v)),',
    '  (e) => console.log(JSON.stringify({ __err: String((e && e.stack) || e) })));',
  ].join('\n');
  const proc = spawnSync('node', ['-e', script], { encoding: 'utf8', timeout: 120000 });
  assert.equal(proc.status, 0, 'node failed:\n' + proc.stderr.slice(-2000));
  const line = proc.stdout.trim().split('\n').pop();
  const out = JSON.parse(line);
  assert.ok(!out.__err, 'the composer threw: ' + out.__err);
  return out;
}

// ── the page ───────────────────────────────────────────────────────────────

test('the page loads THE shared nav and carries no hand-written <nav>', () => {
  const src = page();
  assert.ok(src.includes('/js/hivv-nav.js'), 'every page loads the one nav');
  assert.ok(!/<nav\b/i.test(src), 'the HTML must contain no <nav> element — hivv-nav.js renders it');
  assert.ok(src.includes('/js/hivv-live.js'), 'the KPI strip uses the ONE stats binding');
  assert.ok(src.includes('/js/models.js'));
  assert.ok(src.includes('ModelsHub.start()'), 'the page starts its own composer');
  assert.ok(src.indexOf('/js/models.js') < src.indexOf('ModelsHub.start()'),
    'models.js must load before ModelsHub.start() runs');
  assert.ok(src.indexOf('/lib/chartjs/chart.umd.min.js') < src.indexOf('/js/models.js'),
    'the Chart global must exist before the page logic loads');
  // every panel names its source, like the observatory
  const titles = [...src.matchAll(/<section[^>]*title="(source: [^"]+)"/g)].map((m) => m[1]);
  assert.ok(titles.length >= 3, 'each panel must name its doors, got ' + titles.length);
  for (const api of ['/api/models', '/api/free/models', '/api/hive/perf',
    '/api/provenance/by-model', '/api/capabilities/route/dry-run']) {
    assert.ok(titles.join(' ').includes(api), 'a panel source tooltip must cite ' + api);
  }
});

test('the inventory lists /models/ — the section door AND the panel entry', () => {
  const src = nav();
  const sections = src.match(/var SECTIONS = \[([\s\S]*?)\];/);
  assert.ok(sections, 'SECTIONS must exist');
  const modelsSection = sections[1].match(/\{ href: '([^']+)',[^}]*label: 'MODELS'/);
  assert.ok(modelsSection, 'the MODELS section must exist');
  assert.equal(modelsSection[1], '/models/',
    'the MODELS section door must point at the new hub');

  const group = src.match(/title: '🧠 MODELS',[\s\S]*?items: \[([\s\S]*?)\n      \]/);
  assert.ok(group, 'the 🧠 MODELS panel group must exist');
  assert.ok(group[1].includes("href: '/models/'"),
    'the 🧠 MODELS group must list the new hub');
  assert.ok(group[1].includes("href: '/free-pools/'"),
    'the free-pools page stays listed — only the section door moved');
});

test('every href and src the page added resolves to a real file or a real door', () => {
  const src = page();
  const refs = [...src.matchAll(/(?:href|src)="([^"]+)"/g)].map((m) => m[1]);
  assert.ok(refs.length >= 6, 'expected the page to reference its assets');
  const missing = [];
  for (const ref of refs) {
    if (/^https?:/.test(ref)) continue;              // asserted off-origin below
    if (ref.startsWith('#')) continue;
    if (ref.startsWith('/api/') || ref.startsWith('/v1/')) {
      const clean = ref.split('?')[0];
      assert.ok(PUBLIC_DOORS.has(clean), 'page links a door the allowlist does not hold: ' + ref);
      continue;
    }
    const clean = ref.split(/[?#]/)[0].replace(/^\//, '');
    const direct = path.join(PUBLIC, clean);
    const ok = (fs.existsSync(direct) && fs.statSync(direct).isFile())
      || fs.existsSync(direct + '.html')
      || fs.existsSync(path.join(direct, 'index.html'));
    if (!ok) missing.push(ref);
  }
  assert.deepEqual(missing, [], 'dead links on /models/: ' + missing.join(', '));
});

test("no off-origin script or link — CSP is script-src 'self'", () => {
  const src = page();
  for (const m of src.matchAll(/<script[^>]+src="([^"]+)"/g)) {
    assert.ok(m[1].startsWith('/') || m[1].startsWith('./'),
      'off-origin script tag: ' + m[1]);
    assert.ok(!/https?:/.test(m[1]), 'CDN script: ' + m[1]);
  }
  for (const m of src.matchAll(/<link[^>]+href="([^"]+)"/g)) {
    assert.ok(!/https?:/.test(m[1]), 'off-origin stylesheet: ' + m[1]);
  }
  // a reference to a file that is not shipped is a dead chart on every page
  assert.ok(fs.existsSync(path.join(PUBLIC, 'lib', 'chartjs', 'chart.umd.min.js')));
  assert.ok(fs.existsSync(path.join(PUBLIC, 'js', 'hivv-live.js')));
});

test('no inline on*= handler anywhere in the page or its composer', () => {
  const handler = /(?<![\w-])on[a-z]+\s*=\s*["']/;
  for (const [name, src] of [['models/index.html', page()], ['js/models.js', js()]]) {
    for (const line of src.split('\n')) {
      const t = line.trim();
      if (t.startsWith('//') || t.startsWith('*') || t.startsWith('/*')
          || t.startsWith('<!--') || t.startsWith('#')) continue;
      assert.ok(!handler.test(line), name + ' builds an inline handler: ' + t.slice(0, 120));
    }
  }
  // the fix, pinned: data-* attributes and ONE delegated listener
  const src = js();
  assert.ok(src.includes("addEventListener('click', onGridClick)"),
    'the grid must bind ONE delegated listener');
  assert.ok(src.includes('data-md-toggle'), 'cards publish data, never handlers');
  assert.ok(src.includes('data-md-compare'), 'the compare button publishes data too');
  assert.ok(!/\+\s*["']\s*on[a-z]+=/.test(src), 'never concatenate a handler attribute');
});

// ── the fitness score ──────────────────────────────────────────────────────

test('the fitness formula and its weights are rendered on the page', () => {
  const src = page();
  assert.ok(src.includes('score = 100 · Σ(wᵢ · fᵢ) / Σ(wᵢ)'),
    'the formula must be printed, not implied');
  assert.ok(src.includes('id="md-weights"'), 'the weights table must exist');
  assert.ok(src.includes('NEUTRAL 0.5'), 'the unknown-is-neutral law must be stated');
  assert.ok(/coverage/i.test(src), 'the score must be shown with its coverage');

  // the weights live in ONE place (models.js) and the table is rendered from
  // them — so run the real code rather than reading the markup twice.
  const out = runNode('return {'
    + 'weights: H.FITNESS.weights, version: H.FITNESS.version,'
    + 'formula: H.FITNESS.formula, MAX_COMPARE: H.MAX_COMPARE, NEUTRAL: H.NEUTRAL };');
  assert.deepEqual(Object.keys(out.weights).sort(),
    ['capability', 'context', 'cost', 'latency', 'reliability', 'speed'],
    'six components, exactly');
  const sum = Object.values(out.weights).reduce((a, b) => a + b, 0);
  assert.ok(Math.abs(sum - 1) < 1e-9, 'weights must sum to 1.00, got ' + sum);
  assert.equal(out.version, 'v1');
  assert.equal(out.formula, 'score = 100 · Σ(wᵢ · fᵢ) / Σ(wᵢ)');
});

test('missing data scores NEUTRAL — never 0, and the null law holds', () => {
  const out = runNode(
    'const ghost = { key: "g", name: "g", provider: null, bees: [], partnerSource: null,'
    + ' perf: null, workload: null, pool: null,'
    + ' cost: { kind: "unknown", f: H.NEUTRAL, label: null, source: null },'
    + ' ctx: null, ctxSource: null, fc: null, vision: null, reasoning: null, coding: null };'
    + 'const s = H.fitness(ghost);'
    + 'return {'
    + '  score: s.score,'
    + '  known: s.components.filter((c) => c.known).length,'
    + '  fs: s.components.map((c) => c.f),'
    + '  contribs: s.components.map((c) => c.contribution),'
    + '  wsum: s.weightTotal,'
    + '  num0: H.num(0), numNull: H.num(null), numUndef: H.num(undefined),'
    + '  numNaN: H.num(NaN), pctNull: H.pct(null), msNull: H.ms(null),'
    + '  num1234: H.num(1234) };');

  assert.equal(out.known, 0, 'nothing is known about the ghost');
  assert.equal(out.score, 50, 'an unmeasured model is NEUTRAL 0.5 on every axis — not 0');
  for (const f of out.fs) assert.equal(f, 0.5, 'every component falls back to NEUTRAL');
  for (const c of out.contribs) assert.ok(c > 0, 'absence must never contribute 0');
  assert.ok(Math.abs(out.wsum - 1) < 1e-9);

  assert.equal(out.num0, '0', 'a measured 0 prints 0');
  assert.equal(out.numNull, '—', 'no data prints an em dash');
  assert.equal(out.numUndef, '—');
  assert.equal(out.numNaN, '—');
  assert.equal(out.pctNull, '—');
  assert.equal(out.msNull, '—');
  assert.equal(out.num1234, '1,234');
});

// ── the comparison ─────────────────────────────────────────────────────────

test('the comparison is capped at 10 models — enforced, not hinted', () => {
  const src = js();
  assert.match(src, /var MAX_COMPARE = 10;/, 'the cap is a constant');
  assert.ok(src.includes('state.compare.length >= MAX_COMPARE'),
    'the cap must be checked before a model is added');
  assert.ok(/capped at /.test(src), 'a refused selection must say why, in words');

  const out = runNode('return {'
    + '  max: H.MAX_COMPARE,'
    + '  labels: H.ROWS.map((r) => r.label),'
    + '  bench: H.ROWS.find((r) => r.label === "Coding benchmark").get({}) };');
  assert.equal(out.max, 10);
  for (const need of ['Fitness score', 'Response latency', 'Time to first token',
    'Tokens / second', 'Success rate', 'Context capacity', 'Cost per 1M tokens',
    'Tool-call success', 'Coding benchmark', 'HIVV workload']) {
    assert.ok(out.labels.some((l) => l.includes(need)), 'comparison row missing: ' + need);
  }
  assert.equal(out.bench.v, '—',
    'HIVV records no coding benchmark — it must say so, never invent one');
});

// ── the console law ────────────────────────────────────────────────────────

test('the composer only ever asks for doors an anonymous caller can reach', () => {
  const src = js();
  const urls = [...src.matchAll(/['"](\/api\/[a-z0-9\/-]+|\/v1\/[a-z0-9\/-]+)['"]/g)]
    .map((m) => m[1].replace(/\/$/, ''));
  assert.ok(urls.length >= 8, 'expected a real number of doors, got ' + urls.length);
  for (const u of urls) {
    assert.ok(PUBLIC_DOORS.has(u), 'not on the public allowlist: ' + u);
  }
  // the provenance door must ask for the PUBLIC projection explicitly — its
  // default view is operator, which answers 403 to every browser.
  assert.ok(src.includes('/api/provenance/by-model?view=public'),
    'the by-model door must be fetched with view=public');
  for (const gated of ['/api/guard/overview', '/api/telemetry/slo',
    '/api/provenance/requests', '/api/control/logs', '/api/control/incidents']) {
    assert.ok(!src.includes(gated), 'law 3: never fetch ' + gated);
  }
});

test('every door the composer fetches is defined in the routes', () => {
  const src = js();
  const defined = (needle, file, re) => {
    const route = fs.readFileSync(path.join(REPO, 'api', 'routes', file), 'utf8');
    assert.ok(re.test(route), needle + ' must be defined in ' + file);
  };
  defined('/api/free/models', 'free-routes.js', /router\.get\('\/models'/);
  defined('/api/partner/models', 'partner-routes.js', /router\.get\('\/models'/);
  defined('/api/control/nodes', 'control-routes.js', /router\.get\('\/nodes'/);
  defined('/api/hive/perf', 'honey-routes.js', /router\.get\('\/perf'/);
  defined('/api/control/costs/summary', 'control-routes.js', /router\.get\('\/costs\/summary'/);
  defined('/api/provenance/by-model', 'provenance-routes.js', /router\.get\('\/by-model'/);
  defined('/v1/free/observatory/models', 'free-routes.js', /v1router\.get\('\/free\/observatory\/models'/);
  defined('/api/capabilities/route/dry-run', 'capability-routes.js', /router\.get\('\/route\/dry-run'/);
  const server = fs.readFileSync(path.join(REPO, 'api', 'server.js'), 'utf8');
  assert.ok(/app\.get\('\/api\/models'/.test(server), '/api/models must be defined in server.js');
  for (const u of ['/api/models', '/api/free/models', '/api/partner/models',
    '/api/control/nodes', '/api/hive/perf', '/api/control/costs/summary',
    '/api/provenance/by-model', '/v1/free/observatory/models',
    '/api/capabilities/route/dry-run']) {
    assert.ok(src.includes(u), 'the composer must fetch ' + u);
  }
});

// ── read-only + no fabricated measurement ──────────────────────────────────

test('the page is read-only and invents no number', () => {
  const src = js();
  for (const verb of ["method: 'POST'", 'method: "POST"', "method: 'PUT'",
    "method: 'PATCH'", "method: 'DELETE'"]) {
    assert.ok(!src.includes(verb), 'law 4: the page must never ' + verb);
  }
  assert.ok(!src.includes('.send('), 'no request body ever leaves this page');
  assert.ok(!src.includes('body:'), 'no request body ever leaves this page');
  assert.ok(!src.includes('Math.random'),
    'Math.random must never appear where a measurement flows');
});

// ── the new door: aggregates only, and it degrades instead of 500ing ───────

test('the by-model door returns aggregates and nothing else', () => {
  const lib = fs.readFileSync(path.join(REPO, 'api', 'lib', 'request-provenance.js'), 'utf8');
  const at = lib.indexOf('async function byModel');
  assert.ok(at > 0, 'byModel() must exist in request-provenance.js');
  const fn = lib.slice(at, lib.indexOf('module.exports', at));
  assert.ok(fn.length > 400, 'byModel() must be a real function');
  assert.ok(/GROUP BY model/.test(fn), 'the door aggregates by model');
  for (const leak of ['principal', 'user_id', 'anonymous_visitor_id',
    'ip_address', 'answered_by_node', 'request_sha256']) {
    assert.ok(!fn.includes(leak), 'byModel() must never project ' + leak);
  }
  assert.ok(/avg\(ttfb_ms\)/.test(fn), 'TTFT is averaged, not summed');
  assert.ok(!/COALESCE\(avg\(ttfb_ms\)/.test(fn),
    'a null average must stay null — coalescing it to 0 would invent a measurement');
  assert.ok(!/COALESCE\(avg\(tokens_per_sec\)/.test(fn),
    'same for tokens/s: an unmeasured column is not a measured zero');

  const routes = fs.readFileSync(path.join(REPO, 'api', 'routes', 'provenance-routes.js'), 'utf8');
  const rAt = routes.indexOf("router.get('/by-model'");
  assert.ok(rAt > 0, 'provenance-routes must expose GET /by-model');
  const body = routes.slice(rAt, routes.indexOf('\n});', rAt));
  assert.ok(body.includes('resolveView'), 'the door must resolve its audience like every sibling');
  assert.ok(body.includes('absent'),
    'a box with no database must degrade to rows: [] with a reason, never a 500');
  assert.ok(!body.includes('status(500)'), 'the door must never 500 on a dead source');
});

// ── the assembly, run for real ─────────────────────────────────────────────

const FIXTURE = {
  catalog: [
    { id: 'gpt-4o', provider: 'openai', name: 'GPT-4o', function_calling: true,
      context_window: 128000, model_size: '~20B', speed: '~150 t/s',
      description: 'flagship vision + code model', vision: true },
    { id: 'mystery', provider: null, name: 'Mystery', function_calling: null,
      context_window: 0, model_size: null, speed: null, description: '', vision: false },
  ],
  registry: [
    { id: 'qwen-test', provider_id: 'qwen', display_name: 'Qwen Test',
      context_length: 32768, max_output_tokens: 8192, tool_calling: true,
      vision: false, streaming: true, capabilities: ['reasoning', 'coding'],
      modality: 'text', license: 'Apache-2.0', quality: 9,
      access_type: 'free', privacy_tier: 'opt_in' },
  ],
  partner: [
    // a PROVIDER, not a model — must never become a card
    { id: 'vllm', owned_by: 'vllm', source: 'local', display_name: 'vLLM',
      context_window: null, license_hint: null, open: null },
    // a probed endpoint — IS a model, and carries the licence hint
    { id: '/x/gemma-4-E2B-it-Q4_K_M.gguf', owned_by: 'llamacpp', source: 'local',
      display_name: 'llamacpp @ 8090', context_window: null,
      license_hint: 'Gemma Terms (NOT OSI-open)', open: false },
  ],
  nodes: [
    { name: 'ashy', status: 'online',
      local_models: [{ provider: 'llama.cpp:8090', model: 'gemma-4-E2B-it-Q4_K_M.gguf',
        loaded: true, port: 8090, ctx_slot: 16384, slots: 4 }] },
    { name: 'gone', status: 'offline', local_models: [] },
  ],
  perf: [
    { node_id: 'ashy', model: 'gemma-4-E2B-it-Q4_K_M', via: 'direct',
      ewma_tps: 41.7, ewma_latency_ms: 6363, ewma_ttfb_ms: 0,
      samples: 100, ok_count: 97, err_count: 3, updated_at: '2026-12-01T00:00:00Z' },
  ],
  unitPrices: { openai: { input: 2.5, output: 10 }, general: { input: 0.5, output: 2 } },
  workload: [
    { model: 'gemma-4-E2B-it-Q4_K_M', requests: 100, successes: 97, failures: 3,
      avg_duration_ms: '1500', avg_ttfb_ms: null, avg_tokens_per_sec: '41.7',
      tool_requests: 4, tool_successes: 3, input_tokens: '1000', output_tokens: '50',
      cost_usd: '0.0000000000', last_success_at: '2026-12-01T00:00:00Z' },
  ],
  pools: [],
  dryruns: { balanced: { direct: [{ node: 'ashy', model: 'gemma-4-E2B-it-Q4_K_M', score: 70 }] } },
  cloudByMode: { balanced: ['openai'] },
};

test('the assembly renders every card without leaking undefined or NaN', () => {
  const out = runNode('const d = ' + JSON.stringify(FIXTURE) + ';'
    + 'const models = H.build(d);'
    + 'const bad = [];'
    + 'for (const m of models) {'
    + '  let c, t;'
    + '  try { c = H.cardHtml(m); } catch (e) { bad.push(m.key + " card: " + e.message); continue; }'
    + '  if (/undefined|NaN|\\[object Object\\]/.test(c)) bad.push(m.key + " card leaks");'
    + '  try { t = H.detailHtml(m); } catch (e) { bad.push(m.key + " detail: " + e.message); continue; }'
    + '  if (/undefined|NaN|\\[object Object\\]/.test(t)) bad.push(m.key + " detail leaks");'
    + '}'
    + 'const by = (k) => models.find((m) => m.key === k);'
    + 'const served = by("gemma-4-e2b-it-q4_k_m");'
    + 'const priced = by("gpt-4o");'
    + 'const evil = H.build({ catalog: [{ id: "x" + String.fromCharCode(34) + "><img src=x onerror=alert(1)>",'
    + '  name: "<script>bad</script>", provider: "p" }] });'
    + 'const eh = H.cardHtml(evil[0]);'
    + 'return {'
    + '  n: models.length, bad, keys: models.map((m) => m.key).sort(),'
    + '  served: served ? { ctx: served.ctx, ctxSource: served.ctxSource,'
    + '    partnerSource: served.partnerSource, costKind: served.cost.kind,'
    + '    hasPerf: !!served.perf, ttft: served.perf && served.perf.ttft,'
    + '    modes: served.modes.map((x) => x.mode + ":" + x.kind) } : null,'
    + '  priced: priced ? { costKind: priced.cost.kind, f: priced.cost.f,'
    + '    cloudOk: priced.cloudOk } : null,'
    + '  evil: { script: eh.includes("<script>"), img: eh.includes("<img>"),'
    + '    amp: eh.includes("&quot;") } };');

  assert.deepEqual(out.bad, [], 'cards that leak or throw:\n' + out.bad.join('\n'));
  assert.ok(!out.keys.includes('vllm'), 'a provider name must never become a model card');
  assert.ok(out.keys.includes('gemma-4-e2b-it-q4_k_m'), 'the probed model must be a card');
  assert.ok(out.keys.includes('qwen-test'), 'the registry model must be a card');

  assert.ok(out.served, 'the served model is present');
  assert.equal(out.served.ctx, 16384, 'a bee ctx_slot beats a list');
  assert.equal(out.served.ctxSource, 'bee ctx_slot');
  assert.equal(out.served.partnerSource, 'local');
  assert.equal(out.served.costKind, 'donated', 'hive compute is donated');
  assert.ok(out.served.hasPerf, 'the perf row is attached');
  assert.equal(out.served.ttft, null,
    'ttfb_ms 0 means never measured — it must come back null, not 0');
  assert.ok(out.served.modes.includes('balanced:ranked'),
    'the dry-run must place the served model in balanced');
  assert.ok(!out.served.modes.some((m) => m.startsWith('private')),
    'only balanced was run — an absent mode is absent, never assumed');

  assert.ok(out.priced, 'gpt-4o is present');
  assert.equal(out.priced.costKind, 'priced', 'a provider unit price is a price');
  assert.ok(out.priced.f > 0 && out.priced.f < 1, 'the cost factor is in (0,1)');
  assert.equal(out.priced.cloudOk, true, 'openai was offered as cloud transport in balanced');

  assert.equal(out.evil.script, false, 'the name must be escaped');
  assert.equal(out.evil.img, false, 'the attribute must be escaped');
  assert.equal(out.evil.amp, true, 'quotes become entities');
});

test('the assembly runs against the live doors when a gateway is up', async (t) => {
  let up = false;
  try {
    const r = await fetch('http://localhost:3011/api/health');
    up = r.ok;
  } catch (_e) { up = false; }
  if (!up) { t.skip('gateway not running'); return; }

  const body = [
    'const B = "http://localhost:3011";',
    'async function g(u) { const r = await fetch(B + u); return r.ok ? r.json() : null; }',
    'return (async () => {',
    '  const [cat, reg, par, nodes, perf, costs] = await Promise.all([',
    '    g("/api/models"), g("/api/free/models"), g("/api/partner/models"),',
    '    g("/api/control/nodes"), g("/api/hive/perf"), g("/api/control/costs/summary")]);',
    '  const dry = await g("/api/capabilities/route/dry-run?capability=reasoning&mode=balanced");',
    '  const d = {',
    '    catalog: cat && cat.models, registry: reg && reg.models,',
    '    partner: par && par.data && par.data.models,',
    '    nodes: nodes && nodes.nodes, perf: perf && perf.samples,',
    '    unitPrices: costs && costs.unit_prices,',
    '    workload: [], pools: [],',
    '    dryruns: dry ? { balanced: { direct: dry.transports.direct } } : {},',
    '    cloudByMode: dry ? { balanced: dry.transports.cloud.map((c) => c.provider) } : {},',
    '  };',
    '  const models = H.build(d);',
    '  let bad = 0;',
    '  for (const m of models) {',
    '    try { if (/undefined|NaN/.test(H.cardHtml(m))) bad++; } catch (e) { bad++; }',
    '  }',
    '  return { n: models.length, bad };',
    '})();',
  ].join('\n');

  const out = runNode(body);
  assert.ok(out.n > 50, 'the live doors should yield a real catalogue, got ' + out.n);
  assert.equal(out.bad, 0, out.bad + ' live cards leak undefined/NaN');
});
