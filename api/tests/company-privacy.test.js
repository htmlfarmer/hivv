// api/tests/company-privacy.test.js — A6.4: THE NETWORK-ISOLATION SUITE.
//
// WHAT THIS PROVES (HIVV_COMPANY_PRIVATE_TODO A6.4 + A4.6 + A4.9 + A2.5)
// ─────────────────────────────────────────────────────────────────────
// A real gateway spawned in COMPANY mode, on this machine, right now:
//   1. NEVER contacts the hive — a counting fake hub on loopback receives
//      ZERO connections even with HIVV_HIVE_JOIN=1 forced (loopback is
//      egress-ALLOWED by design, so the count — not the guard — is the
//      proof that nothing dials);
//   2. never even ATTEMPTS outbound — egress-blocked.log stays empty
//      (the kernel-level twin of this claim is scripts/no-egress-check.sh
//      / the no-egress CI job; this is the per-PR in-process battery);
//   3. hive doors answer 404 {"error":"disabled_in_private_mode"} —
//      including /api/partner/manifest (A4.6: a company instance must not
//      advertise itself as a global-hive participant) and /api/public/status
//      (A4.9: no topology leak — the gate closes it, this pins it);
//   4. kept doors answer: static, posture (/api/privacy/status, egress
//      matrix, company manifest) with edition=company / strict / hive=false;
//   5. bearer auth: no token 401 · wrong token 401 · right token passes;
//   6. NO silent substitution: a chat that cannot be answered must fail
//      honestly — never a cloud/provider hand-off (asserted via the empty
//      egress log + no external URLs in error bodies);
//   7. NO secret material in any response (A2.5: the admin token, key
//      shapes — sk-/ghp_/AKIA/… — never appear);
//   8. and a SECOND, non-private spawn proves the gate is MODE-SCOPED:
//      personal edition keeps its hive doors answering and the partner
//      manifest honestly reports `edition` (A4.6 first half) — hosted
//      behavior unchanged.
//
// Self-contained: spawns its own gateways on free ports with mkdtemp data
// dirs (no live gateway needed — unlike integration.test.js it runs green
// in CI's unit job, which starts no server).

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const net = require('node:net');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const API = path.join(__dirname, '..');
const TOKEN = crypto.randomBytes(32).toString('hex');
const SPAWNS = [];

// ── the fake hive: counts EVERY connection it ever accepts ──────────────────
let hubServer = null;
let hubPort = 0;
let hubConnections = 0;

function startFakeHub() {
  return new Promise((resolve, reject) => {
    hubServer = net.createServer((sock) => {
      hubConnections += 1;
      sock.destroy();
    });
    hubServer.on('error', reject);
    hubServer.listen(0, '127.0.0.1', () => {
      hubPort = hubServer.address().port;
      resolve();
    });
  });
}

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.on('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const p = s.address().port;
      s.close(() => resolve(p));
    });
  });
}

async function spawnGateway(extraEnv) {
  const port = await freePort();
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hivv-company-priv-'));
  const logPath = path.join(dataDir, 'spawn.log');
  const logFd = fs.openSync(logPath, 'w');
  const env = {
    ...process.env,
    HIVV_MODE: 'local',
    HIVV_DB_REQUIRED: '0',
    HIVV_DATA_DIR: dataDir,
    HIVV_NODES_FILE: path.join(dataDir, 'nodes.json'), // hermetic roster (local_install lesson)
    HIVV_HIVE_URL: `http://127.0.0.1:${hubPort}`,      // the counting sink
    HIVV_PORT: String(port),
    NODE_ENV: 'production',
    ...extraEnv,
  };
  // No database env — this suite must run on a box with no Postgres.
  for (const k of ['DB_HOST', 'DB_NAME', 'DB_USER', 'HIVV_DB_PASSWORD', 'DB_PASSWORD']) {
    delete env[k];
  }
  const child = spawn(process.execPath, ['server.js'], {
    cwd: API, env, stdio: ['ignore', logFd, logFd],
  });
  fs.closeSync(logFd);
  const base = `http://127.0.0.1:${port}`;
  const spawnRec = { child, base, dataDir, logPath };
  SPAWNS.push(spawnRec);

  // wait for health — or fail fast with the log tail (a spawn that dies
  // must say WHY, or the suite is just "cannot connect" forever)
  const deadline = Date.now() + 40000;
  for (;;) {
    if (child.exitCode !== null) {
      throw new Error(
        `gateway exited rc=${child.exitCode} during startup:\n` +
        fs.readFileSync(logPath, 'utf8').slice(-2000));
    }
    try {
      const r = await fetch(`${base}/api/health`, { signal: AbortSignal.timeout(2000) });
      if (r.ok) break;
    } catch (_) { /* not up yet */ }
    if (Date.now() > deadline) {
      throw new Error(`gateway never became healthy:\n` +
        fs.readFileSync(logPath, 'utf8').slice(-2000));
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  return spawnRec;
}

async function probe(base, p, opts = {}) {
  const res = await fetch(base + p, {
    signal: AbortSignal.timeout(8000),
    ...opts,
    headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) },
  });
  const text = await res.text();
  RESPONSES.push({ path: p, status: res.status, text });
  return { status: res.status, text };
}
const RESPONSES = [];

let priv = null;    // the company-mode gateway (valid config)
let forced = null;  // company + HIVV_HIVE_JOIN=1 (contradictory — refused)
let pers = null;    // the non-private contrast gateway

before(async () => {
  await startFakeHub();
  // Main spawn: a VALID company config (join unset) so the full posture
  // (ok:true, edition company, strict) is assertable. The forced-join case
  // is its own spawn below — their L2 REJECTS join+strict as a
  // contradiction, and that rejection is itself worth pinning.
  priv = await spawnGateway({
    HIVV_PRIVATE: '1',
    HIVV_ADMIN_TOKEN: TOKEN,
  });
  // A contradictory config: HIVV_HIVE_JOIN=1 + strict/company. Their
  // contract says REFUSE (posture ok:false, error names the conflict) —
  // and even then nothing may dial: isHiveAllowed() is false under
  // company mode regardless of the flag.
  forced = await spawnGateway({
    HIVV_PRIVATE: '1',
    HIVV_ADMIN_TOKEN: TOKEN,
    HIVV_HIVE_JOIN: '1',
  });
  pers = await spawnGateway({
    HIVV_EDITION: 'personal',         // NOT company → the gate must be inert
    HIVV_PRIVATE: '0',                // '0' is falsy — overrides any ambient value
    HIVV_HIVE_JOIN: '0',
  });
});

after(async () => {
  for (const s of SPAWNS) {
    try { s.child.kill('SIGTERM'); } catch (_) { /* already gone */ }
  }
  await new Promise((r) => setTimeout(r, 300));
  if (hubServer) { try { hubServer.close(); } catch (_) { /* closed */ } }
  for (const s of SPAWNS) {
    try { fs.rmSync(s.dataDir, { recursive: true, force: true }); } catch (_) { /* best effort */ }
  }
});

// ── 1·2·3: the company posture, the kept doors, the dropped doors ──────────

test('A6.4: company gateway is healthy and reports company/strict', async () => {
  const h = await probe(priv.base, '/api/health');
  assert.equal(h.status, 200, h.text.slice(0, 300));
  const body = JSON.parse(h.text);
  assert.equal(body.privacy.ok, true, h.text.slice(0, 300));
  assert.equal(body.privacy.edition, 'company');
  assert.equal(body.privacy.privacy_mode, 'strict');
  assert.equal(body.privacy.public_hive, false);
  assert.equal(body.privacy.external_egress, false);
});

test('A6.4: kept doors answer (static + posture + company manifest)', async () => {
  const root = await probe(priv.base, '/');
  assert.equal(root.status, 200, 'static index must serve');
  const docs = await probe(priv.base, '/docs');
  assert.equal(docs.status, 200, 'sendFile page must serve (dot-path fix)');

  const st = await probe(priv.base, '/api/privacy/status');
  assert.equal(st.status, 200, st.text.slice(0, 200));
  const sd = JSON.parse(st.text).data;
  assert.equal(sd.edition, 'company');
  assert.equal(sd.hive, false, 'public hive disabled');
  assert.equal(sd.bind, '127.0.0.1', 'loopback posture');

  const eg = await probe(priv.base, '/api/privacy/egress');
  assert.equal(eg.status, 200, eg.text.slice(0, 200));
  const dests = Object.fromEntries(
    (JSON.parse(eg.text).data.destinations || []).map((d) => [d.class, d]));
  assert.equal(dests.cloud_ai && dests.cloud_ai.allowed, false, 'cloud blocked');
  assert.equal(dests.public_hub && dests.public_hub.allowed, false, 'hub blocked');

  const man = await probe(priv.base, '/api/company/manifest');
  assert.equal(man.status, 200, man.text.slice(0, 200));
  assert.equal(JSON.parse(man.text).data.edition, 'company');
});

test('A6.4: hive doors are 404 disabled_in_private_mode (incl. A4.6 + A4.9)', async () => {
  const dropped = [
    '/api/relay/jobs',          // hive work through this machine
    '/api/hive/leaderboard',
    '/api/keys/donate',         // a company key must never be donated
    '/api/nodes/register',      // no registration, ever
    '/api/ip-info',             // ipapi.co from server.js
    '/api/partner/manifest',    // A4.6: no advertising as a hive participant
    '/api/public/status',       // A4.9: no topology leak — pinned here
    '/api/free/providers',
    '/api/github',
    '/api/bridge/requests',
    // '/api/a2a' removed: A4.8 keeps it (same call as A4.7/MCP) — pinned
    // as ANSWERING in the A4.8 test below, which is the stronger claim.
    '/api/control/nodes',
    '/api/telemetry/overview',
    '/api/route/dial',
    '/api/coding/jobs',
    '/api/proposals',
    // '/mcp' removed from this list: A4.7 decided Q4 — MCP is KEPT on a
    // company install (its own auth + policy.gate, loopback bind). It is
    // pinned as ANSWERING in the A4.7 test below, which is the stronger
    // claim: 404 here would fail that one anyway.
  ];
  for (const p of dropped) {
    const r = await probe(priv.base, p);
    assert.equal(r.status, 404, `${p} → ${r.status} (want 404)`);
    assert.match(r.text, /disabled_in_private_mode/, `${p} body: ${r.text.slice(0, 120)}`);
  }
});

test('A6.4: bearer matrix — no token 401 · wrong 401 · right passes', async () => {
  const body = JSON.stringify({ model: 'x', messages: [] });
  const noTok = await probe(priv.base, '/v1/chat/completions',
    { method: 'POST', body });
  assert.equal(noTok.status, 401, noTok.text.slice(0, 120));
  const wrong = await probe(priv.base, '/v1/chat/completions', {
    method: 'POST', body,
    headers: { Authorization: 'Bearer definitely-wrong' },
  });
  assert.equal(wrong.status, 401, wrong.text.slice(0, 120));
  const right = await probe(priv.base, '/v1/chat/completions', {
    method: 'POST', body,
    headers: { Authorization: `Bearer ${TOKEN}` },
  });
  assert.ok(right.status !== 401 && right.status !== 403,
    `right token must pass auth, got ${right.status}: ${right.text.slice(0, 200)}`);
  // 6. NO silent substitution: a non-2xx answer must be honest — no
  //    external provider may appear in it (the empty egress log below is
  //    the other half of this proof).
  if (right.status >= 400) {
    assert.ok(right.text.length > 0, 'an honest error has a body');
    assert.doesNotMatch(right.text,
      /https?:\/\/(api\.)?openai\.com|anthropic\.com|generativelanguage|gemini/,
      `error body must not name an external provider: ${right.text.slice(0, 300)}`);
  }
});

// ── C7.3: the prefix is a filter, classify() is the exemption ──────────────
// AUTH_EXEMPT matches by PREFIX — and /api/privacy/* also covers
// /api/privacy/audit, a behavioural log of attempted destinations (DATA by
// rule). Prefix-only exemption served it tokenless to anyone who could reach
// the socket. The installer and `hivv company` probe only CONTROL doors;
// those must stay open, and the data door under the same prefix must now
// demand the bearer. (Inert on the public hive — this gate is mode-scoped.)

test('C7.3: exempt prefix, classified path — audit demands the token', async () => {
  for (const p of ['/api/health', '/api/privacy/status',
                   '/api/privacy/egress', '/api/company/manifest']) {
    const r = await probe(priv.base, p);
    assert.equal(r.status, 200,
      `${p} is control-plane — must stay tokenless, got ${r.status}: ${r.text.slice(0, 120)}`);
  }
  const noTok = await probe(priv.base, '/api/privacy/audit');
  assert.equal(noTok.status, 401,
    `audit is DATA — tokenless must be 401, got ${noTok.status}: ${noTok.text.slice(0, 160)}`);
  const withTok = await probe(priv.base, '/api/privacy/audit',
    { headers: { Authorization: `Bearer ${TOKEN}` } });
  assert.equal(withTok.status, 200,
    `kept door + valid bearer must answer: ${withTok.status} ${withTok.text.slice(0, 200)}`);
});


// ── A7.4: strict mode with MALICIOUS outbound attempts ──────────────────────
// A6.4 proves nothing LEAVES (empty egress log, zero hub connections). This
// proves the wall stops a BULLET: we deliberately try to make the gateway
// fetch a cloud URL and assert it is refused AND recorded by the guard.
//
// Its OWN spawn — the "empty egress log" law must keep holding for the main
// box, and attacking that box would make its log non-empty by design.
// The log is a FILE (egress-guard.js) while /api/privacy/audit reads the
// policy layer's memory — two ledgers, so the assertion targets the guard's.
test('A7.4: a malicious outbound attempt is refused and recorded', async () => {
  const atk = await spawnGateway({ HIVV_PRIVATE: '1', HIVV_ADMIN_TOKEN: TOKEN });
  const target = 'https://api.openai.com/v1/models';

  const r = await probe(atk.base, '/api/tools/web_fetch/invoke', {
    method: 'POST',
    body: JSON.stringify({ url: target }),
    headers: { Authorization: `Bearer ${TOKEN}` },
  });
  const body = r.text || '';

  // (a) the attempt must not have FETCHED. A success carrying the target's
  //     payload would mean bytes left this box.
  const looksFetched = r.status < 400
    && /"ok"\s*:\s*true/.test(body)
    && !/block|refus|denied|egress|private|refused/i.test(body);
  assert.ok(!looksFetched,
    'the attempt must not succeed: ' + r.status + ' ' + body.slice(0, 300));

  // (b) the guard must have RECORDED it — an attempt nobody logged is an
  //     attempt we cannot audit, and an unlogged block is indistinguishable
  //     from a quiet network.
  const log = path.join(atk.dataDir, 'logs', 'egress-blocked.log');
  const deadline = Date.now() + 6000;
  let text = '';
  for (;;) {
    try {
      text = fs.readFileSync(log, 'utf8');
      if (text.trim()) break;
    } catch (_e) { /* not written yet */ }
    if (Date.now() >= deadline) break;
    await new Promise((res) => setTimeout(res, 100));
  }
  assert.ok(text.includes('api.openai.com'),
    'the guard must record the attempt in egress-blocked.log — got: '
    + JSON.stringify(text.slice(0, 300)));

  // (c) the log line must be host+reason only: an audit trail that carries
  //     the payload it refused would leak the very thing it blocked.
  for (const line of text.trim().split('\n')) {
    if (!line.trim()) continue;
    assert.ok(!/prompt|messages|authorization/i.test(line),
      'the blocked-attempt log must not carry content: ' + line);
  }
});


// ── A4.7: MCP works on a company-local node (the Q4 decision, proven) ───────
//
// /mcp sat in PRIVATE_DROP for "its tools reference the hive" — which meant a
// company install got 404 on the one protocol local agents use. A4.7 asks for
// MCP against a local-only node with NO hub connectivity.
//
// This is the A9.5 lesson applied: the route list said /mcp was dropped, the
// comment said Q4 might revisit it — neither executes anything. Only a POST
// against a real company gateway proves the door is actually open.
test('A4.7: MCP answers on a company install — not 404', async () => {
  const init = JSON.stringify({
    jsonrpc: '2.0', id: 1, method: 'initialize',
    params: {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'a47-test', version: '0.0.0' },
    },
  });
  const r = await probe(priv.base, '/mcp', {
    method: 'POST',
    body: init,
    headers: {
      'Content-Type': 'application/json',
      'Accept': 'application/json, text/event-stream',
    },
  });
  assert.notEqual(r.status, 404,
    'MCP is dropped on a company install — A4.7 unblocks by keeping it');
  assert.equal(r.status, 200,
    'MCP must answer on a local-only node: ' + r.status + ' ' + r.text.slice(0, 300));
  // stateless per-request: the response is JSON-RPC naming the server
  assert.ok(r.text.includes('serverInfo') || r.text.includes('result'),
    'initialize must return a JSON-RPC result: ' + r.text.slice(0, 300));
});

test('A4.7: the company install still refuses the HIVE doors around MCP', async () => {
  // keeping MCP must not open the hive — the drop list still applies
  for (const p of ['/api/agents', '/api/bridge', '/api/nodes/register']) {
    const r = await probe(priv.base, p);
    assert.equal(r.status, 404, p + ' must stay dropped on a company install');
  }
});


// ── A4.8: A2A works locally, without hivv.org (same call as A4.7) ───────────
//
// /api/a2a sat in PRIVATE_DROP as "agent-to-agent federation" — hive-shaped
// wording for a door whose whole purpose is agents talking to EACH OTHER.
// A4.8 asks for exactly that, minus the hub.
//
// The claim is deliberately narrow: the door ANSWERS. Whether a task then
// succeeds depends on policy.gate, which is the control that should decide
// that — not a route list that 404s the protocol before anyone asks.
test('A4.8: A2A answers on a company install — not 404', async () => {
  const body = JSON.stringify({
    jsonrpc: '2.0', id: 1, method: 'GetAgentCard', params: {},
  });
  // WITHOUT the bearer: the private gate must demand auth (401), never the
  // route-gate's 404. That is the stronger outcome — kept AND protected,
  // rather than the anonymous visitor tier A2A would otherwise offer.
  const anon = await probe(priv.base, '/api/a2a', {
    method: 'POST', body,
    headers: { 'Content-Type': 'application/json' },
  });
  assert.ok(!(anon.status === 404 && anon.text.includes('disabled_in_private_mode')),
    'A2A is dropped on a company install — A4.8 unblocks by keeping it: '
    + anon.status + ' ' + anon.text.slice(0, 200));
  assert.equal(anon.status, 401,
    'a company install must demand the bearer before any task: ' + anon.status);

  // WITH the bearer: it answers the protocol.
  const r = await probe(priv.base, '/api/a2a', {
    method: 'POST', body,
    headers: {
      'Content-Type': 'application/json',
      Authorization: 'Bearer ' + TOKEN,
    },
  });
  assert.ok(r.status === 200 || r.status === 400 || r.status === 405,
    'A2A must answer the JSON-RPC endpoint: ' + r.status + ' ' + r.text.slice(0, 300));
});

test('A4.8: the agent card answers — discovery for the door we keep', async () => {
  const r = await probe(priv.base, '/agent-card.json');
  assert.ok(!(r.status === 404 && r.text.includes('disabled_in_private_mode')),
    'the routed agent card is dropped while its endpoint is kept — '
    + 'a partition that lies about itself: ' + r.status);
  assert.ok(r.status === 200 || r.status === 404,
    'the card must answer or honestly not exist: ' + r.status);
  if (r.status === 200) {
    assert.ok(r.text.includes('name') || r.text.includes('capabilities'),
      'a200 card must describe the agent: ' + r.text.slice(0, 200));
  }
});


// ── A7.6: MCP protocol compatibility, end to end ────────────────────────────
//
// mcp-tool-registration.test.js proves the SERVER registers tools without
// throwing, and interop.test.js proves our client parses a body. Neither
// speaks the PROTOCOL against a live endpoint — the shape an actual MCP
// client sends, and the shape it gets back. That is what "compatibility"
// means, and it is what OpenCode hits first.
const MCP_HEADERS = {
  'Content-Type': 'application/json',
  'Accept': 'application/json, text/event-stream',
};

test('A7.6: MCP initialize -> tools/list round-trip against a live gateway', async () => {
  const init = await probe(priv.base, '/mcp', {
    method: 'POST',
    body: JSON.stringify({
      jsonrpc: '2.0', id: 1, method: 'initialize',
      params: {
        protocolVersion: '2024-11-05',
        capabilities: {},
        clientInfo: { name: 'a76-compat', version: '1.0.0' },
      },
    }),
    headers: MCP_HEADERS,
  });
  assert.equal(init.status, 200, 'initialize must answer: ' + init.text.slice(0, 200));
  const ib = JSON.parse(init.text);
  assert.ok(ib.result && ib.result.serverInfo, 'initialize must return serverInfo');
  assert.equal(ib.result.serverInfo.name, 'hivv');
  assert.ok(ib.result.protocolVersion, 'a negotiated protocol version must come back');

  const list = await probe(priv.base, '/mcp', {
    method: 'POST',
    body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }),
    headers: MCP_HEADERS,
  });
  assert.equal(list.status, 200, 'tools/list must answer: ' + list.text.slice(0, 200));
  const lb = JSON.parse(list.text);
  const tools = (lb.result && lb.result.tools) || [];
  assert.ok(tools.length > 0, 'a gateway with zero tools is not a usable MCP server');
  // every tool must be describable — a client renders from these
  for (const t of tools) {
    assert.ok(t.name, 'every tool names itself');
    assert.ok(t.inputSchema, t.name + ' must carry an inputSchema');
  }
});

test('A7.6: a client that forgets the Accept header gets a SPEC refusal, not a 500', async () => {
  // Streamable HTTP requires the client to accept both json and
  // event-stream. Refusing is correct; the form of the refusal is what
  // matters — a JSON-RPC error a client can surface, never an HTML 500.
  const r = await probe(priv.base, '/mcp', {
    method: 'POST',
    body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/list', params: {} }),
    headers: { 'Content-Type': 'application/json' },
  });
  assert.ok(r.status >= 400 || r.text.includes('error'),
    'a non-conforming request must be refused: ' + r.status);
  assert.ok(r.text.includes('Not Acceptable') || r.text.includes('accept'),
    'the refusal must SAY what the client got wrong: ' + r.text.slice(0, 200));
  assert.ok(!r.text.includes('<html') && r.status !== 500,
    'never an HTML error page or a 500 — a client cannot parse either');
});

// ── A2.5: no secret material in ANY response we collected ──────────────────

test('A2.5: no credential shapes in any response', () => {
  assert.ok(RESPONSES.length >= 10, 'battery ran');
  const all = RESPONSES.map((r) => `${r.path} ${r.text}`).join('\n');
  assert.ok(!all.includes(TOKEN), 'the admin token must never be echoed');
  // PLACEHOLDER values are not credentials — the same law as
  // scan_secrets.py: an ellipsis / xxx run / your_-prefix is a SHAPE.
  // Docs are full of them (api.html ships password": "your_password" and
  // api_key": "sk-proj-..."), and a real secret contains none of them.
  const isPlaceholder = (v) =>
    /\.\.\.|xxx|your[_-]|example|changeme|redacted|placeholder|<[^>]+>/i.test(v);
  const shapes = [
    [/sk-[A-Za-z0-9_-]{20,}/g, 'openai-style'],   // 20+ real chars: sk-proj-... cannot match
    [/ghp_[A-Za-z0-9]{20,}/g, 'github'],
    [/AKIA[0-9A-Z]{16}/g, 'aws'],
    [/xox[baprs]-[A-Za-z0-9-]{10,}/g, 'slack'],
    [/(?:api[_-]?key|secret|password)["']\s*[:=]\s*["']([^"\s]{8,})["']/gi, 'assigned'],
  ];
  for (const [rx, kind] of shapes) {
    for (const m of all.matchAll(rx)) {
      const value = kind === 'assigned' ? m[1] : m[0];
      if (isPlaceholder(value)) continue;   // a doc example, not a leak
      assert.fail(`credential shape leaked (${kind}): ${m[0].slice(0, 60)}`);
    }
  }
});

// ── 2·9: the fake hub heard NOTHING, and nothing even tried to leave ──────

test('A6.4: ZERO connections to the hub + empty egress log (final)', async () => {
  await new Promise((r) => setTimeout(r, 2500)); // let any async dialer fire
  assert.equal(hubConnections, 0,
    `the fake hub received ${hubConnections} connection(s) — something dialed the hive`);
  const egressLog = path.join(priv.dataDir, 'logs', 'egress-blocked.log');
  if (fs.existsSync(egressLog)) {
    const content = fs.readFileSync(egressLog, 'utf8').trim();
    assert.equal(content, '',
      `something ATTEMPTED egress (P5 wants nothing to even try):\n${content}`);
  }
});

// ── the forced-join refusal: their L2 says REFUSE, and refusal dials nothing ─

test('forced HIVV_HIVE_JOIN=1 + strict: posture REFUSES, yet nothing dials', async () => {
  const h = await probe(forced.base, '/api/health');
  assert.equal(h.status, 200, 'the gateway still runs (resolveSafe reports, never crashes)');
  const body = JSON.parse(h.text);
  assert.equal(body.privacy.ok, false, 'the contradictory config must read as FAILED');
  assert.match(body.privacy.error || '', /HIVV_HIVE_JOIN=1 contradicts/,
    'the refusal must NAME the conflict');
  // Despite the flag, nothing may dial: the global hubConnections
  // assertion below covers every spawn; here we pin that the forced
  // spawn itself never even attempted egress either.
  const egressLog = path.join(forced.dataDir, 'logs', 'egress-blocked.log');
  if (fs.existsSync(egressLog)) {
    assert.equal(fs.readFileSync(egressLog, 'utf8').trim(), '',
      'even a refused config must not attempt egress');
  }
});

// ── 8: the gate is MODE-SCOPED — non-private behavior is unchanged ─────────

test('A4.6 contrast: personal edition keeps hive doors + reports edition', async () => {
  const man = await probe(pers.base, '/api/partner/manifest');
  assert.equal(man.status, 200, man.text.slice(0, 200));
  const data = JSON.parse(man.text).data;
  assert.equal(data.edition, 'personal', 'the manifest must describe its edition');
  assert.equal(typeof data.privacy_mode, 'string');
  assert.equal(data.local_first, true);

  // The gate must be INERT outside company mode: these must never answer
  // with the private gate's body. (Status is deliberately NOT asserted —
  // without a database some of these answer 404/500 on their own; the
  // claim under test is "the private gate did not run", nothing more.)
  for (const p of ['/api/relay/jobs', '/api/public/status']) {
    const r = await probe(pers.base, p);
    assert.doesNotMatch(r.text, /disabled_in_private_mode/,
      `${p} answered with the private gate in personal mode`);
  }
});
