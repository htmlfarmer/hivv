// api/tests/observatory.test.js — HIVV-OBSERVATORY's five capability doors.
//
// Boots the REAL router (api/routes/observatory-routes.js) in local-first
// mode behind a fake keyScopes, exactly like tests/memory.test.js boots the
// memory router: no gateway, no database, no network.
//
// THE SEAM: honey-routes' shared assembly (_buildStats / buildTimeline)
// resolves its pool with a LAZY `require('../server')`. In production that
// returns the already-running gateway. In a bare test it would execute
// server.js — which listens on :3011 and, without the operator's env,
// calls process.exit. So the module is pre-seeded in require.cache as the
// local-first gateway it would be: `{ pool: null }`. Node checks the cache
// before executing, so server.js never runs. This is the same idea as
// memory.test.js's injected keyScopes: identity and infrastructure are
// test-controlled, never claimed by the code under test.
//
// What is pinned here:
//   * the manifest names all five capabilities and states the read-only law
//   * every door answers ok:true WITH a `sources` map (law 9)
//   * one source THROWING still yields ok:true and a `degraded` entry
//   * law 8 — the public projection: trust carries no `worst` (node ids),
//     and the incident query selects aggregates only, never node_id/ip
//   * law 6 — control is an inventory of LINKS; it declares read_only and
//     carries no mutating verb
//   * pending is never -1 (the error sentinel becomes null)
//   * an unknown door 404s with the real list, so an agent can recover
//
// Run: cd api && node --test tests/observatory.test.js

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const express = require('express');

// The neural layer is OFF for tests by default — the same reasoning as
// match.test.js: these must be deterministic (and fast) on ANY box. On a
// host whose embedder answers /v1/models but hangs on /v1/embeddings, every
// retrieval search pays EMBED_TIMEOUT_MS (1.5s × 11 cases = 16.5s per
// /models call, measured) while the engine falls back to deterministic
// anyway — the cost buys nothing. Individual tests may opt in.
process.env.HIVV_MATCH_EMBED = '0';

const REPO = path.resolve(__dirname, '..', '..');
const PAGE = path.join(REPO, 'public_html', 'observatory', 'index.html');
const JS = path.join(REPO, 'public_html', 'js', 'observatory.js');

// ── the local-first seam (see header) ──────────────────────────────────────
const serverPath = require.resolve('../server');
require.cache[serverPath] = {
  id: serverPath,
  filename: serverPath,
  loaded: true,
  exports: { pool: null },
  children: [],
  paths: [],
};

const ObservatoryRoutes = require('../routes/observatory-routes');
const guard = require('../lib/guard');

let server;
let baseUrl;

// test-only identity: an absent header = anonymous (scopes = []).
function fakeKeyScopes(req) {
  const raw = String(req.headers['x-test-scopes'] || '').trim();
  if (!raw) return [];
  return raw.split(',').map((s) => s.trim()).filter(Boolean);
}

before(async () => {
  // A roster with ONE volunteer bee, so CENTER B's three-state distinction
  // has something real to distinguish. isLive says true, so this bee is
  // exists + reachable + willing — and a second, non-volunteering bee would
  // be exists + reachable but NOT willing. The nesting assertion below is
  // what stops those three from ever collapsing into one boolean.
  ObservatoryRoutes.inject(
    {
      nodes: new Map([
        ['volunteer-bee', {
          node_id: 'volunteer-bee', name: 'volunteer-bee', status: 'online',
          last_heartbeat: Date.now(), volunteer: true,
          location: { city: 'Moscow', country_code: 'US' },
          local_models: [{ model: 'gemma' }],
        }],
        ['shy-bee', {
          node_id: 'shy-bee', name: 'shy-bee', status: 'online',
          last_heartbeat: Date.now(), volunteer: false,
          location: { city: 'Karachi', country_code: 'PK' },
          local_models: [],
        }],
      ]),
      isLive: () => true,
    },
    null,                                        // no router -> routing: absent
    fakeKeyScopes);
  const app = express();
  app.use('/api/observatory', ObservatoryRoutes);
  await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
  baseUrl = 'http://127.0.0.1:' + server.address().port;
});

after(() => { if (server) server.close(); });

async function call(p) {
  // the REAL production path — the mount is part of what is under test
  const r = await fetch(baseUrl + '/api/observatory' + p);
  let body = null;
  try { body = await r.json(); } catch (_e) { /* not json */ }
  return { status: r.status, body };
}

// ══════════════════════════════════════════════════════════════════════════
// the manifest — an agent's front door
// ══════════════════════════════════════════════════════════════════════════
test('manifest names all five capabilities and the read-only law', async () => {
  const { status, body } = await call('/manifest');
  assert.equal(status, 200);
  assert.equal(body.ok, true);
  assert.deepEqual(
    body.capabilities.map((c) => c.id),
    ['see', 'understand', 'predict', 'improve', 'measure', 'system', 'privacy',
     'crypto', 'network', 'code', 'workflow', 'governance', 'intelligence',
     'models', 'recommendations', 'control'],
    'every phase of the roadmap, in order — models is K2.6 of the knowledge '
    + 'observatory; privacy sits beside system because "may anything leave?" '
    + 'is asked alongside "is it healthy?" before anything goes on a box');
  for (const c of body.capabilities) {
    assert.match(c.door, /^GET \/api\/observatory\//, c.id + ' names its door');
    assert.ok(c.question, c.id + ' states the question it answers');
    assert.ok(Number.isFinite(c.interval_s) && c.interval_s > 0,
      c.id + ' advises a poll interval');
    assert.ok(Array.isArray(c.sources) && c.sources.length,
      c.id + ' discloses where its numbers come from');
  }
  assert.match(body.law, /read-only/, 'the manifest states it is read-only');
  assert.match(body.law, /null means no data/, 'and the null law');
});


// ══════════════════════════════════════════════════════════════════════════

// ══════════════════════════════════════════════════════════════════════════
// the crypto door — called, not just read (the A9.5 lesson, applied)
//
// C9's encryption status + key expiry were the only two signals with no
// home. This test exists for the same reason the privacy one does: a door
// that is read but never called can be broken indefinitely — the first
// version of /privacy 500'd in production while every source-text test
// passed. It also pins the two laws that are easy to break by accident:
// law 6 (a read-only door must not CREATE a key) and S4 (no key names,
// paths or material in a public response).
// ══════════════════════════════════════════════════════════════════════════
test('the crypto door actually answers, with the shape it promises', async () => {
  const { status, body } = await call('/crypto');
  assert.equal(status, 200,
    'the door must not 500 — a source-text test cannot catch a runtime crash');
  assert.equal(body.ok, true);
  assert.equal(body.capability, 'crypto');
  assert.equal(body.question, 'is our data actually protected?');

  // keystore: an honest backend + a reason, never a bare claim (S1)
  assert.ok(['keyring', 'file'].includes(body.keystore.backend),
    'backend must be keyring or file, got ' + body.keystore.backend);
  assert.ok(body.keystore.reason, 'the backend says WHY it is the backend');
  assert.ok(Array.isArray(body.keystore.excludes) && body.keystore.excludes.length,
    'the door states what it deliberately omits');

  // protection: counts, never names
  assert.equal(typeof body.protection.keys, 'number', 'key count is a number');
  assert.equal(typeof body.protection.fallbacks, 'number', 'fallback count is a number');
  assert.ok(body.protection.by_backend && typeof body.protection.by_backend === 'object');
  if (body.protection.fallbacks > 0) {
    assert.ok(body.protection.note, 'a fallback is surfaced, never hidden (S1)');
  }

  // algorithms: all four, each sourced
  for (const k of ['at_rest', 'key_agreement', 'kdf', 'signatures']) {
    assert.ok(body.algorithms[k], k + ' must name an algorithm');
  }
  assert.ok(body.algorithms.evidence, 'every claim points at the code that enforces it');

  // rotation: the freshness window + the model, not a fake expiry
  assert.equal(typeof body.rotation.key_present, 'boolean',
    'key_present must be a boolean, got ' + body.rotation.key_present);
  assert.ok(Number.isFinite(body.rotation.freshness_s) && body.rotation.freshness_s > 0,
    'the freshness window is a real number');
  assert.match(body.rotation.model, /rotate/,
    'keys rotate — saying only "no expiry" would read as no control');
  assert.equal(body.rotation.stale_is.includes('refused'), true,
    'a stale rotation is refused even when the signature is perfect');

  // expiry: the artifact TTL, and the honest "keys do not expire"
  assert.equal(body.expiry.manifest_ttl_ms, 300000);
  assert.equal(body.expiry.keys_expire, false, 'keys rotate, they do not expire');
  assert.ok(body.expiry.rule, 'the refusal rule travels with the number');

  // per-source degradation: every source is named, none silently missing
  for (const s of ['keystore', 'protection', 'algorithms', 'rotation', 'expiry']) {
    assert.ok(body.sources[s], 'source health recorded for ' + s + ' — got ' + body.sources[s]);
  }
});

test('the crypto door never leaks key names, paths or material (S4)', async () => {
  const { body } = await call('/crypto');
  const text = JSON.stringify(body);
  // a filesystem path would be an inventory hint
  assert.ok(!//(home|Users|etc|var|root)//.test(text),
    'no absolute path may appear in a public crypto report: ' + text.slice(0, 200));
  // a 32-byte seed or 64-hex private value
  assert.ok(!/"[0-9a-f]{64}"/.test(text),
    'no raw key material may appear: ' + text.slice(0, 200));
  // the per-key NAMES live in meta() — counts only may leave
  assert.equal(typeof body.protection.keys, 'number');
  assert.ok(!('names' in body.protection) && !('keys_list' in body.protection),
    'aggregation only — a name list would be an inventory');
});

test('law 6: calling the crypto door must not CREATE a signing key', async () => {
  // hubSigningKey() generates AND writes when the file is absent. A
  // read-only observatory door must not mutate the thing it observes.
  const hubKeyPath = process.env.HIVV_IDENTITY_HUB_KEY
    || path.join(__dirname, '..', '.keys', 'identity-key');
  const existedBefore = fs.existsSync(hubKeyPath);
  const { status } = await call('/crypto');
  assert.equal(status, 200);
  const existedAfter = fs.existsSync(hubKeyPath);
  if (!existedBefore) {
    assert.equal(existedAfter, false,
      'the door must not mint a key — law 6 forbids mutation from a GET');
  } else {
    assert.equal(existedAfter, true, 'an existing key is untouched');
  }
});

// the privacy door — called, not just read
//
// This test exists because the first version of this door 500'd in
// production: gatesOf() wanted the POLICY shape (p.hive.enabled) and was
// handed privacyMode.status(), where hive is a boolean. Every source-text
// test passed — they check that the door mentions privacyMode and does not
// self-fetch, neither of which executes it. A door that is read but never
// called can be broken indefinitely.
// ══════════════════════════════════════════════════════════════════════════
test('the privacy door actually answers, with the shape it promises', async () => {
  const { status, body } = await call('/privacy');
  assert.equal(status, 200,
    'the door must not 500 — a source-text test cannot catch a runtime crash');
  assert.equal(body.ok, true);
  assert.equal(body.capability, 'privacy');
  assert.ok(body.question, 'it states the question it answers');

  // the verdict is one of the five, never undefined
  assert.ok(['locked_down', 'closed', 'partial', 'open', 'unknown']
    .includes(body.verdict), 'verdict must be one of the five, got ' + body.verdict);

  // gates must be real rows, each with an id and a secure flag — a null
  // gates array would render an empty panel that reads as 'all clear'.
  assert.ok(Array.isArray(body.gates) && body.gates.length > 0,
    'gates must be present — an empty list reads as all-clear');
  for (const g of body.gates) {
    assert.ok(g.id, 'every gate names itself');
    assert.equal(typeof g.secure, 'boolean',
      g.id + ' must say whether it is secure, got ' + g.secure);
    assert.ok(g.label, g.id + ' must carry a human label');
  }

  // destinations come from the live classifier
  const dest = body.egress && body.egress.destinations;
  assert.ok(Array.isArray(dest) && dest.length > 0, 'the destination matrix must be present');
  for (const d of dest) {
    assert.equal(typeof d.allowed, 'boolean', d.class + ' must have a verdict');
    assert.ok(d.reason, d.class + ' must say WHY');
  }

  // an invalid config must SAY SO rather than render a clean-looking panel
  assert.ok('config_error' in body,
    'config_error must always be present — absent means we cannot tell');
  if (body.verdict === 'unknown') {
    assert.ok(body.config_error,
      'an unknown verdict must carry the reason, not just a blank panel');
  }

  // every claim carries its evidence (the law this panel exists to keep)
  // sources is a MAP of name -> health ('ok' | 'absent' | 'degraded'), the
  // same shape every other door uses for law 9 — not a list.
  assert.ok(body.sources && typeof body.sources === 'object',
    'the source map must be present');
  for (const src of ['posture', 'egress', 'blocked']) {
    assert.ok(src in body.sources, 'the ' + src + ' source must be recorded');
  }
  assert.equal(typeof body.blocked.total, 'number',
    'the blocked count must be a measured number');
  assert.ok(Array.isArray(body.blocked.excludes),
    'the door must say what its audit omits');
});

// ══════════════════════════════════════════════════════════════════════════
// law 9 — per-source degradation: partial truth, never a 500
// ══════════════════════════════════════════════════════════════════════════
test('every door answers ok:true with a sources map (law 9)', async () => {
  const doors = [
    ['/see?hours=24', ['vitals', 'traffic', 'roster']],
    ['/understand', ['trust', 'memory', 'cards', 'routing']],
    ['/predict?horizon=24', ['status', 'forecast', 'schedule']],
    ['/improve', ['proposals', 'slo', 'incidents', 'advice']],
    ['/measure', ['telemetry', 'provenance', 'perf', 'usage', 'breakers', 'relay']],
    ['/system', ['health']],
    ['/network', ['homes', 'peers', 'edges']],
    ['/code', ['proposals', 'repo', 'file_claims']],
    ['/workflow', ['queue', 'router', 'tools', 'traces']],
    ['/governance', ['policy', 'audit', 'trust', 'delegations']],
    ['/intelligence', ['memory', 'knowledge', 'models']],
    ['/models', ['hivv_net', 'match', 'guard', 'memory', 'pulse', 'orbit', 'code']],
    ['/recommendations', ['advice', 'in_flight']],
    ['/control', ['defaults', 'stats', 'audit']],
  ];
  for (const [door, expectKeys] of doors) {
    const { status, body } = await call(door);
    assert.equal(status, 200, door + ' must not 500');
    assert.equal(body.ok, true, door + ' must answer ok');
    assert.ok(body.sources && typeof body.sources === 'object',
      door + ' must carry a sources map');
    for (const k of expectKeys) {
      assert.ok(k in body.sources, door + ' reports health for ' + k);
      assert.match(body.sources[k], /^(ok|absent|degraded)$/,
        door + '.' + k + ' health must be a known state, got ' + body.sources[k]);
    }
    assert.equal(body.capability, door.split('?')[0].slice(1),
      door + ' names its capability');
  }
});

test('a source that THROWS still yields ok:true, marked degraded (law 9)', async () => {
  const original = guard.overview;
  guard.overview = () => { throw new Error('synthetic guard failure'); };
  try {
    const { status, body } = await call('/understand');
    assert.equal(status, 200, 'one broken source must not take the door down');
    assert.equal(body.ok, true, 'partial truth still answers');
    assert.equal(body.sources.trust, 'degraded', 'the broken source is named');
    assert.ok('knowledge' in body, 'the healthy sources still arrive');
  } finally {
    guard.overview = original;      // never leave a stub behind
  }
});

test('a source that reports absence is absent, not degraded (law 9)', async () => {
  const { body } = await call('/understand');
  // the router is injected as null in this suite, so routing must say so
  assert.equal(body.sources.routing, 'absent',
    '"not installed here" must not wear a broken badge');
  assert.equal(body.routing.ok, false, 'and it says why');
});

// ══════════════════════════════════════════════════════════════════════════
// law 8 — a door never leaks more than the public doors it aggregates
// ══════════════════════════════════════════════════════════════════════════
test('trust is the PUBLIC projection — no worst, no node ids (law 8)', async () => {
  const { body } = await call('/understand');
  const trust = body.trust;
  if (!trust || trust.ok !== true) {
    // local-first: guard honestly reports no database. The projection is
    // still what matters, so assert on the shape the door BUILDS.
    assert.ok(!('worst' in (trust || {})),
      'even the absent answer must not carry the node-id field');
    return;
  }
  assert.deepEqual(Object.keys(trust).sort(),
    ['active_signals', 'bands', 'law', 'ok'].sort(),
    'the door hands back exactly what ?view=public hands back');
  assert.ok(!('worst' in trust), 'worst (node ids) must never cross a public door');
  assert.ok(!JSON.stringify(trust).includes('"node_id"'),
    'no node id may appear anywhere in trust');
});

test('incidents are COUNTS ONLY — the query selects aggregates (law 8)', () => {
  const src = fs.readFileSync(
    path.join(REPO, 'api', 'routes', 'observatory-routes.js'), 'utf8');
  const m = src.match(/SELECT incident_type, severity, COUNT\(\*\)[\s\S]{0,160}?FROM hivv_incidents/);
  assert.ok(m, 'the incident projection must exist');
  const sql = m[0];
  for (const forbidden of ['node_id', 'ip', 'lan_ip', 'title', 'detail', 'notes']) {
    assert.ok(!new RegExp(`\\b${forbidden}\\b`).test(sql),
      'law 8: the incident query must not select ' + forbidden);
  }
  // The door must assemble from LIBS, never by calling its own endpoints —
  // a loopback request is an operator (proposal-routes.js:169), so a
  // self-fetching door would silently turn every public read into an admin
  // read. Asserted as "no fetch at all" rather than "no summary URL", which
  // a COMMENT mentioning the ip-carrying door would trip.
  assert.ok(!/\bfetch\s*\(/.test(src),
    'a door must never HTTP self-fetch — it reads the libs directly');
});

// ══════════════════════════════════════════════════════════════════════════
// law 6 — CONTROL is an inventory, never an act
// ══════════════════════════════════════════════════════════════════════════
test('control declares read_only and hands back LINKS, not buttons (law 6)', async () => {
  const { status, body } = await call('/control');
  assert.equal(status, 200);
  assert.equal(body.read_only, true, 'the door must declare itself read-only');
  assert.ok(Array.isArray(body.actions) && body.actions.length >= 5,
    'an inventory of what a human may do');
  for (const a of body.actions) {
    assert.ok(a.href && a.href.startsWith('/'),
      'each action is a same-origin deep link: ' + JSON.stringify(a));
    assert.ok(a.label, 'each action says what it is');
    assert.ok('requires' in a, 'each action says who may take it');
    assert.ok(!/^(POST|PUT|PATCH|DELETE)$/i.test(a.method || ''),
      'an action never carries an HTTP verb — it is a link');
  }
  assert.match(body.note, /performs nothing/,
    'the door says out loud that it acts on nothing');
});

test('pending is never -1 — the error sentinel becomes null (law 9)', async () => {
  const { body } = await call('/control');
  assert.ok(body.stats, 'control reports policy stats');
  if (body.stats.pending !== null) {
    assert.notEqual(body.stats.pending, -1,
      '-1 is pendingCount\'s error sentinel; an error is not a measurement');
    assert.ok(body.stats.pending >= 0, 'a real count is never negative');
  }
});

// ══════════════════════════════════════════════════════════════════════════
// recoverability — an agent that guesses wrong must learn the real doors
// ══════════════════════════════════════════════════════════════════════════
// ══════════════════════════════════════════════════════════════════════════
// CENTER A · the SYSTEM door, and THE LAW it exists to keep
// ══════════════════════════════════════════════════════════════════════════
test('the system door answers with a five-state verdict per component', async () => {
  const { status, body } = await call('/system');
  assert.equal(status, 200);
  assert.equal(body.ok, true);
  assert.equal(body.capability, 'system');
  const h = body.health;
  assert.ok(h && Array.isArray(h.components) && h.components.length >= 10,
    'the whole map must be reported');
  const STATES = ['healthy', 'degraded', 'failed', 'unknown', 'maintenance'];
  for (const c of h.components) {
    assert.ok(STATES.includes(c.state),
      c.id + ' reported an illegal state: ' + c.state);
    assert.ok(typeof c.emoji === 'string' && c.emoji.length,
      c.id + ' must carry the colour its state renders as');
    assert.ok(Array.isArray(c.depends_on), c.id + ' must expose its dependencies');
    assert.ok(typeof c.detail === 'string' && c.detail.length,
      c.id + ' must say WHY it is in that state');
  }
  // counts must account for every component — an uncounted one is invisible
  const total = Object.values(h.counts).reduce((a, b) => a + b, 0);
  assert.equal(total, h.components.length, 'counts must cover every component');
});

test('THE LAW: unknown is never presented as healthy', async () => {
  const { body } = await call('/system');
  const h = body.health;
  assert.match(h.law, /unknown is never healthy/);
  for (const c of h.components) {
    if (c.state === 'healthy' && !c.has_probe) {
      assert.fail(c.id + ' reports healthy with NO probe — that is a guess '
        + 'dressed as a measurement');
    }
    if (!c.has_probe && c.state !== 'unknown') {
      assert.fail(c.id + ' has no probe and is not unknown: ' + c.state);
    }
  }
  // the three subsystems that have no probe yet must be honest about it
  const byId = Object.fromEntries(h.components.map((c) => [c.id, c]));
  for (const id of ['chat', 'tools', 'tasks']) {
    assert.ok(byId[id], id + ' must appear on the map');
    assert.equal(byId[id].state, 'unknown',
      id + ' has no probe — it must say unknown, not inherit gateway green');
    assert.match(byId[id].detail, /no probe/);
  }
});

test('a component resting on a failed dependency cannot claim healthy', async () => {
  const { body } = await call('/system');
  for (const c of body.health.components) {
    if (c.blocked_by && c.blocked_by.length && c.state === 'healthy') {
      assert.fail(c.id + ' is healthy while resting on '
        + c.blocked_by.map((b) => b.id).join(', '));
    }
  }
});

// ══════════════════════════════════════════════════════════════════════════
// CENTER B · NETWORK — exists ≠ reachable ≠ willing
// ══════════════════════════════════════════════════════════════════════════
test('a home reports THREE distinct states, never one green dot (CENTER B)', async () => {
  const { status, body } = await call('/network');
  assert.equal(status, 200);
  const homes = body.homes;
  assert.ok(homes && homes.ok, 'homes must answer');
  assert.match(homes.law, /exists.*reachable.*willing/);

  assert.ok(Array.isArray(homes.nodes) && homes.nodes.length >= 2,
    'the roster must have bees to distinguish');
  for (const n of homes.nodes) {
    for (const k of ['exists', 'reachable', 'willing']) {
      assert.equal(typeof n[k], 'boolean',
        n.node_id + '.' + k + ' must be its own boolean, got ' + typeof n[k]);
    }
    assert.ok(['exists', 'reachable', 'willing'].includes(n.state),
      n.node_id + ' has an illegal state: ' + n.state);
    // willing implies reachable implies exists — never collapsed
    if (n.willing) assert.ok(n.reachable, n.node_id + ' willing but not reachable');
    if (n.reachable) assert.ok(n.exists, n.node_id + ' reachable but not exists');
  }

  const c = homes.counts;
  assert.ok(c.willing <= c.reachable && c.reachable <= c.exists,
    'states must nest: ' + JSON.stringify(c));
  // the two bees differ only in volunteering — so their states must differ
  const states = new Set(homes.nodes.map((n) => n.state));
  assert.ok(states.size >= 2,
    'a volunteer and a non-volunteer collapsed into one state: ' + [...states]);
});

test('a peer pulse is read in WHICHEVER vocabulary it published', async () => {
  // summarisePeerState() counts whatever shape the remote sends, so a
  // pulse arrives as model_reports {models,server_rows,online_rows} OR as
  // total/online {declared_*}. Reading only one made every peer read as
  // unsampled while the data sat in the other — found live on kwaai.ai.
  const Obs = require('../routes/observatory-routes');
  const f = Obs._peerFederation;
  assert.equal(typeof f, 'function', 'the derivation must be testable');

  // kwaai's actual shape
  const a = f({ ok: true, ts: 1796043949911, models: 3, server_rows: 23, online_rows: 11 });
  assert.equal(a.declared_online, 11, 'online_rows must map to declared_online');
  assert.equal(a.declared_total, 23, 'server_rows must map to declared_total');
  assert.equal(a.models, 3);
  assert.ok(a.pulse_age_ms >= 0, 'age is derived from ts');

  // the other vocabulary
  const b = f({ declared_online: 4, declared_total: 7, ts: Date.now() });
  assert.equal(b.declared_online, 4);
  assert.equal(b.declared_total, 7);

  // no pulse at all -> nulls, never zeros
  const c = f(null);
  assert.equal(c.pulse, null);
  assert.equal(c.declared_online, null, 'no sample must be null, not 0');
  assert.equal(c.declared_total, null);

  // partial vocabulary: only online known -> total stays null, not 0
  const d = f({ declared_online: 2 });
  assert.equal(d.declared_online, 2);
  assert.equal(d.declared_total, null, 'a missing total must not become 0');
});

test('network edges come from real events, never the demo table', () => {
  const src = fs.readFileSync(
    path.join(REPO, 'api', 'routes', 'observatory-routes.js'), 'utf8');
  // Only EXECUTABLE lines. The demo table is named in a comment explaining
  // why it is not read — and this assertion failed on its own explanation
  // the first time, the third occurrence of the comment-vs-test trap in
  // this feature. Comments explain; code is what is checked.
  const code = src.split('\n').filter((l) => !l.trim().startsWith('//')).join('\n');
  assert.ok(!code.includes('hivv_relationships'),
    'the demo-only relationship table (13 is_demo rows) must never be read — '
    + 'it would fake a social graph that does not exist');
  assert.ok(code.includes('hivv_proposals'),
    'edges must come from proposal co-review, which is real');
});

// ══════════════════════════════════════════════════════════════════════════
// CENTER C · CODE — gates are evidence; null is not zero
// ══════════════════════════════════════════════════════════════════════════
test('file claims are null with a reason, never a guessed zero (CENTER C)', async () => {
  const { status, body } = await call('/code');
  assert.equal(status, 200);
  const fc = body.file_claims;
  assert.ok(fc, 'file_claims must be present');
  assert.equal(fc.claims, null,
    'nothing tracks file ownership — reporting 0 would claim a measured zero');
  assert.ok(fc.reason && fc.reason.length, 'and it must say why');
  // The invariant is NOT a particular value: this harness runs inside a
  // worktree, so .git IS found and repo.ok comes back true. What must never
  // happen is a GUESSED dirty flag — a gateway that does not sample git
  // reports null with the reason, never a confident "clean".
  if (body.repo && body.repo.ok) {
    assert.equal(body.repo.dirty, null,
      'dirty must be null (not sampled), never a guessed boolean');
    assert.ok(body.repo.dirty_note, 'and it must say why it was not sampled');
    assert.ok(body.repo.branch || body.repo.head_ref,
      'a checkout must report where it is');
  } else {
    assert.ok(body.repo && body.repo.reason,
      'an absent repo must carry a reason');
  }
});

test('proposals report their GATES, not a painted-on status', async () => {
  const { body } = await call('/code');
  const p = body.proposals;
  assert.ok(p && p.ok, 'proposals must answer');
  assert.ok(Array.isArray(p.gates) && p.gates.length >= 5,
    'the funnel gates are the evidence');
  assert.ok(Array.isArray(p.in_flight), 'in-flight changes must be listed');
  for (const x of p.in_flight) {
    for (const k of ['tests_passed', 'needs_human', 'protected_hit', 'merge_conflict']) {
      assert.equal(typeof x[k], 'boolean', x.id + '.' + k + ' must be a boolean');
    }
  }
});

// ══════════════════════════════════════════════════════════════════════════
// PHASE 5 · GOVERNANCE — trust is never authorization, and never node ids
// ══════════════════════════════════════════════════════════════════════════
test('governance keeps trust public and the audit chain honest', async () => {
  const { status, body } = await call('/governance');
  assert.equal(status, 200);
  // trust is the PUBLIC projection: bands + counts + law, no node ids
  if (body.trust && body.trust.ok === true) {
    assert.ok(!('worst' in body.trust),
      'governance must not publish node ids through trust');
  }
  // pending is null when it cannot be counted — never -1, never 0
  if (body.policy && 'pending' in body.policy) {
    assert.notEqual(body.policy.pending, -1,
      "-1 is pendingCount's error sentinel");
  }
});

// ══════════════════════════════════════════════════════════════════════════
// MEASURE — the two windows, the null law, and the gate's own defaults
// ══════════════════════════════════════════════════════════════════════════
test('measure reports BOTH windows and never invents a zero', async () => {
  const { status, body } = await call('/measure?days=7');
  assert.equal(status, 200);
  assert.equal(body.ok, true);
  assert.equal(body.capability, 'measure');
  assert.equal(body.days, 7);

  // the nine blocks the manifest promises
  for (const k of ['latency', 'ttft', 'throughput', 'tokens', 'errors',
                   'usage', 'quota', 'models', 'reliability']) {
    assert.ok(k in body, 'block ' + k + ' is present');
  }

  // TWO WINDOWS, ALWAYS NAMED — the in-process half and the durable half
  // travel together, and the note says which is which. A percentile with
  // no window attached is a rumour.
  assert.ok(Array.isArray(body.latency.histogram) || body.latency.histogram === null);
  assert.match(body.latency.note, /since gateway start/);
  assert.match(body.latency.note, /provenance/);

  // null IS no data: this suite boots with pool === null, so the durable
  // window must be null — a 0 here would claim a measured instant.
  assert.equal(body.latency.window, null, 'no database → no windowed percentile');
  assert.equal(body.tokens, null, 'no database → no token counts, never zeros');
  assert.equal(body.reliability.endpoints, null);
  assert.equal(body.ttft.window, null);

  // …while a MEASURED zero stays zero: the error taxonomy counts from
  // boot and has seen nothing fail yet.
  assert.equal(typeof body.errors.total, 'number');
  assert.equal(body.errors.timeouts, body.errors.by_class.timeout || 0);
  if (body.errors.total === 0) {
    assert.equal(body.errors.timeout_share, null, '0/0 is not a share');
  }

  // quota: the gate's own defaults must be READABLE. The requestsPerMonth
  // NaN bug made `allowed = … && NaN > 0` false for every user without a
  // quota row — a limit the enforcement cannot read is a wall, not a limit.
  assert.ok(Number.isFinite(body.quota.limits.requestsPerMonth),
    'requestsPerMonth must be a number — NaN here means every user without a quota row is blocked');
  assert.ok(Number.isFinite(body.quota.limits.tokensPerMonth));
  assert.ok(Number.isFinite(body.quota.limits.tokensPerDay));
  // a counter never recorded is null, not 0
  assert.equal(body.quota.rejections, null, 'never recorded ≠ measured zero');

  // law 8: no identity rides a public door
  const wire = JSON.stringify(body);
  assert.ok(!/"principal"/.test(wire), 'no principal in the payload');
  assert.ok(!/"user_id"/.test(wire), 'no user id in the payload');
});

test('relay availability is EVALUATED once jobs actually flow', async () => {
  // The relay.availability SLO named relay_jobs_total since it shipped and
  // NOTHING recorded it — always `unknown`. Drive real jobs through the
  // relay and the door must report a measured ratio, then a breach.
  const relay = require('../lib/relay');
  relay.setOrchestrator({
    nodes: new Map([['bee1', { node_id: 'bee1', status: 'online' }]]),
    enqueueInbox() { /* accepted */ },
  });
  const mk = () => relay.createJob({
    nodeId: 'bee1',
    request: { messages: [{ role: 'user', content: 'ping' }] },
  });

  const good = mk();
  assert.ok(good.job, 'the stub accepts a job: ' + (good.error || ''));
  relay.completeJob(good.job.id, { secret: good.job.secret, result: { content: 'pong' } });

  let body = (await call('/measure')).body;
  let av = body.reliability.relay.availability;
  assert.equal(av.status, 'ok', 'one served job is full availability');
  assert.equal(av.samples, 1, 'the bare counter is the accepted total');
  assert.equal(av.actual, 1);

  const bad = mk();
  relay.completeJob(bad.job.id, { secret: bad.job.secret, error: 'bee exploded' });
  body = (await call('/measure')).body;
  av = body.reliability.relay.availability;
  assert.equal(av.samples, 2, 'both accepted jobs count');
  assert.ok(av.actual < 1, 'the failed job must cost availability, got ' + av.actual);
  assert.equal(av.status, 'breach', '1/2 served breaches a 99% target');
  assert.ok(body.reliability.relay.failed >= 1, 'the relay ledger counts it too');
});

// ══════════════════════════════════════════════════════════════════════════
// K2.6 — THE NEURAL OBSERVATORY registry (/models)
// ══════════════════════════════════════════════════════════════════════════
test('the models registry answers with all seven components on eleven fields', async () => {
  const { status, body } = await call('/models');
  assert.equal(status, 200, 'the door must not 500');
  assert.equal(body.ok, true);
  assert.equal(body.capability, 'models');
  const expected = ['HIVV-NET', 'HIVV-MATCH', 'HIVV-GUARD', 'HIVV-MEMORY',
                    'HIVV-PULSE', 'HIVV-ORBIT', 'HIVV-CODE'];
  assert.equal(body.rows.length, expected.length, 'one row per component');
  for (const name of expected) {
    const row = body.rows.find((r) => r.component === name);
    assert.ok(row, 'missing row: ' + name);
    for (const f of body.fields) {
      assert.ok(f in row, name + ' must carry field ' + f);
      const v = row[f];
      assert.ok(v && typeof v === 'object' && v.state,
        name + '.' + f + ' must carry a state, got ' + JSON.stringify(v));
      assert.ok(['measured', 'unknown', 'not_applicable', 'insufficient_data'].includes(v.state),
        name + '.' + f + ' state must be a known vocabulary: ' + v.state);
    }
  }
  assert.match(body.law, /never authorize/,
    'the door states the predictions-never-authorize law');
  for (const [k, v] of Object.entries(body.sources)) {
    assert.ok(['ok', 'absent', 'degraded'].includes(v),
      'source ' + k + ' health must be a known state, got ' + v);
  }
});

test('law 8: an unmeasured field says WHY, never a plausible guess', async () => {
  const { body } = await call('/models');
  for (const row of body.rows) {
    for (const f of body.fields) {
      const v = row[f];
      if (v.state === 'unknown' || v.state === 'not_applicable') {
        assert.ok(v.reason && v.reason.length > 3,
          row.component + '.' + f + ' is ' + v.state + ' and must carry a reason');
      }
      if (v.state === 'measured' && typeof v.value === 'number'
          && /rate/.test(v.metric || '') && v.n == null) {
        assert.fail(row.component + '.' + f + ' is a measured rate without n (law 2)');
      }
    }
  }
});

test('the registry never claims a false-positive rate it cannot defend', async () => {
  const { body } = await call('/models');
  const guard = body.rows.find((r) => r.component === 'HIVV-GUARD');
  assert.ok(guard, 'guard row exists');
  const fp = guard.false_positives;
  if (fp.state === 'measured') {
    assert.match(fp.label, /NOT false-positive/,
      'guard must call it dismiss_rate and say what it is not');
    assert.match(fp.law, /human judgement/,
      'and carry the law line explaining the difference');
    assert.ok(fp.n != null, 'a rate carries its n');
  } else {
    // absent database → honest unknown, never a number
    assert.ok(['unknown', 'insufficient_data'].includes(fp.state),
      'without data the field must be unknown, got ' + fp.state);
  }
});

test('a throwing sub-metric never deletes a registry row (found in prod)', async () => {
  // Live 2026-12-02: a bare `vectors` ReferenceError inside servingQuality
  // made the whole HIVV-NET row vanish as 'degraded' — the row is the
  // contract, the metric is an extra. Force loaded + force the crash.
  const net = require('../lib/hivv-net');
  const origState = net.state;
  const origSQ = net.servingQuality;
  net.state = () => ({ state: 'loaded', graph_hash: 'f'.repeat(64),
                       trained_at: new Date().toISOString() });
  net.servingQuality = () => { throw new Error('synthetic serving-quality crash'); };
  try {
    const { status, body } = await call('/models');
    assert.equal(status, 200);
    const row = body.rows.find((r) => r.component === 'HIVV-NET');
    assert.ok(row, 'the NET row must survive a throwing sub-metric');
    assert.equal(body.sources.hivv_net, 'ok',
      'the source caught it — the row is present, the metric is unknown');
    assert.equal(row.calibration.state, 'unknown');
    assert.match(row.calibration.reason, /synthetic serving-quality crash/,
      'the hover says WHAT threw, not a generic shrug');
    assert.equal(row.status.value, 'loaded');
  } finally {
    net.state = origState;
    net.servingQuality = origSQ;
  }
});

test('an unknown door 404s with the list of real ones', async () => {
  const { status, body } = await call('/nonsense');
  assert.equal(status, 404);
  assert.equal(body.ok, false);
  assert.ok(Array.isArray(body.doors) && body.doors.includes('/manifest'),
    'the 404 teaches the caller how to ask properly');
  assert.ok(body.doors.length >= 6, 'manifest plus the five capability doors');
});

test('the rate limiter refuses a flood with 429, never a crash', async () => {
  let limited = false;
  for (let i = 0; i < 80; i++) {
    const r = await fetch(baseUrl + '/api/observatory/manifest');
    if (r.status === 429) { limited = true; break; }
  }
  assert.ok(limited, '60/min per requester must eventually refuse');
  const after = await fetch(baseUrl + '/api/observatory/manifest');
  assert.equal(after.status, 429, 'and it keeps refusing inside the window');
});

// ══════════════════════════════════════════════════════════════════════════
// the page — laws 1, 4, 6, 7 as source checks (pytest runs the same set)
// ══════════════════════════════════════════════════════════════════════════
test('the page loads only same-origin scripts (law 4)', () => {
  const html = fs.readFileSync(PAGE, 'utf8');
  const srcs = [...html.matchAll(/<script[^>]+src="([^"]+)"/g)].map((m) => m[1]);
  assert.ok(srcs.length >= 4, 'chart lib, live binding, page logic, nav');
  for (const s of srcs) {
    assert.ok(s.startsWith('/'), 'off-origin script tag: ' + s);
    assert.ok(!/https?:/.test(s), 'a CDN tag is a dead chart: ' + s);
  }
});

test('observatory.js is GET-only and exported on window (laws 6, 7)', () => {
  const js = fs.readFileSync(JS, 'utf8');
  for (const verb of ["method: 'POST'", 'method: "POST"', "method: 'PUT'",
    "method: 'PATCH'", "method: 'DELETE'"]) {
    assert.ok(!js.includes(verb), 'law 6: the page must never ' + verb);
  }
  assert.ok(!js.includes('.send('), 'law 6: no request body writer');
  assert.ok(!js.includes('Math.random'), 'law 1: nothing may invent a number');
  assert.ok(js.includes('global.Observatory = {'), 'the export exists');
  assert.ok(js.includes('visibilitychange'), 'law 7: polling pauses when hidden');
  assert.ok(js.includes('BUCKETS'), 'law 7: one tick per interval bucket');
  // every door the page asks for must be one the router actually serves
  const routes = fs.readFileSync(
    path.join(REPO, 'api', 'routes', 'observatory-routes.js'), 'utf8');
  const asked = [...js.matchAll(/['"](\/api\/observatory\/[a-z]+)/g)].map((m) => m[1]);
  assert.ok(asked.length >= 5, 'the page asks for the capability doors');
  for (const u of new Set(asked)) {
    const handler = u.split('/').pop();
    assert.ok(routes.includes("router.get('/" + handler + "'"),
      'the page fetches a door nobody mounts: ' + u);
  }
});

test('the page binds its vitals, never types them (law 1)', () => {
  const html = fs.readFileSync(PAGE, 'utf8');
  const binds = [...html.matchAll(/data-hivv-stat="([^"]+)"/g)].map((m) => m[1]);
  assert.ok(binds.length >= 8, 'the vitals row binds the stats endpoint');
  for (const need of ['bees.online', 'performance.requests_today',
    'honey.total', 'gateway.uptime_seconds']) {
    assert.ok(binds.includes(need), need + ' must be declared, never typed');
  }
  assert.ok(!html.includes('data-hivv-default="0"'),
    'no data is an em dash; a 0 fallback invents a measurement');
});
