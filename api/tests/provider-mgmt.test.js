// api/tests/provider-mgmt.test.js — Epic 4: the provider & bee management
// console (aihub.html + js/aihub.js) and /track/'s management strip.
//
// WHY THIS FILE EXISTS
// aihub.html used to be a page of inline onclick= handlers over a
// localStorage list, with a "Gateway Settings" form that only ever wrote to
// this browser. It is now the provider console: ten capabilities, every
// number measured or explicitly labelled, credentials sealed on the hub.
// The fastest ways to break it are (a) letting a raw credential reach a
// renderer, (b) letting an operator/session door into the auto-load set so
// every visitor's console fires a 401 on page load (the PR #68 lesson), and
// (c) quietly reverting to inline handlers — all three are pinned here.
//
// THE LAWS PINNED HERE
//   1. no inline on*= handler anywhere in the console markup or composer;
//      one delegated listener per event type.
//   2. no credential is ever read or displayed — KEY_FIELDS is a whitelist
//      the renderers copy through, and the doors themselves select no secret.
//   3. every /api/ literal the composer fetches is on an allowlist whose
//      audience is DERIVED FROM THE ROUTE CODE (not asserted from memory),
//      and the AUTO-LOAD set contains public doors only.
//   4. the ten capabilities (1..10) are all present in the UI.
//   5. null renders as — (executed proof, not a regex hope); panel headers
//      name their source; reduced motion is respected; local libs only.
//   6. /track/'s management strip links only public doors, and the
//      operator-only guard door stays a NOTE (never a fetch, never a link
//      that can only 401).
//   7. the /api/quota anonymous 500 (ipLimiter.getInMemoryStatus is not a
//      function) stays fixed — found while building the quota panel.
//
// Run with:  cd api && node --test tests/provider-mgmt.test.js

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const REPO = path.resolve(__dirname, '..', '..');
const PUBLIC = path.join(REPO, 'public_html');

function read(rel) { return fs.readFileSync(path.join(PUBLIC, rel), 'utf8'); }
function readRepo(rel) { return fs.readFileSync(path.join(REPO, rel), 'utf8'); }

const html = read('aihub.html');
const js = read('js/aihub.js');
const trackJs = read('js/track.js');
const trackHtml = read('track/index.html');

// ── the allowlist, with the AUDIENCE each door's own route code gives it ──
// 'public'   answers an anonymous browser (GET-skip auth, ?view=public, or an
//            explicitly public read door)
// 'session'  requireAuth — 401 without a sign-in; fetched only on click
// 'operator' _operator() gate — 401/403 unless loopback/token/admin
// 'peer'     a path appended to a USER-ENTERED origin (a local LLM), never
//            fetched from this gateway
const ALLOW = new Set([
  '/api/observatory/measure',            // public read (Cache-Control: public)
  '/api/control/circuit-breakers',       // GET skips requireControlAuth
  '/api/control/costs/summary',          // GET skips requireControlAuth
  '/api/control/load-balancing',         // GET skips requireControlAuth (PUT is operator)
  '/api/control/models',                 // GET skips requireControlAuth
  '/api/control/rate-limits/global',     // GET skips requireControlAuth
  '/api/free/models',                    // public registry read
  '/api/free/observatory',               // public read
  '/api/free/providers',                 // public read
  '/api/free/status',                    // public read
  '/api/providers',                      // app.get without requireAuth
  '/api/quota',                          // app.get without requireAuth (anonymous answer built in)
  '/api/provenance/stats',               // only with view=public (asserted below)
  '/api/auth/csrf-token',                // public mint, bound to the caller's own cookie
  '/api/keys',                           // requireAuth — session door
  '/api/free/probe',                     // _operator()
  '/api/free/benchmark',                 // _operator()
  '/api/free/discover',                  // _operator()
  '/api/free/enable',                    // _operator()
  '/api/free/disable',                   // _operator()
  '/api/free/keys',                      // _operator()
  '/api/tags'                            // ollama's own path, appended to a user-entered origin
]);
const PEER_ONLY = new Set(['/api/tags']);

function apiLiterals(src) {
  const re = /(['"`])(\/api\/[a-z0-9\/-]+)/g;
  const out = new Set();
  let m;
  while ((m = re.exec(src))) out.add(m[2].replace(/\/$/, ''));
  return out;
}

// ═══ 1 · no inline handlers ═══════════════════════════════════════════════
test('the console carries no inline handler — one delegated listener instead', () => {
  // the repo-wide shape from tests/test_inline_handlers.py: on…=" or on…='
  const handlerRe = /(?<![\w-])on[a-z]+\s*=\s*["']/g;
  const hits = (html.match(handlerRe) || []);
  assert.deepEqual(hits, [], 'aihub.html must contain no inline on*= attribute: ' + hits.join(', '));

  // and the composer must never BUILD one either (the database.html bug —
  // the signature is an on…= attribute whose value is opened with a quote)
  const built = js.match(/(?<![\w-])on[a-z]+\s*=\s*["']/g) || [];
  assert.deepEqual(built, [], 'js/aihub.js must never build an inline handler: ' + built.join(', '));
  // no handler EVENT NAME may even appear — a delegated composer has no
  // business knowing them (identifiers like "online" are fine; "onclick" is not)
  for (const h of ['onclick', 'onsubmit', 'onchange', 'oninput', 'onload',
                   'onmouseover', 'onkeydown', 'onerror']) {
    assert.ok(!js.includes(h), 'js/aihub.js must never reference ' + h);
  }

  assert.ok(js.includes("addEventListener('click'"), 'one delegated click listener');
  assert.ok(js.includes("addEventListener('submit'"), 'one delegated submit listener');
  // no inline <script> block left in the page — the composer is a file
  assert.ok(!/<script(?![^>]*\ssrc=)[^>]*>/i.test(html), 'aihub.html must load scripts by src only');
});

test('/track/ keeps the same law', () => {
  const handlerRe = /(?<![\w-])on[a-z]+\s*=\s*["']/g;
  assert.deepEqual(trackHtml.match(handlerRe) || [], [], 'track/index.html must stay handler-free');
});

// ═══ 2 · the ten capabilities are all present ═════════════════════════════
test('all ten capabilities are present in the UI (and labelled)', () => {
  const caps = [...html.matchAll(/data-capability="(\d+)"/g)].map((m) => m[1]);
  const set = new Set(caps);
  assert.equal(set.size, 10, 'expected ten distinct data-capability markers, got: ' + [...set].join(','));
  for (let i = 1; i <= 10; i++) {
    assert.ok(set.has(String(i)), 'capability ' + i + ' must be marked in the markup');
  }
  // each capability also says so out loud (a human can count them too)
  for (let i = 1; i <= 10; i++) {
    assert.ok(html.includes('capability ' + i + '/10'),
      'capability ' + i + ' must carry a visible "capability i/10" badge');
  }
  // and the lifecycle verbs capability 1 promises
  assert.ok(html.includes('add · edit · remove') || html.includes('enable · disable'),
    'capability 1 must name its lifecycle');
});

// ═══ 3 · credentials never reach a renderer ═══════════════════════════════
test('no credential field is ever read or displayed', () => {
  assert.ok(!html.includes('key_value'), 'the markup must not mention the secret field at all');
  // member access to a credential — a RESPONSE field being read — is banned
  // (writing key_value: into a POST body is the door's contract, not a read)
  assert.ok(!/\.key_value\b/.test(js), 'js/aihub.js must never READ key_value');
  assert.ok(!/\.api_key\b/.test(js), 'js/aihub.js must never READ api_key');
  assert.ok(!/\.secret\b/.test(js), 'js/aihub.js must never READ a secret field');

  // THE WHITELIST: rows are copied through KEY_FIELDS before any renderer
  // sees them, so a credential field structurally cannot arrive.
  const m = js.match(/var KEY_FIELDS = \[([\s\S]*?)\];/);
  assert.ok(m, 'KEY_FIELDS must exist');
  const fields = [...m[1].matchAll(/'([a-z_]+)'/g)].map((x) => x[1]);
  assert.ok(fields.length >= 10, 'the whitelist should cover the row');
  for (const f of fields) {
    assert.ok(!/key_value|secret|api_key|token|password|credential/.test(f),
      'KEY_FIELDS must not whitelist a credential field: ' + f);
  }
  assert.ok(js.includes('return pick(k, KEY_FIELDS)'),
    'gateway rows must be copied through pick(…, KEY_FIELDS) before rendering');
});

test('the doors themselves select and return no secret (route code)', () => {
  const server = readRepo('api/server.js');
  const getKeys = server.match(/app\.get\('\/api\/keys',[\s\S]{0,700}/);
  assert.ok(getKeys, 'GET /api/keys must exist');
  assert.ok(!getKeys[0].includes('key_value'),
    'GET /api/keys must never select key_value — labels and activity only');
  const postKeys = server.match(/app\.post\('\/api\/keys',[\s\S]{0,900}/);
  assert.ok(postKeys, 'POST /api/keys must exist');
  assert.ok(postKeys[0].includes('encryptKey('),
    'a posted key must be encrypted at rest before it is stored');

  const free = readRepo('api/routes/free-routes.js');
  assert.ok(free.includes('the key is encrypted at rest and never returned by any door'),
    'POST /api/free/keys must say, in its own response, that the key never comes back');
});

// ═══ 4 · the allowlist, audience-checked against the route code ═══════════
test('every /api/ literal the composer fetches is on the allowlist', () => {
  const lits = apiLiterals(js);
  assert.ok(lits.size >= 15, 'expected the console to fetch a real number of doors, got ' + lits.size);
  for (const u of lits) {
    assert.ok(ALLOW.has(u), 'aihub.js fetches a door outside the allowlist: ' + u);
  }
});

test('the audience claims are DERIVED from the route code, not remembered', () => {
  const control = readRepo('api/routes/control-routes.js');
  // every GET on /api/control/* skips the auth middleware — that is what
  // makes the auto-load set legal
  assert.ok(/if \(req\.method === 'GET'\) return next\(\)/.test(control),
    'control-routes must still skip auth on GET (read-only is public)');

  const free = readRepo('api/routes/free-routes.js');
  for (const door of ["'/probe/:id'", "'/benchmark/:id'", "'/discover'",
                      "'/enable/:id'", "'/disable/:id'", "'/keys'"]) {
    const at = free.indexOf('router.post(' + door);
    assert.ok(at > -1, 'free-routes must expose POST ' + door);
    const body = free.slice(at, free.indexOf('\n});', at));
    assert.ok(body.includes('_operator(req)'),
      'POST ' + door + ' must be operator-gated — it is in the operator tier of the allowlist');
  }

  const server = readRepo('api/server.js');
  assert.ok(/app\.get\('\/api\/keys', requireAuth/.test(server),
    'GET /api/keys is a session door (requireAuth → 401 for a browser)');
  assert.ok(/app\.post\('\/api\/keys', requireAuth, csrfValidate/.test(server),
    'POST /api/keys must stay session + CSRF');
  assert.ok(/app\.delete\('\/api\/keys\/:id', requireAuth, csrfValidate/.test(server),
    'DELETE /api/keys must stay session + CSRF');
  assert.ok(/app\.get\('\/api\/quota', async/.test(server),
    'GET /api/quota has no requireAuth — it answers anonymous callers too');
  assert.ok(server.includes('is_anonymous: true'),
    '/api/quota must keep building an anonymous answer (that is its public tier)');

  // CSRF tokens used to live only in a Map, so EVERY gateway restart landed
  // on "Invalid CSRF token" for whoever had a form open. They now ride the
  // same two-tier shape getSession() already used: a synchronous Map fast
  // path plus a durable half through lib/cache (Redis when configured, the
  // local layer otherwise) — which is also why local-first keeps working
  // with no Redis at all.
  assert.ok(/cache\.set\('csrf:' \+ token/.test(server),
    'a minted token must be written to the durable half, not just the Map');
  assert.ok(/await cache\.get\('csrf:' \+ token\)/.test(server),
    'a cold Map must fall back to the durable half');
  assert.ok(/async function validateCsrfToken/.test(server),
    'the fallback is async — every call site must await it');
  const awaits = (server.match(/await validateCsrfToken\(/g) || []).length;
  assert.strictEqual(awaits, 2,
    'both halves of the check (session + visitor) must await, got ' + awaits);

  const prov = readRepo('api/routes/provenance-routes.js');
  assert.ok(prov.includes("['public', 'partner', 'operator']"),
    'provenance view must still be an explicit three-way choice (default operator)');
});

test('the console law: only public doors are auto-loaded', () => {
  const auto = js.match(/var AUTO_DOORS = \{[\s\S]*?\};/);
  assert.ok(auto, 'AUTO_DOORS must exist and be extractable');
  for (const u of apiLiterals(auto[0])) {
    assert.ok(ALLOW.has(u), 'auto-load door outside the allowlist: ' + u);
    assert.ok(!PEER_ONLY.has(u), 'a peer-origin path must never be auto-loaded: ' + u);
    assert.notEqual(u, '/api/keys', 'the session door must NEVER be auto-loaded');
    assert.ok(!u.startsWith('/api/free/probe') && !u.startsWith('/api/free/benchmark')
      && !u.startsWith('/api/free/discover') && !u.startsWith('/api/free/enable')
      && !u.startsWith('/api/free/disable') && u !== '/api/free/keys',
      'an operator POST must never be auto-loaded: ' + u);
  }
  // the provenance door is only public WITH the explicit view
  assert.ok(auto[0].includes('view=public'),
    'provenance must be asked as view=public — the default view is operator');

  // operator/session doors answer401/403 with a NOTE, never a retry loop
  assert.ok(js.includes('function deniedNote('), 'a denial must render an explanatory note');
  assert.ok(/401/.test(js) && /403/.test(js), 'both denial statuses must be handled');
  assert.ok((js.match(/deniedNote\(/g) || []).length >= 5,
    'every gated path must route its denial through the note');
  // the session door is reachable only from an explicit click
  assert.ok(js.includes("case 'gw-load': gwLoad();"),
    'GET /api/keys must hang off an explicit button, not page load');
});

// ═══ 5 · null → — (executed), sources, motion, local libs ═════════════════
function extractFn(src, name) {
  const start = src.indexOf('function ' + name + '(');
  assert.ok(start > -1, 'function ' + name + ' must exist');
  let depth = 0;
  for (let i = src.indexOf('{', start); i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}') { depth--; if (depth === 0) return src.slice(start, i + 1); }
  }
  throw new Error('unbalanced function ' + name);
}

test('null renders as — and a measured 0 still prints 0 (node-run proof)', () => {
  const fakeDoc = {
    createElement: () => {
      const o = {};
      Object.defineProperty(o, 'textContent', {
        set(v) { this._t = String(v); }, get() { return this._t; }
      });
      Object.defineProperty(o, 'innerHTML', {
        get() {
          return String(this._t).replace(/&/g, '&amp;').replace(/</g, '&lt;')
            .replace(/>/g, '&gt;').replace(/"/g, '&quot;');
        }
      });
      return o;
    }
  };
  const factory = new Function('document',
    extractFn(js, 'esc') + '\n' + extractFn(js, 'dash') + '\nreturn { esc, dash };');
  const { dash } = factory(fakeDoc);
  const muted = '<span class="oh-dim">—</span>';
  assert.equal(dash(null), muted, 'null is no data — muted —');
  assert.equal(dash(undefined), muted);
  assert.equal(dash(''), muted);
  assert.equal(dash(0), '0', 'a measured 0 is a fact and must print 0');
  assert.equal(dash('x'), 'x');
});

test('the markup states its sources, keeps motion calm, and loads local libs only', () => {
  // every card header names where its numbers come from
  const h2s = html.match(/<h2[^>]*>/g) || [];
  assert.ok(h2s.length >= 10, 'expected the console to carry its panels, got ' + h2s.length);
  for (const tag of h2s) {
    assert.ok(tag.includes('title="source:'),
      'every panel header must carry title="source: …" — ' + tag.slice(0, 90));
  }
  // defaults are dashes, never typed zeros waiting to be mistaken for data
  assert.ok(html.includes('data-hivv-default="—"'));
  assert.ok(!html.includes('id="avg-latency">--<'), 'no ASCII placeholder where — belongs');

  assert.ok(html.includes('prefers-reduced-motion'), 'animations must respect reduced motion');
  assert.ok(!/https?:\/\//.test([...html.matchAll(/<(?:script|link)[^>]*>/g)].map((m) => m[0]).join(' ')),
    "no off-origin script or link (CSP script-src 'self')");
  for (const src of [...html.matchAll(/<script[^>]*src="([^"]+)"/g)].map((m) => m[1])) {
    assert.ok(src.startsWith('/'), 'script must be local: ' + src);
  }
  assert.ok(html.includes('/js/hivv-nav.js'), 'the ONE nav');
  assert.ok(html.includes('/js/hivv-live.js'), 'declared numbers bind through the one live binder');
  assert.ok(html.includes('/js/aihub.js'), 'the composer must be loaded');
});

test('the console never binds a fabricated door', () => {
  for (const bad of ['/api/hivv/agents/', '/api/hivv/nodes', '/api/agents/mine']) {
    assert.ok(!js.includes(bad), 'aihub.js must not fetch the fabricated surface ' + bad);
  }
});

test('every element the composer reaches for actually exists in the markup', () => {
  // a typo'd id is a runtime TypeError that no static door test would catch —
  // the panel would just sit there "loading…" forever.
  const ids = new Set();
  for (const m of js.matchAll(/\$\('([a-z0-9-]+)'\)/g)) ids.add(m[1]);
  for (const m of js.matchAll(/getElementById\('([a-z0-9-]+)'\)/g)) ids.add(m[1]);
  assert.ok(ids.size >= 20, 'expected the composer to drive a real number of panels, got ' + ids.size);
  for (const id of ids) {
    assert.ok(html.includes('id="' + id + '"'),
      'js/aihub.js reaches #' + id + ' but aihub.html never defines it');
  }
});

// ═══ 6 · capability 1 is a real lifecycle (add · edit · remove + confirm) ═
test('endpoint lifecycle: add, edit, remove with a confirm', () => {
  assert.ok(js.includes("data-form=\"add\"") || html.includes('data-form="add"'),
    'the add form is wired by data-form, not onsubmit=');
  assert.ok(js.includes("case 'edit':") && js.includes("case 'remove':"),
    'edit and remove must be delegated actions');
  assert.ok(/confirm\(/.test(js), 'removal must ask for confirmation first');
  assert.ok(html.includes('data-action="refresh-all"') || js.includes("'refresh-all'"),
    'a real re-probe action must exist');
});

// ═══ 7 · /track/'s management strip ═══════════════════════════════════════
test('/track/ carries a management action strip over public doors only', () => {
  assert.ok(trackHtml.includes('id="tr-d-actions"'), 'the strip container must exist');
  assert.ok(trackJs.includes('function renderActions('), 'the strip must be rendered by the composer');
  assert.ok(trackJs.includes('ledger success rate'),
    'the one honest metric gap (durable per-bee success rate) must stay');
  // the operator-only guard door: a NOTE with the CLI command, never a link
  // (api/tests/track.test.js re-checks that no /api/guard/node/ literal exists)
  assert.ok(trackJs.includes('hivv guard node'), 'guard must degrade to the operator CLI hint');
  assert.ok(!trackJs.includes('/api/guard/node/'), 'never request the operator-only guard door');
  // every href the strip emits is a door track.test.js already allowlists;
  // re-derive it here so a NEW link cannot sneak past both files
  const allowed = new Set([
    '/api/capabilities/node', '/api/identity', '/api/identity/trust',
    '/api/hive/honey', '/api/hive/perf', '/api/control/incidents',
    '/api/telemetry/tasks', '/api/provenance/requests', '/api/pulse/node',
    '/api/errors/recent', '/api/control/logs'
  ]);
  const strip = trackJs.match(/function renderActions\([\s\S]*?\n  \}/);
  assert.ok(strip, 'renderActions must be extractable');
  for (const u of apiLiterals(strip[0])) {
    assert.ok(allowed.has(u), "the strip links a door outside /track/'s public allowlist: " + u);
  }
});

// ═══ 8 · the console boots and renders REAL door shapes (hermetic) ════════
// No network, no gateway: aihub.js runs in a vm with a document shim and a
// fetch that answers every door with the payload that door ACTUALLY returns
// (captured from a live gateway, 2026-12-01). This is the test that catches
// a renderer typo — a wrong field name shows up here as "undefined" or a
// crashed panel instead of a production console error — and it drives the
// real delegated click handler through the lifecycle paths.
const vm = require('vm');

function fixtures() {
  return [
    [/\/api\/observatory\/measure/, {
      ok: true, capability: 'measure', days: 7,
      latency: { histogram: [], window: { p50_ms: 94, p95_ms: 1866, avg_ms: 609, requests: 5383 }, days: 7, note: 'n' },
      ttft: { histogram: [], window: { avg_ms: 598, p95_ms: 1799 }, ewma: null, note: 'n' },
      throughput: { histogram: [], top: [] },
      tokens: { days: 7, requests: 5383, input: 4751434, output: 42278, cost_usd: 0 },
      errors: { total: 4, by_class: { timeout: 1, rate_limited: 3 }, timeouts: 1, timeout_share: 25, window: 'since gateway start' },
      usage: { performance: null, bridge: null },
      quota: { limits: { requestsPerMinute: 60, requestsPerHour: 1000 }, consumption: { requests_today: 12, tokens_today: 3400, cost_today: 0 }, bridge: null, rejections: null, note: 'n' },
      models: { rows: [] },
      reliability: {
        endpoints: [{ endpoint: '/api/chat', requests: 4323, failures: 0, success_rate: 100, avg_duration_ms: 462 }],
        breakers: [{ provider: 'openai', state: 'CLOSED', failures: 0, successes: 12, retry_at: null }],
        relay: null
      },
      sources: { telemetry: 'ok', provenance: 'ok', breakers: 'ok' }, ts: 1
    }],
    [/\/api\/control\/load-balancing/, {
      strategy: 'least-load', canary_percent: 0, failover_enabled: true,
      cascade_protection: true, allow_cross_role_fallback: false,
      model_affinities: {}, current_active_nodes: 3
    }],
    [/\/api\/control\/circuit-breakers/, [{ key: 'gemma::local', state: 'open', failures: 5 }]],
    [/\/api\/control\/costs\/summary/, {
      today: { totalCost: 0.42, requests: 120 },
      per_provider: { openai: { inputTokens: 1000, outputTokens: 200, estimatedCost: 0.42 } },
      per_model: { 'gpt-4o-mini': { estimatedCost: 0.42 } },
      unit_prices: {}
    }],
    [/\/api\/control\/models/, [{ name: 'gemma', source: 'ollama', nodeId: 'yalla', nodeName: 'yalla' }]],
    [/\/api\/control\/rate-limits\/global/, { rpm: 0, rpd: 0, rpm_: 0 }],
    [/\/api\/quota/, {
      allowed: true, is_anonymous: true, visitor_id: 'v',
      limits: { requests_per_minute: 60, requests_per_hour: 300, requests_per_day: 1000 },
      remaining: { requests_per_minute: 59, requests_per_hour: 299, requests_per_day: 999 }
    }],
    [/\/api\/provenance\/stats/, {
      data: {
        view: 'public',
        overall: { requests: 100, successes: 99, failures: 1, input_tokens: 10, output_tokens: 20,
          cost_usd: 0, avg_duration_ms: 600, p50_duration_ms: 90, p95_duration_ms: 900 },
        by_node: [{ node_id: 'yalla', requests: 40, successes: 40, cost_usd: 0 }],
        by_endpoint: [{ endpoint: '/api/chat', requests: 70, failures: 1, avg_duration_ms: 500, cost_usd: 0 }]
      }
    }],
    [/\/api\/providers/, { providers: [{ id: 1, name: 'openai', display_name: 'OpenAI' }] }],
    [/\/api\/free\/providers/, {
      pools: [{ id: 'groq', name: 'Groq (LPU)', access: 'free', privacy_tier: 'opt_in',
        models: 4, key_present: true, keyless: false, how_to_add: 'hivv free add groq' }]
    }],
    [/\/api\/free\/status/, {
      pools: [{ id: 'groq', name: 'Groq (LPU)', rpm: { limit: 30, used: 2, remaining: 28 },
        rpd: { limit: 14400, used: 10, remaining: 14390 }, tpm: { limit: null, used: 0, remaining: null },
        tpd: { limit: null, used: 0, remaining: null }, throttled_until: null, reset: 'utc_day',
        status: 'up', key_present: true }],
      note: 'null means we do not know — never zero'
    }],
    [/\/api\/free\/observatory/, {
      pools: [{ id: 'groq', name: 'Groq (LPU)', status: 'up', ok_count: 12, fail_count: 1,
        count_429: 0, ewma_latency_ms: 240, last_ok_at: 1796094483826,
        last_verified_at: 1796094283919, models: 4, rpd_remaining: 14390 }]
    }],
    [/\/api\/free\/models/, {
      total: 188,
      models: [{ id: 'llama-3.1-8b', provider_id: 'groq', display_name: 'Llama 3.1 8B',
        context_length: 131072, access_type: 'free', privacy_tier: 'opt_in', last_verified: 1796094283919 }]
    }],
    // the session door — its row deliberately carries a raw credential so
    // this test can prove it never reaches the DOM
    [/\/api\/keys/, {
      keys: [{ id: 7, provider_id: 1, key_name: 'prod key', api_endpoint: 'https://api.openai.com/v1',
        model: 'gpt-4o-mini', priority: 80, weight: 1, is_active: true, is_shared: false,
        created_at: '2026-11-01T00:00:00Z', last_used_at: '2026-12-01T00:00:00Z',
        total_requests: 42, provider_name: 'openai', provider_display_name: 'OpenAI',
        // an xxx run is a SHAPE, not a value (scripts/scan_secrets.py skips
        // placeholders) — the assertion below proves it never renders anyway
        key_value: 'sk-live-xxxx-secret-value-NEVER-RENDER' }]
    }]
  ];
}

// A boot: document shim + listener recorder + the fetch fixture table.
async function boot(opts) {
  opts = opts || {};
  const els = new Map();
  const listeners = {};
  function makeEl(id) {
    return {
      id: id, innerHTML: '', textContent: '', value: '', checked: false,
      style: {}, options: [], className: '',
      classList: {
        _set: new Set(),
        add(c) { this._set.add(c); },
        remove(c) { this._set.delete(c); },
        toggle(c, on) { on ? this._set.add(c) : this._set.delete(c); }
      },
      appendChild() {}, remove() {}, setAttribute() {}, getAttribute() { return null; },
      insertAdjacentHTML(pos, h) { this.innerHTML = h + this.innerHTML; },
      reset() {}, closest() { return null; }
    };
  }
  const doc = {
    readyState: 'complete', hidden: false,
    addEventListener(type, fn) { (listeners[type] = listeners[type] || []).push(fn); },
    removeEventListener() {},
    getElementById(id) { if (!els.has(id)) els.set(id, makeEl(id)); return els.get(id); },
    querySelector() { return null; },
    querySelectorAll() { return []; },
    body: { appendChild() {} },
    createElement() {
      const o = {};
      Object.defineProperty(o, 'textContent', {
        set(v) { this._t = String(v); }, get() { return this._t; }
      });
      Object.defineProperty(o, 'innerHTML', {
        get() {
          return String(this._t).replace(/&/g, '&amp;').replace(/</g, '&lt;')
            .replace(/>/g, '&gt;').replace(/"/g, '&quot;');
        }
      });
      o.remove = function () {};
      return o;
    }
  };
  const fx = fixtures();
  const fakeFetch = async function (url) {
    for (const [re, body] of fx) {
      if (re.test(url)) {
        const status = (opts.denyKeys && /\/api\/keys/.test(url)) ? 401 : 200;
        return {
          ok: status === 200, status,
          text: async () => JSON.stringify(status === 200 ? body : { error: 'Login required', code: 'AUTH_REQUIRED' })
        };
      }
    }
    return { ok: false, status: 404, text: async () => JSON.stringify({ error: 'no fixture for ' + url }) };
  };
  const store = opts.endpoints === undefined ? null : JSON.stringify(opts.endpoints);
  const sandbox = {
    document: doc,
    localStorage: {
      getItem(k) { return k === 'hivv_endpoints' ? store : null; },
      setItem() {}
    },
    fetch: fakeFetch,
    window: {},
    confirm() { return true; },
    alert() {},
    setInterval() { return 0; },
    setTimeout(fn) { return 0; },     // toasts never fire; nothing depends on them
    console: console
  };
  vm.runInNewContext(js, sandbox, { filename: 'aihub.js' });
  await new Promise((r) => setTimeout(r, 40));   // let cycle()'s promises land

  // drive the REAL delegated click listener with a synthetic target
  function click(action, attrs) {
    const el = {
      getAttribute(k) {
        if (k === 'data-action') return action;
        return attrs && attrs[k] !== undefined ? attrs[k] : null;
      }
    };
    const target = {
      closest(sel) {
        if (sel === '[data-action]') return el;
        return null;                       // never a .tab-btn, never a form
      }
    };
    (listeners.click || []).forEach((fn) => fn({ target }));
  }
  return { els, listeners, click };
}

test('the console boots and renders every panel from real door payloads', async () => {
  const { els } = await boot();
  const expect = [
    ['lb-out', 'least-load'],
    ['health-out', 'Provider circuit breakers'],
    ['health-out', 'openai'],
    ['quota-out', 'requestsPerMinute'],
    ['errors-out', 'failure rate'],
    ['costs-out', 'cost today'],
    ['models-out', 'gemma'],
    ['models-out', 'Llama 3.1 8B'],
    ['pools-out', 'Enable'],
    ['probe-out', 'Probe'],
    ['gw-provider', 'OpenAI']
  ];
  for (const [id, needle] of expect) {
    const el = els.get(id);
    assert.ok(el, 'the panel #' + id + ' must have been reached');
    assert.ok(el.innerHTML.includes(needle),
      '#' + id + ' must render "' + needle + '" — got: ' + el.innerHTML.slice(0, 200));
  }
  // no renderer may leak a raw undefined/NaN into the page
  for (const [id, el] of els) {
    if (typeof el.innerHTML !== 'string') continue;
    assert.ok(!el.innerHTML.includes('undefined'),
      '#' + id + ' rendered an undefined — a field name drifted: ' + el.innerHTML.slice(0, 240));
    assert.ok(!el.innerHTML.includes('NaN'), '#' + id + ' rendered a NaN');
  }
  // the stat strip: an exact count of an empty list is a measured 0
  assert.equal(els.get('total-endpoints').textContent, '0');
  assert.equal(els.get('online-count').textContent, '— (never probed)');
});

test('the lifecycle runs: edit, remove-with-confirm, and a credential that never renders', async () => {
  const { els, click } = await boot({
    endpoints: [{ name: 'My Llama', provider: 'llamacpp', url: 'http://localhost:8080',
      models: ['llama3'], priority: 50, status: 'unknown', latency: null,
      probes: 0, tested_at: null }]
  });
  // rendered, honestly: never probed, latency is a dash, not a 0
  assert.ok(els.get('endpoint-list').innerHTML.includes('My Llama'));
  assert.ok(els.get('endpoint-list').innerHTML.includes('never probed'));
  assert.equal(els.get('total-endpoints').textContent, '1');
  assert.equal(els.get('online-count').textContent, '— (never probed)');

  // edit opens the modal with the row's values
  click('edit', { 'data-idx': '0' });
  assert.equal(els.get('modal-title').textContent, 'Edit endpoint (console-local)');
  assert.equal(els.get('edit-name').value, 'My Llama');

  // remove asks first (confirm() is stubbed true), then the list is empty
  click('remove', { 'data-idx': '0' });
  assert.equal(els.get('total-endpoints').textContent, '0');
  assert.ok(els.get('endpoint-list').innerHTML.includes('No endpoints configured yet'));

  // the gateway session door: the fixture row carries a raw credential and
  // it must not appear ANYWHERE in the rendered page
  click('gw-load', {});
  await new Promise((r) => setTimeout(r, 20));
  const out = els.get('gw-keys-out').innerHTML;
  assert.ok(out.includes('prod key'), 'the label must render');
  assert.ok(out.includes('OpenAI'), 'the provider must render');
  assert.ok(out.includes('42'), 'activity must render');
  for (const [id, el] of els) {
    const text = (el.innerHTML || '') + (el.textContent || '');
    assert.ok(!text.includes('sk-live-xxxx'),
      '#' + id + ' leaked a credential from the GET /api/keys response');
  }
});

test('the session door401s into an explanatory note, never a blank box', async () => {
  const { els, click } = await boot({ denyKeys: true });
  click('gw-load', {});
  await new Promise((r) => setTimeout(r, 20));
  const out = els.get('gw-keys-out').innerHTML;
  assert.ok(out.includes('operator view required') || out.includes('Sign in'),
    'a 401 must render the auth story — got: ' + out.slice(0, 200));
  assert.ok(out.includes('GET /api/keys'), 'the note must name the door it needs');
  assert.ok(!out.includes('undefined') && !out.includes('NaN'));
});

// ═══ 9 · the /api/quota anonymous 500 stays fixed ═════════════════════════
test('the anonymous quota door answers — it used to 500 on a method this class never had', () => {
  const server = readRepo('api/server.js');
  assert.ok(!server.includes('ipLimiter.getInMemoryStatus'),
    'getInMemoryStatus lives on RateLimiter, not IPBasedLimiter — that call 500\'d every anonymous /api/quota');
  assert.ok(server.includes('ipLimiter.status(req.ip)'),
    'the anonymous branch must use the read-only status() method');

  // runtime: status() reports WITHOUT spending the window check() spends
  const { IPBasedLimiter } = require('../../api/lib/rate-limiter.js');
  const l = new IPBasedLimiter();
  const first = l.status('1.2.3.4');
  const second = l.status('1.2.3.4');
  assert.equal(first.remaining, 60, 'a fresh visitor has the full window');
  assert.equal(second.remaining, 60, 'READING the allowance must never spend it');
  for (let i = 0; i < 60; i++) l.check('1.2.3.4');
  assert.equal(l.status('1.2.3.4').remaining, 0, 'the window really is exhausted');
  assert.equal(l.status('1.2.3.4').allowed, false, 'and the next request would be denied');
  assert.equal(l.status('5.5.5.5').remaining, 60, 'windows are per ip');
});
