// api/tests/viz-page.test.js — the gallery's laws, pinned.
//
// WHY THIS FILE EXISTS
//   /viz/ is fifteen charts fed ONLY by public doors. Its failure modes are
//   the ones this repo has already paid for: a page that fetches an
//   operator-only door (console 401 every refresh — PR #68), an inline
//   handler that never compiles (database.html), a chart that invents a
//   number with Math.random (command-center), a panel with no source
//   attribution (every "who measured this?" bug), and a nav that forgot
//   the new page (the forty-navs problem).
//
// The allowlist below is DERIVED FROM THE ROUTE CODE, not written from
// hope: every door it permits is matched against the file that registers
// it, and the public-ness claims are grepped in the same routes (GET skips
// auth in control-routes, view=public in provenance/telemetry, no admin
// middleware in observatory, masked actors in policy...).
//
// Run with:  cd api && node --test tests/viz-page.test.js

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const REPO = path.resolve(__dirname, '..', '..');
const PUBLIC = path.join(REPO, 'public_html');
const PAGE = fs.readFileSync(path.join(PUBLIC, 'viz', 'index.html'), 'utf8');
const JS = fs.readFileSync(path.join(PUBLIC, 'js', 'viz.js'), 'utf8');
const NAV = fs.readFileSync(path.join(PUBLIC, 'js', 'hivv-nav.js'), 'utf8');

function routeFile(name) {
  return fs.readFileSync(path.join(REPO, 'api', 'routes', name), 'utf8');
}
function serverSrc() {
  return fs.readFileSync(path.join(REPO, 'api', 'server.js'), 'utf8');
}

// ── the public allowlist ────────────────────────────────────────────────────
// Every /api/ literal viz.js may contain. Paths only — query strings
// (view=public&…) are checked separately below.
const ALLOWED = new Set([
  '/api/provenance/requests',        // provenance-routes: explicit public projection
  '/api/provenance/stats',           // ditto
  '/api/hive/timeline',              // honey-routes: no auth, Cache-Control public
  '/api/hive/perf',                  // honey-routes: no auth, Cache-Control public
  '/api/models',                     // server.js: app.get, no auth
  '/api/control/nodes',              // control-routes: GET skips requireControlAuth
  '/api/control/costs/summary',      // control-routes: GET skips requireControlAuth
  '/api/observatory/network',        // observatory-routes: no admin middleware
  '/api/observatory/measure',        // observatory-routes: no admin middleware
  '/api/telemetry/overview',         // telemetry-routes: documented PUBLIC-safe
  '/api/relay/stats',                // relay-routes: no auth
  '/api/free/observatory',           // free-routes: no auth
  '/api/free/status',                // free-routes: no auth
  '/api/policy/audit',               // policy-routes: actor masked for non-admins
  '/api/hive/upgrade-reports',       // honey-routes: no auth, Cache-Control public
  '/api/hive/events',                // honey-routes: no auth
]);

test('the page loads THE shared nav and carries no hand-written <nav>', () => {
  assert.ok(PAGE.includes('/js/hivv-nav.js'), 'the gallery must load the shared nav component');
  assert.ok(!/<nav\b/i.test(PAGE), 'a bespoke <nav> element would be a second inventory');
});

test('the nav inventory lists /viz/', () => {
  assert.ok(/href: '\/viz\/'/.test(NAV), 'hivv-nav.js must list the gallery under ANALYTICS');
  // and the section it lives in is ANALYTICS with the command-center door intact
  assert.ok(NAV.includes("href: '/command-center.html', icon: '📊', label: 'ANALYTICS'"),
    'the ANALYTICS section door must stay /command-center.html');
});

test('every href and src on the page resolves in this checkout', () => {
  const refs = [...PAGE.matchAll(/(?:href|src)="([^"]+)"/g)].map((m) => m[1]);
  assert.ok(refs.length >= 5, 'expected the page to reference its own assets');
  const unresolved = [];
  for (const ref of refs) {
    if (/^(https?:)?\/\//.test(ref)) { unresolved.push(ref); continue; } // off-origin: failed below anyway
    if (ref.startsWith('/api/')) continue;      // API doors are not files
    const clean = ref.split(/[?#]/)[0].replace(/^\//, '');
    if (!clean) continue;                       // '/' is the brand link
    const direct = path.join(PUBLIC, clean);
    const ok = (fs.existsSync(direct) && fs.statSync(direct).isFile())
      || fs.existsSync(direct + '.html')
      || fs.existsSync(path.join(direct, 'index.html'));
    if (!ok) unresolved.push(ref);
  }
  assert.deepEqual(unresolved, [], 'dead references: ' + unresolved.join(', '));
});

test('no off-origin script or link (CSP is script-src self)', () => {
  const tags = [...PAGE.matchAll(/<(?:script|link)\b[^>]*>/g)].map((m) => m[0]);
  assert.ok(tags.length >= 3, 'expected the page to load local assets');
  for (const tag of tags) {
    const m = tag.match(/(?:src|href)="([^"]+)"/);
    assert.ok(m, 'asset tag without a reference: ' + tag);
    assert.ok(m[1].startsWith('/'), 'off-origin asset (must start with /): ' + m[1]);
  }
});

test('no inline on*= handlers anywhere on the page', () => {
  const HANDLER = /(?<![\w-])on[a-z]+\s*=\s*["']/i;
  assert.ok(!HANDLER.test(PAGE), 'inline handlers are the database.html bug — delegate with addEventListener');
  // and viz.js must not build one either
  assert.ok(!HANDLER.test(JS), 'viz.js must not concatenate an on*= attribute into markup');
});

test('exactly fifteen panels, every one carrying a source title', () => {
  const panels = PAGE.match(/class="viz-panel/g) || [];
  assert.equal(panels.length, 15, 'the gallery promises exactly 15 panels, found ' + panels.length);
  const sources = PAGE.match(/title="source:/g) || [];
  assert.equal(sources.length, 15, 'every panel header must carry title="source: …", found ' + sources.length);
  const sections = PAGE.match(/<section\b/g) || [];
  assert.equal(sections.length, 15, 'one <section> per panel');
});

test('the composer never invents a number (no Math.random)', () => {
  // Comment lines are stripped first: a comment DESCRIBING the rule must
  // never trip the rule (the comment-vs-test trap, four times in this repo).
  const code = JS.split('\n')
    .filter(function (l) { var t = l.trim(); return !(t.startsWith('//') || t.startsWith('*') || t.startsWith('/*')); })
    .join('\n');
  assert.ok(!code.includes('Math.random'), 'law: nothing on this page may fabricate a measurement');
  assert.ok(!/\bMath\.floor\(Math\.random/.test(code), 'jittered fake data is still fake data');
});

test('the composer only ever asks for public doors', () => {
  const literals = [...JS.matchAll(/'(\/api\/[a-z0-9\/_-]+)/g)].map((m) => m[1]);
  assert.ok(literals.length >= 15, 'expected the composer to fetch a real number of doors, got ' + literals.length);
  for (const u of literals) {
    assert.ok(ALLOWED.has(u), 'viz.js fetches an endpoint that is not on the public allowlist: ' + u);
  }
  // operator-only views and credentials never appear
  assert.ok(!JS.includes('view=operator'), 'the operator view can only 401 a browser');
  assert.ok(!/x-control-token/i.test(JS), 'a browser must never send a control token');
  // every provenance fetch must explicitly ask for the public projection —
  // omitting the parameter defaults to operator (403 for a stranger)
  const provUrls = [...JS.matchAll(/'(\/api\/provenance\/[^']+)'/g)].map((m) => m[1]);
  assert.ok(provUrls.length >= 2, 'expected both provenance doors');
  for (const u of provUrls) {
    assert.ok(u.includes('view=public'), 'provenance without view=public would 403: ' + u);
  }
  // forbidden: doors that publish node internals or operator detail
  for (const bad of ['/api/guard/', '/api/control/incidents', '/api/control/logs',
                     '/api/provenance/requests?view=operator', '/api/usage']) {
    assert.ok(!JS.includes(bad), 'must never fetch ' + bad);
  }
});

test('the allowlist is derived from the route code (each door is registered and public)', () => {
  const control = routeFile('control-routes.js');
  const prov = routeFile('provenance-routes.js');
  const telemetry = routeFile('telemetry-routes.js');
  const observatory = routeFile('observatory-routes.js');
  const honey = routeFile('honey-routes.js');
  const relay = routeFile('relay-routes.js');
  const free = routeFile('free-routes.js');
  const policy = routeFile('policy-routes.js');
  const srv = serverSrc();

  // 1. control-routes: read-only is public — GETs skip the token gate
  assert.match(control, /if \(req\.method === 'GET'\) return next\(\)/,
    'control GETs are the documented public read path');
  assert.match(control, /router\.get\('\/nodes'/);
  assert.match(control, /router\.get\('\/costs\/summary'/);

  // 2. provenance: an explicit public projection exists and operator is refused
  assert.match(prov, /\['public', 'partner', 'operator'\]/);
  assert.match(prov, /operator view requires/, 'anonymous callers must be refused operator, not served it');
  assert.match(prov, /router\.get\('\/requests'/);
  assert.match(prov, /router\.get\('\/stats'/);

  // 3. telemetry: /overview is public-safe by documentation
  assert.match(telemetry, /PUBLIC-safe/, 'the overview door must be documented public-safe');
  assert.match(telemetry, /router\.get\('\/overview'/);

  // 4. observatory: no admin middleware in the door file at all
  assert.ok(!observatory.includes('requireControlAuth'),
    'observatory doors assemble public projections — they must not gate');
  assert.match(observatory, /router\.get\('\/network'/);
  assert.match(observatory, /router\.get\('\/measure'/);

  // 5. honey: timeline/perf/events/upgrade-reports are plain public GETs
  assert.match(honey, /router\.get\('\/timeline'/);
  assert.match(honey, /router\.get\('\/perf'/);
  assert.match(honey, /router\.get\('\/events'/);
  assert.match(honey, /router\.get\('\/upgrade-reports'/);
  assert.ok(!honey.includes('requireControlAuth'), 'honey doors are public reads');

  // 6. relay + free: no auth middleware
  assert.match(relay, /router\.get\('\/stats'/);
  assert.ok(!relay.includes('requireControlAuth'));
  assert.match(free, /router\.get\('\/observatory'/);
  assert.match(free, /router\.get\('\/status'/);
  assert.ok(!free.includes('requireControlAuth'));

  // 7. policy audit: public, but the actor is masked for non-admins
  assert.match(policy, /router\.get\('\/audit'/);
  assert.match(policy, /actor: admin \? r\.actor/, 'audit rows must stay masked for a browser');

  // 8. the catalog door
  assert.match(srv, /app\.get\('\/api\/models'/);
});

test('the gallery is wired for honest degradation', () => {
  // every panel has a note element the renderers write empty-states into
  for (const id of ['viz-flow-note', 'viz-lat-note', 'viz-sankey-note', 'viz-cost-note',
                    'viz-queue-note', 'viz-radar-note', 'viz-events-note']) {
    assert.ok(PAGE.includes('id="' + id + '"'), 'missing empty-state note element: ' + id);
  }
  // errors are banners, not wipes
  assert.ok(JS.includes('panelError'), 'a dead door must colour one panel, never blank it');
  assert.ok(JS.includes('clearError'));
  // the queue trend is explicitly labelled as page-sampled, not server history
  assert.ok(JS.includes('sampled') || JS.includes('THIS page'),
    'the queue time series must say who took the samples');
  // polling pauses with the tab
  assert.ok(JS.includes('visibilitychange'), 'polling must pause while the tab is hidden');
  assert.ok(JS.includes('prefers-reduced-motion'), 'animation must respect reduced motion');
});
