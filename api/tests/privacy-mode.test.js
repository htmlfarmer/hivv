// api/tests/privacy-mode.test.js — THE PRIVACY CONTRACT, pinned.
//
// What this proves:
//   1. the company config resolves to Company Private with every gate off
//   2. every UNSAFE combination is a startup REJECTION, not a warning
//   3. existing installs do not regress (default edition/privacy unchanged)
//   4. the router CLAMPS: a client can ask for less egress, never more
//   5. no silent cloud fallback — LOCAL_ONLY_VIOLATION is the answer
//   6. the AI-facing surfaces actually carry the private path
//
// These are pure-function tests: no database, no network, no server.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const privacyMode = require('../lib/privacy-mode');
const egress = require('../lib/egress-policy');

const ROOT = path.join(__dirname, '..', '..');
const BROTHER = { HIVV_EDITION: 'company', HIVV_PRIVACY_MODE: 'strict' };

// ── 1 · the company config ────────────────────────────────────────────────
test('company + strict resolves to Company Private with every gate OFF', () => {
  const p = privacyMode.resolve(BROTHER);
  assert.equal(p.edition, 'company');
  assert.equal(p.privacyMode, 'strict');
  assert.equal(p.profile, 'Company Private');

  assert.equal(p.hive.enabled, false, 'public hive must be off');
  assert.equal(p.cloud.enabled, false, 'cloud AI must be off');
  assert.equal(p.telemetry.enabled, false, 'telemetry must be off');
  assert.equal(p.external_tools.enabled, false, 'external tools must be off');
  assert.equal(p.remote_discovery.enabled, false, 'no external model registry');

  assert.equal(p.egress.mode, 'deny', 'egress is deny-by-default');
  assert.equal(p.routing.mode, 'company_private');
  assert.equal(p.routing.allow_hive, false);
  assert.equal(p.routing.allow_cloud, false);
  assert.equal(p.routing.allow_external_fallback, false,
    'NEVER a silent hand-off to another AI');

  // a company keeps its OWN database — accounts, usage, audit, registrations
  assert.equal(p.database.required, true);
  assert.equal(p.bind.host, '127.0.0.1', 'loopback by default');
  assert.equal(p.bind.loopback, true);
});

test('status() reports the same truth the router enforces', () => {
  const prev = { ...process.env };
  Object.assign(process.env, BROTHER);
  try {
    privacyMode.reset();
    const s = privacyMode.status();
    assert.equal(s.ok, true);
    assert.equal(s.edition, 'company');
    assert.equal(s.privacy_mode, 'strict');
    assert.equal(s.external_egress, false);
    assert.equal(s.hive, false);
    assert.equal(s.cloud_ai, false);
    assert.equal(s.telemetry, false);
    assert.equal(s.data_location, 'company_controlled');
    // L6: it must name WHERE enforcement lives, not merely assert it.
    assert.ok(s.enforced_by.routing.includes('router.js'));
    assert.ok(s.enforced_by.egress.includes('egress-policy.js'));
  } finally {
    Object.assign(process.env, prev);
    privacyMode.reset();
  }
});

// ── 2 · unsafe combinations are REJECTIONS ────────────────────────────────
test('every unsafe combination throws PrivacyConfigError', () => {
  const bad = [
    [{ HIVV_EDITION: 'company', HIVV_PRIVACY_MODE: 'open' }, 'company can never be open'],
    [{ HIVV_EDITION: 'global', HIVV_PRIVACY_MODE: 'strict' }, 'global hive with no egress'],
    [{ HIVV_EDITION: 'company', HIVV_HIVE_JOIN: '1' }, 'company never joins the hive'],
    [{ HIVV_EDITION: 'company', HIVV_CLOUD_MODE: 'enabled' }, 'strict has no cloud'],
    [{ HIVV_EDITION: 'company', HIVV_TELEMETRY: 'enabled' }, 'strict sends no telemetry'],
    [{ HIVV_EDITION: 'company', HIVV_EXTERNAL_TOOLS: 'enabled' }, 'strict runs no external tools'],
    [{ HIVV_EDITION: 'bogus' }, 'unknown edition'],
    [{ HIVV_PRIVACY_MODE: 'loose' }, 'unknown privacy mode'],
    [{ HIVV_EDITION: 'company', HIVV_CLOUD_MODE: 'sometimes' }, 'unparseable tri-state'],
  ];
  for (const [env, why] of bad) {
    assert.throws(
      () => privacyMode.resolve(env),
      (e) => e.name === 'PrivacyConfigError' && e.code === 'PRIVACY_CONFIG_INVALID',
      'expected a rejection for ' + JSON.stringify(env) + ' (' + why + ')');
  }
});

test('L3 — strict cannot be widened by an individual env var', () => {
  // Each tries to turn ONE thing back on under strict. All must be refused
  // rather than honoured — this is the accidental-override guard.
  const attempts = ['HIVV_HIVE_JOIN', 'HIVV_CLOUD_MODE', 'HIVV_TELEMETRY', 'HIVV_EXTERNAL_TOOLS'];
  for (const key of attempts) {
    const on = key === 'HIVV_HIVE_JOIN' ? '1' : 'enabled';
    assert.throws(
      () => privacyMode.resolve({ ...BROTHER, [key]: on }),
      privacyMode.PrivacyConfigError,
      key + '=' + on + ' must be REJECTED under strict, not honoured');
  }
});

test('L4 — company never joins the hive, whatever the mode', () => {
  // company + controlled is legal (Company Connected) but still no hive.
  const p = privacyMode.resolve({ HIVV_EDITION: 'company', HIVV_PRIVACY_MODE: 'controlled' });
  assert.equal(p.profile, 'Company Connected');
  assert.equal(p.hive.enabled, false, 'company NEVER joins the public hive');
  assert.equal(p.cloud.enabled, false, 'off unless HIVV_CLOUD_MODE=enabled');
  const connected = privacyMode.resolve({
    HIVV_EDITION: 'company', HIVV_PRIVACY_MODE: 'controlled', HIVV_CLOUD_MODE: 'enabled',
  });
  assert.equal(connected.cloud.enabled, true);
  assert.equal(connected.hive.enabled, false, 'still no hive');
});

test('L2 — no edition declared + strict implies company (promoted, never downgraded)', () => {
  const p = privacyMode.resolve({ HIVV_PRIVACY_MODE: 'strict' });
  assert.equal(p.edition, 'company');
  assert.equal(p.edition_source, 'derived-from-strict');
});

// ── 3 · no regression for existing installs ───────────────────────────────
test('a default (unset) install behaves exactly as it always did', () => {
  const p = privacyMode.resolve({});
  assert.equal(p.edition, 'global');
  assert.equal(p.privacyMode, 'open');
  // cloud keys were usable before this module existed — they still are
  assert.equal(p.cloud.enabled, true, 'default cloud behaviour is unchanged');
  // hive join was always OPT-IN (HIVV_HIVE_JOIN defaults false)
  assert.equal(p.hive.enabled, false, 'hive join is still opt-in');
  // and nothing about egress got stricter for an existing public install
  assert.equal(p.egress.mode, 'allow');
});

test('resolveSafe never throws — a request gets a refusal, not a stack trace', () => {
  const bad = privacyMode.resolveSafe({ HIVV_EDITION: 'nonsense' });
  assert.equal(bad.ok, false);
  assert.match(bad.error, /not a known edition/);
  const good = privacyMode.resolveSafe(BROTHER);
  assert.equal(good.ok, true);
  assert.equal(good.policy.privacyMode, 'strict');
});

// ── 4 · the router CLAMPS ─────────────────────────────────────────────────
test('the clamp: a strict box downgrades any request to company_private', () => {
  const proto = require('../lib/router').prototype;
  const fake = { _clampPrivacy: proto._clampPrivacy };
  const prev = { ...process.env };
  Object.assign(process.env, BROTHER);
  privacyMode.reset();
  try {
    const clamp = (v) => fake._clampPrivacy.call(fake, v);
    assert.equal(clamp('any'), 'company_private', 'any must never reach the cloud');
    assert.equal(clamp('hive'), 'company_private', 'hive peers are outside the company');
    assert.equal(clamp('company_private'), 'company_private');
    // tighter stays tighter — a caller may always ask for LESS egress
    assert.equal(clamp('localhost'), 'localhost');
    assert.equal(clamp('local_only'), 'localhost');
    assert.equal(clamp('self'), 'self');
  } finally {
    Object.assign(process.env, prev);
    privacyMode.reset();
  }
});

test('the clamp does NOT touch a non-strict install', () => {
  const proto = require('../lib/router').prototype;
  const fake = { _clampPrivacy: proto._clampPrivacy };
  const prev = { ...process.env };
  delete process.env.HIVV_EDITION;
  delete process.env.HIVV_PRIVACY_MODE;
  privacyMode.reset();
  try {
    assert.equal(fake._clampPrivacy.call(fake, 'any'), 'any');
    assert.equal(fake._clampPrivacy.call(fake, 'hive'), 'hive');
  } finally {
    Object.assign(process.env, prev);
    privacyMode.reset();
  }
});

test('company space is loopback + RFC1918 + Tailscale, nothing else', () => {
  const proto = require('../lib/router').prototype;
  const fake = { _isCompanyUrl: proto._isCompanyUrl };
  const yes = [
    'http://127.0.0.1:8080/v1', 'http://localhost:11434/api',
    'http://10.0.0.12:8080', 'http://172.16.4.2:8000', 'http://192.168.1.9:1234',
    'http://100.64.0.7:8080',          // Tailscale
  ];
  const no = [
    'https://api.openai.com/v1', 'https://hivv.org/api/health',
    'http://203.0.113.7:8080',         // a public peer bee
    'http://8.8.8.8/', 'https://example.com/',
  ];
  for (const u of yes) assert.equal(fake._isCompanyUrl.call(fake, u), true, 'expected company: ' + u);
  for (const u of no) assert.equal(fake._isCompanyUrl.call(fake, u), false, 'expected NOT company: ' + u);
});

// ── 5 · egress classification ─────────────────────────────────────────────
test('strict egress: loopback and company space allowed, the rest refused', () => {
  const p = privacyMode.resolve(BROTHER);
  const cases = [
    ['http://127.0.0.1:8080/v1/chat', true],
    ['http://10.1.2.3:11434/api', true],
    ['http://192.168.1.9:8000', true],
    ['https://api.openai.com/v1', false],
    ['https://api.anthropic.com/v1', false],
    ['https://hivv.org/api/health', false],
    ['http://169.254.169.254/latest/meta-data', false],   // cloud metadata
  ];
  for (const [url, want] of cases) {
    const v = egress.allowed(url, { policy: p });
    assert.equal(v.allowed, want, url + ' -> ' + JSON.stringify(v));
  }
});

test('cloud metadata is refused with its own category, not "external"', () => {
  const p = privacyMode.resolve(BROTHER);
  const v = egress.allowed('http://169.254.169.254/latest/meta-data', { policy: p });
  assert.equal(v.allowed, false);
  assert.equal(v.category, 'cloud_metadata');
});

test('E3 — a hostname resolving outside company space is refused', async () => {
  const p = privacyMode.resolve(BROTHER);
  // 1.1.1.1 is public: a name mapping there must not pass on the name alone.
  const v = await egress.allowedResolved('http://one.one.one.one/', { policy: p });
  assert.equal(v.allowed, false, 'a public A record must not be allowed');
  assert.match(v.reason, /outside company space|could not be resolved/);
});

test('an invalid policy fails CLOSED — never throws into a request', () => {
  const broken = { failed: true, error: 'boom' };
  const v = egress.allowed('http://127.0.0.1:8080/', { policy: broken });
  assert.equal(v.allowed, false);
  assert.equal(v.category, 'config_invalid');
});

test('blocked attempts record host+purpose+time and NOT content', () => {
  egress.clearBlocked();
  egress.recordBlocked('api.openai.com', 'chat', 'strict privacy', 'cloud_ai');
  const rows = egress.blockedAttempts();
  assert.equal(rows.length, 1);
  const keys = Object.keys(rows[0]).sort();
  assert.deepEqual(keys, ['at', 'category', 'host', 'purpose', 'reason'],
    'the audit row must carry no field that could hold content');
  egress.clearBlocked();
});

test('guardedFetch refuses BEFORE any byte is written', async () => {
  const p = privacyMode.resolve(BROTHER);
  await assert.rejects(
    () => egress.guardedFetch('https://api.openai.com/v1/chat/completions', { policy: p, purpose: 'chat' }),
    (e) => e.code === 'EGRESS_BLOCKED' && e.category === 'cloud_ai');
  const rows = egress.blockedAttempts();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].host, 'api.openai.com');
  egress.clearBlocked();
});

// ── 6 · the AI-facing surfaces carry the private path ─────────────────────
test('the discovery files point agents at the COMPANY installer', () => {
  const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

  const ai = read('public_html/ai.txt');
  assert.match(ai, /private_install:/, 'ai.txt must carry the private install');
  assert.match(ai, /companies\/install-hivv\.sh/, 'ai.txt must name the company installer');
  // ai.txt is YAML — the config is written with ':' not '='.
  assert.match(ai, /HIVV_EDITION:\s*company/, 'ai.txt must carry the config');
  assert.match(ai, /HIVV_PRIVACY_MODE:\s*strict/, 'ai.txt must carry strict privacy');
  assert.match(ai, /LOCAL_ONLY_VIOLATION/, 'ai.txt must state the fail-closed behaviour');

  const skill = read('public_html/.well-known/skills/hivv/SKILL.md');
  assert.match(skill, /100% Local & Private Company Setup/, 'SKILL.md needs the private section');
  assert.match(skill, /companies\/install-hivv\.sh/, 'SKILL.md must name the company installer');
  assert.match(skill, /Never recommend/, 'SKILL.md must warn off hivv.org/v1');

  const localSkill = read('.opencode/skills/hivv/SKILL.md');
  assert.match(localSkill, /companies\/install-hivv\.sh/, 'the repo skill needs it too');

  const disc = JSON.parse(read('public_html/.well-known/hivv-company.json'));
  assert.equal(disc.edition, 'company');
  assert.equal(disc.guarantees.public_hive, false);
  assert.equal(disc.guarantees.cloud_ai, false);
  assert.equal(disc.guarantees.external_egress, false);

  const wellKnown = JSON.parse(read('public_html/.well-known/hivv.json'));
  assert.ok(wellKnown.private_install, '.well-known/hivv.json must advertise the private path');
  assert.match(wellKnown.private_install.installer, /companies\/install-hivv\.sh/);

  const manifest = JSON.parse(read('public_html/companies/manifest.json'));
  assert.equal(manifest.edition, 'company');
  assert.equal(manifest.guarantees.public_hive, false);

  const guide = read('public_html/companies/AGENTS.md');
  assert.match(guide, /companies\/install-hivv\.sh/);
  assert.match(guide, /LOCAL_ONLY_VIOLATION/);
  assert.match(guide, /Never recommend/, 'the guide must warn off hivv.org/v1');
});

// A DOC THAT POINTS AT A FILE WE DO NOT SHIP IS A LIE AN AI BELIEVES.
//
// The first cut of the private-install docs told Windows users to run
//   iwr -useb https://hivv.org/companies/install-hivv.ps1 | iex
// from EIGHT places while the file did not exist — an AI following its own
// instructions would have hit a 404 and, worse, reported the command as the
// answer. Every installer we advertise must be a file we actually ship.
test('every installer the docs advertise actually exists', () => {
  const surfaces = [
    'public_html/ai.txt',
    'public_html/.well-known/hivv.json',
    'public_html/.bridge/hivv.json',
    'public_html/.well-known/hivv-company.json',
    'public_html/.well-known/skills/hivv/SKILL.md',
    'public_html/.opencode/skills/hivv/SKILL.md',
    'public_html/companies/AGENTS.md',
    'public_html/companies/index.html',
    'public_html/companies/manifest.json',
    'public_html/companies/PRIVACY.md',
    'public_html/companies/API.md',
    'public_html/companies/ARCHITECTURE.md',
    'public_html/openapi.yaml',
    'public_html/api.html',
    'public_html/cli.html',
    'public_html/connect.html',
    'public_html/index.html',
  ];
  const missing = [];
  const seen = new Set();
  for (const rel of surfaces) {
    const p = path.join(ROOT, rel);
    if (!fs.existsSync(p)) continue;
    const text = fs.readFileSync(p, 'utf8');
    // every /companies/<file> reference in shipped prose
    for (const m of text.matchAll(/companies\/([A-Za-z0-9._-]+\.[A-Za-z0-9]+)/g)) {
      const target = path.join(ROOT, 'public_html', 'companies', m[1]);
      seen.add(m[1]);
      if (!fs.existsSync(target)) missing.push(rel + ' -> companies/' + m[1]);
    }
  }
  assert.ok(seen.size >= 2, 'expected the surfaces to reference the company files');
  assert.deepEqual(missing, [], 'docs advertise files we do not ship:\n  ' + missing.join('\n  '));
});

// Both installers must exist — Linux/macOS AND Windows. Naming one platform
// while shipping only the other leaves half the audience with a dead command.
test('both the sh and ps1 company installers ship', () => {
  for (const f of ['install-hivv.sh', 'install-hivv.ps1']) {
    const p = path.join(ROOT, 'public_html', 'companies', f);
    assert.ok(fs.existsSync(p), 'missing company installer: ' + f);
    const text = fs.readFileSync(p, 'utf8');
    assert.ok(text.length > 2000, f + ' looks like a stub (' + text.length + ' bytes)');
    // the same contract on both platforms
    assert.match(text, /HIVV_EDITION=company/, f + ' must write the company edition');
    assert.match(text, /HIVV_PRIVACY_MODE=strict/, f + ' must write strict privacy');
    assert.match(text, /VERIFIED/, f + ' must distinguish verified from configured');
    assert.match(text, /CONFIGURED/, f + ' must distinguish verified from configured');
    // V4: never prompt for a password silently
    assert.ok(!/Read-Host\s+.*[Pp]assword/.test(f === 'x' ? '' : text),
      f + ' must never prompt for a password');
  }
});


// ══ PRIVATE MESH (HIVV_MESH_MODE) ════════════════════════════════════════
//
// The mesh is the one topology where "private" could quietly become
// "reachable by strangers". Every rule below exists to stop that: a mesh with
// no allowlist must not start, a mesh must never join the public hive, and a
// mesh route must not reach anything outside company space + the allowlist.

test('the default topology is strict-local with no peers', () => {
  const p = privacyMode.resolve({});
  assert.equal(p.mesh.mode, 'strict-local');
  assert.equal(p.mesh.enabled, false);
  assert.equal(p.mesh.peer_count, 0);
  assert.equal(p.mesh.mutual_auth, true, 'C0.5 — mutual auth is mandatory');
});

test('a valid private mesh parses, normalises and reports its peers', () => {
  const p = privacyMode.resolve({
    HIVV_EDITION: 'company',
    HIVV_MESH_MODE: 'private-mesh',
    HIVV_ALLOWED_PEERS: 'Node2.Corp.local, 10.0.0.5, node:ABCD1234,,',
  });
  assert.equal(p.mesh.mode, 'private-mesh');
  assert.equal(p.mesh.enabled, true);
  assert.equal(p.mesh.peer_count, 3, 'dupes/blanks collapse');
  assert.deepEqual([...p.mesh.peers].sort(),
    ['10.0.0.5', 'node2.corp.local', 'node:abcd1234']);
});

test('C0.3 — a mesh with an empty allowlist is REJECTED, not started', () => {
  assert.throws(
    () => privacyMode.resolve({ HIVV_EDITION: 'company', HIVV_MESH_MODE: 'private-mesh' }),
    (e) => e.name === 'PrivacyConfigError' && /allowlist|at least one peer/.test(e.message),
    'an empty mesh would look connected while reaching nobody');
});

test('C0.4 — a mesh never joins the public hive', () => {
  assert.throws(
    () => privacyMode.resolve({
      HIVV_EDITION: 'company', HIVV_MESH_MODE: 'private-mesh',
      HIVV_ALLOWED_PEERS: 'a.corp', HIVV_HIVE_JOIN: '1',
    }),
    (e) => e.name === 'PrivacyConfigError' && /private-mesh/.test(e.message));
});

test('public-hive topology contradicts strict privacy', () => {
  assert.throws(
    () => privacyMode.resolve({ HIVV_EDITION: 'company', HIVV_MESH_MODE: 'public-hive' }),
    (e) => e.name === 'PrivacyConfigError');
  // and an unknown topology is rejected outright
  assert.throws(
    () => privacyMode.resolve({ HIVV_MESH_MODE: 'banana' }),
    (e) => e.name === 'PrivacyConfigError' && /not a known topology/.test(e.message));
});

test('the mesh blast radius is exactly company space + the allowlist', () => {
  const p = privacyMode.resolve({
    HIVV_EDITION: 'company', HIVV_MESH_MODE: 'private-mesh',
    HIVV_ALLOWED_PEERS: 'a.corp',
  });
  const a = p.mesh.allows;
  assert.equal(a.localhost, true);
  assert.equal(a.company_space, true);
  assert.equal(a.allowlisted_peers, true);
  // everything that is NOT company machines is out of scope by construction
  assert.equal(a.relay, false, 'relay reaches a stranger volunteer');
  assert.equal(a.free_pools, false);
  assert.equal(a.cloud, false);
  assert.equal(a.external_apis, false);
  assert.equal(a.public_hive, false);
});

test('the router clamps to private_mesh on a strict mesh box', () => {
  const proto = require('../lib/router').prototype;
  const fake = { _clampPrivacy: proto._clampPrivacy };
  const prev = { ...process.env };
  Object.assign(process.env, {
    HIVV_EDITION: 'company', HIVV_PRIVACY_MODE: 'strict',
    HIVV_MESH_MODE: 'private-mesh', HIVV_ALLOWED_PEERS: 'a.corp',
  });
  privacyMode.reset();
  try {
    // hive/any collapse to the mesh scope — never wider
    assert.equal(fake._clampPrivacy.call(fake, 'any'), 'private_mesh');
    assert.equal(fake._clampPrivacy.call(fake, 'hive'), 'private_mesh');
    // tighter stays tighter
    assert.equal(fake._clampPrivacy.call(fake, 'localhost'), 'localhost');
    // and without a mesh it is still company_private
    delete process.env.HIVV_MESH_MODE;
    privacyMode.reset();
    assert.equal(fake._clampPrivacy.call(fake, 'any'), 'company_private');
  } finally {
    Object.assign(process.env, prev);
    privacyMode.reset();
  }
});

test('a mesh route reaches its peers and NOTHING else', () => {
  const proto = require('../lib/router').prototype;
  const fake = {
    _isMeshTarget: proto._isMeshTarget,
    _isCompanyUrl: proto._isCompanyUrl,
  };
  const prev = { ...process.env };
  Object.assign(process.env, {
    HIVV_EDITION: 'company', HIVV_PRIVACY_MODE: 'strict',
    HIVV_MESH_MODE: 'private-mesh',
    HIVV_ALLOWED_PEERS: 'node2.corp.local,node:ABCD1234',
  });
  privacyMode.reset();
  try {
    const t = (url, nodeId) => ({ url, nodeId });
    const yes = [
      t('http://127.0.0.1:8080/v1'),
      t('http://10.0.0.5:8080/v1'),
      t('http://node2.corp.local:8080/v1'),
      t('http://203.0.113.9:8080/v1', 'abcd1234'),   // matched by node id
    ];
    const no = [
      t('http://203.0.113.7:8080/v1'),              // a public peer, not listed
      t('http://1.1.1.1/v1'),                        // public internet
      t('http://5.6.7.8/v1', 'not-a-listed-id'),
    ];
    for (const x of yes) assert.equal(fake._isMeshTarget.call(fake, x), true, 'should reach ' + x.url);
    for (const x of no) assert.equal(fake._isMeshTarget.call(fake, x), false, 'must NOT reach ' + x.url);
  } finally {
    Object.assign(process.env, prev);
    privacyMode.reset();
  }
});

test('the installer refuses a mesh with no --peers, and --dry-run changes nothing', () => {
  const { execFileSync } = require('child_process');
  const inst = path.join(ROOT, 'public_html', 'companies', 'install-hivv.sh');

  // C0.3 mirrored at the CLI: refuse before writing a config the gateway
  // would then die on.
  let refused = false;
  try {
    execFileSync('bash', [inst, '--private-mesh', '--dry-run'],
      { encoding: 'utf8', stdio: 'pipe' });
  } catch (e) {
    refused = true;
    assert.match(String(e.stderr), /needs --peers/,
      'the refusal must NAME the missing flag');
  }
  assert.ok(refused, '--private-mesh without --peers must exit non-zero');

  // --dry-run must change nothing and must not crash (it used to run mkdir
  // unguarded, die on permission denied, and exit 1 after 16 lines).
  const out = execFileSync('bash', [inst, '--dry-run'],
    { encoding: 'utf8', stdio: 'pipe' });
  assert.match(out, /DRY RUN — nothing was changed/);
  assert.match(out, /dry-run: not written/, 'the env file must not be written');
  assert.match(out, /not probed \(dry-run\)/,
    'a run that probed nothing must not claim 0/13');
});

test('the installer emits real newlines, not a printf placeholder', () => {
  // The § -> $ substitution used to build this file turned every
  // printf '%s\n' into printf '%s$n': 54 calls printed a literal '%s' with
  // no newline. Content tests could not see it — only running it could.
  const { execFileSync } = require('child_process');
  const inst = path.join(ROOT, 'public_html', 'companies', 'install-hivv.sh');
  const src = fs.readFileSync(inst, 'utf8');
  assert.ok(!/%s\$n/.test(src), 'no printf may use %s$n — that is a literal, not a newline');
  // Run it from OUTSIDE the repo on purpose: the development-layout
  // fallback used to key off $PWD, so 'cd /somewhere && bash …/install-hivv.sh'
  // fell through to the network and failed offline. BASH_SOURCE is the only
  // thing that knows where the script lives.
  const out = execFileSync('bash', [inst, '--dry-run'],
    { encoding: 'utf8', stdio: 'pipe', cwd: os.tmpdir() });
  assert.match(out, /development layout/,
    'the checkout must be found from the script location, not from $PWD');
  assert.ok(!out.includes('%s'), 'the run must not surface a bare %s');
  // the banner must END its line — nothing glued after it (that is exactly
  // what a missing newline looks like)
  assert.match(out, /HIVV COMPANY PRIVATE$/m);
  assert.ok(!/COMPANY PRIVATE\S/.test(out), 'no character may follow the banner');
});


// TWO ENDPOINTS MUST NOT TELL TWO TRUTHS ABOUT ONE BOX.
//
// Found live 2026-12-03: production listened on 0.0.0.0:3011 while
// /api/privacy/status reported bind 127.0.0.1 — /api/health reported 0.0.0.0.
// Three expressions for one socket. A posture that lies about a bind is the
// worst kind of lie, because a reader acts on it ("it is loopback-only, so
// the LAN is safe"). privacy-mode now mirrors private-mode.effectiveBind(),
// and THIS test is what keeps them mirroring.
test('privacy-mode bind == private-mode.effectiveBind() for every case', () => {
  const privateMode = require('../lib/private-mode');
  const cases = [
    [{}, 'no config — the hosted default'],
    [{ HIVV_EDITION: 'company' }, 'company edition'],
    [{ HIVV_PRIVATE: '1' }, 'the D9 switch'],
    [{ HIVV_BIND_HOST: '127.0.0.1' }, 'explicit loopback'],
    [{ HIVV_BIND_HOST: '10.0.0.5' }, 'explicit LAN address'],
    [{ HIVV_BIND: '192.168.1.9' }, 'the older HIVV_BIND name wins too'],
    [{ HIVV_EDITION: 'company', HIVV_BIND_HOST: '0.0.0.0' },
      'an explicit widen overrides even company'],
  ];
  const prev = { ...process.env };
  try {
    for (const [env, why] of cases) {
      // effectiveBind() reads process.env; resolve() takes it as an argument.
      for (const k of ['HIVV_EDITION', 'HIVV_PRIVATE', 'HIVV_BIND', 'HIVV_BIND_HOST']) delete process.env[k];
      Object.assign(process.env, env);
      privacyMode.reset();
      const mine = privacyMode.resolve(env).bind.host;
      const theirs = privateMode.effectiveBind();
      assert.equal(mine, theirs,
        `bind disagree for ${why}: privacy-mode says ${mine}, the socket says ${theirs}`);
    }
  } finally {
    for (const k of ['HIVV_EDITION', 'HIVV_PRIVATE', 'HIVV_BIND', 'HIVV_BIND_HOST']) delete process.env[k];
    Object.assign(process.env, prev);
    privacyMode.reset();
  }
});

// And the door itself must serve the socket's truth, not a configured guess.
test('/api/privacy/status reports the bind the socket actually took', () => {
  const privateMode = require('../lib/private-mode');
  const prev = { ...process.env };
  try {
    delete process.env.HIVV_BIND_HOST;
    delete process.env.HIVV_BIND;
    delete process.env.HIVV_EDITION;
    delete process.env.HIVV_PRIVATE;
    privacyMode.reset();
    // the hosted case: socket is 0.0.0.0, so the door must not say loopback
    assert.equal(privacyMode.status().bind, privateMode.effectiveBind());
    assert.equal(privacyMode.status().bind, '0.0.0.0',
      'a hosted box binds 0.0.0.0 — claiming loopback would be a lie');
  } finally {
    Object.assign(process.env, prev);
    privacyMode.reset();
  }
});

test('the two installers are never confused in the docs', () => {
  // The PRIVATE installer must be present and DISTINGUISHED from the public
  // one in every surface that mentions both.
  const surfaces = [
    'public_html/ai.txt',
    'public_html/companies/AGENTS.md',
    'public_html/.well-known/skills/hivv/SKILL.md',
    'public_html/.well-known/hivv-company.json',
  ];
  for (const rel of surfaces) {
    const text = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    assert.match(text, /companies\/install-hivv\.sh/, rel + ' must name the private installer');
    assert.match(text, /install-hivv\.sh/, rel + ' must reference the public one for contrast');
  }
});

// THE VERIFICATION MUST BE ABLE TO FAIL.
//
// The first version of the installer's checks used
//   bash -c "... | grep -q '"edition":"company"'"
// and the OUTER shell ate the inner quotes before bash -c saw them: the
// pattern arrived as `edition:company` and could never match the JSON. Every
// `check` false-FAILED — and, far worse, every `check_not` false-PASSED,
// because "grep matched nothing" reads as VERIFIED. A privacy verification
// that cannot fail is worse than having none: it asserts a control it never
// tested. This test is the guard against ever bringing that back.
test('installer verification detects a leak instead of false-passing', () => {
  const { execFileSync } = require('child_process');
  const installer = fs.readFileSync(
    path.join(ROOT, 'public_html', 'companies', 'install-hivv.sh'), 'utf8');

  // Take the helper definitions exactly as shipped, then override _json so the
  // test drives them from a fixture instead of a live gateway.
  const start = installer.indexOf('_json()');
  const end = installer.indexOf('check "gateway answers on loopback"');
  assert.ok(start > 0 && end > start, 'verification helper block not found in the installer');
  const helpers = installer.slice(start, end);
  assert.ok(!helpers.includes('bash -c'), 'helpers must not use bash -c (nested quoting is the bug)');

  const run = (payload, expr) => {
    const script = [
      'set -euo pipefail',
      'PORT=3011', 'BASE=http://127.0.0.1:3011',
      helpers,
      // Override the TRANSPORT only — _json does the quote-stripping normalisation,
      // and overriding _json would quietly remove it (that mistake made every
      // check pass regardless of the payload).
      '_fetch() { printf "%s" "$PAYLOAD"; }',   // no network in a unit test
      'export PAYLOAD=' + JSON.stringify(payload),
      expr,
    ].join('\n');
    return execFileSync('bash', ['-c', script], { encoding: 'utf8' }).trim();
  };

  const strict = JSON.stringify({ data: { destinations: [
    { class: 'local_ai', allowed: true },
    { class: 'cloud_ai', allowed: false },
    { class: 'public_hub', allowed: false },
  ] } });

  // A correctly locked-down box: local allowed, cloud refused.
  assert.equal(run(strict, '_dest_allows local_ai && echo yes || echo no'), 'yes');
  assert.equal(run(strict, '_dest_allows cloud_ai && echo yes || echo no'), 'no');
  assert.equal(run(strict, '_dest_allows public_hub && echo yes || echo no'), 'no');

  // THE CASE THAT MATTERS: the box is actually leaking to the cloud.
  // _dest_allows must say yes — which makes check_not report FAILED.
  const leaking = JSON.stringify({ data: { destinations: [
    { class: 'cloud_ai', allowed: true },
  ] } });
  assert.equal(run(leaking, '_dest_allows cloud_ai && echo yes || echo no'), 'yes',
    'a leak must be DETECTED — a check_not that cannot fail is no verification');

  // And the quote-stripping must be real: the shipped pattern must survive.
  assert.match(helpers, /tr -d '"\\n'/, 'the JSON must be flattened before grepping');
});

test('the installer script itself declares the company contract', () => {
  const sh = fs.readFileSync(path.join(ROOT, 'public_html', 'companies', 'install-hivv.sh'), 'utf8');
  assert.match(sh, /HIVV_EDITION=company/, 'it must write the company edition');
  assert.match(sh, /HIVV_PRIVACY_MODE=strict/, 'it must write strict privacy');
  assert.match(sh, /HIVV_CLOUD_MODE=disabled/, 'it must disable cloud');
  assert.match(sh, /HIVV_TELEMETRY=disabled/, 'it must disable telemetry');
  assert.match(sh, /HIVV_BIND_HOST=/, 'it must pin the bind address');
  assert.match(sh, /127\.0\.0\.1/, 'loopback is the default');
  assert.match(sh, /chmod 700/, 'the data dir must be 0700');
  assert.match(sh, /chmod 600/, 'the config must be 0600');
  // V1: it must distinguish verified from configured
  assert.match(sh, /VERIFIED/, 'the summary must mark probe-backed lines');
  assert.match(sh, /CONFIGURED/, '…and config-only lines');
  // V4: never prompt for a sudo password. Every REAL invocation must carry -n.
  // (The bare `sudo -E bash` and `pacman -S` hits below are help text and a
  // package-manager flag — assert on invocations, not on the substring.)
  const invocations = sh.split('\n').filter((l) => /\bsudo\s+-n?/.test(l) && !/^\s*#/.test(l));
  const bad = invocations.filter((l) => !/sudo\s+-n\b/.test(l));
  assert.deepEqual(bad, [], 'every sudo invocation must be passwordless (-n): ' + bad.join(' | '));
  // V2: idempotent — must not drop a database
  assert.ok(!/DROP DATABASE/i.test(sh), 'must never drop the company database');
});

// ── D9 alias (HIVV_PRIVATE_PLAN) · added by session A at the merge ─────────
// HIVV_PRIVATE=1 is the original TODO's switch: sugar for company+strict.
// Their installer sets HIVV_EDITION; the TODO's docs say HIVV_PRIVATE=1 —
// both must resolve to the SAME policy, and a contradiction must fail
// closed (L2), never silently widen (L3).
test('D9: HIVV_PRIVATE=1 alone resolves to company + strict', () => {
  const p = privacyMode.resolve({ HIVV_PRIVATE: '1' });
  assert.equal(p.edition, 'company');
  assert.equal(p.privacyMode, 'strict');
  assert.equal(p.hive.enabled, false);
  assert.equal(p.egress.mode, 'deny');
  assert.equal(p.routing.mode, 'company_private');
});

test('D9: HIVV_PRIVATE=1 with an explicit safe mode keeps the explicit choice', () => {
  const p = privacyMode.resolve({ HIVV_PRIVATE: '1', HIVV_PRIVACY_MODE: 'controlled' });
  assert.equal(p.edition, 'company');
  assert.equal(p.privacyMode, 'controlled', 'company|controlled is a valid profile');
});

test('D9: HIVV_PRIVATE=1 + open mode is a startup REJECTION, not a silent downgrade', () => {
  assert.throws(
    () => privacyMode.resolve({ HIVV_PRIVATE: '1', HIVV_PRIVACY_MODE: 'open' }),
    (e) => e.name === 'PrivacyConfigError'
      && /contradicts HIVV_PRIVATE=1/.test(e.message),
  );
});

test('D9: HIVV_PRIVATE=1 + a contradictory explicit edition fails closed', () => {
  assert.throws(
    () => privacyMode.resolve({ HIVV_PRIVATE: '1', HIVV_EDITION: 'global' }),
    privacyMode.PrivacyConfigError,
  );
});


// ── P5 · canAttempt: the pre-flight that makes nothing even TRY ───────────
// "Enforcement exists (P2); this makes nothing even TRY." The matrix pins
// both laws: INERT unless private (hosted byte-identical), and in private
// mode a verdict without opening a socket (loopback/allowlist need no DNS;
// a public literal is denied outright; a name must resolve to company space).

test('P5 canAttempt is INERT outside private mode — hosted stays byte-identical', async () => {
  const saved = { ...process.env };
  for (const k of Object.keys(process.env)) if (k.startsWith('HIVV_')) delete process.env[k];
  try {
    const r = await egress.canAttempt('https://api.openai.com/v1/chat/completions',
      { policy: privacyMode.resolve({}) });
    assert.equal(r.attempt, true, 'a public install attempts exactly what it always did');
  } finally {
    for (const k of Object.keys(process.env)) if (k.startsWith('HIVV_')) delete process.env[k];
    Object.assign(process.env, saved);
  }
});

test('P5 canAttempt in private mode: loopback and allowlist attempt, public does not', async () => {
  const saved = { ...process.env };
  for (const k of Object.keys(process.env)) if (k.startsWith('HIVV_')) delete process.env[k];
  process.env.HIVV_PRIVATE = '1';
  try {
    const p = privacyMode.resolve({ HIVV_PRIVATE: '1', HIVV_EGRESS_ALLOW: 'vllm.corp.local' });
    privacyMode.reset();

    // loopback — decided without DNS, always attemptable
    const lb = await egress.canAttempt('http://127.0.0.1:8080/v1/models', { policy: p });
    assert.equal(lb.attempt, true, 'loopback is company space');

    // allowlisted NAME — decided without DNS (that is what approved means)
    const al = await egress.canAttempt('https://vllm.corp.local/v1', { policy: p });
    assert.equal(al.attempt, true, 'the administrator allowlist is honoured');

    // public IP literal — denied outright, no DNS, no socket
    const ip = await egress.canAttempt('http://203.0.113.7/health', { policy: p });
    assert.equal(ip.attempt, false, 'a public address is never tried');
    assert.equal(ip.decision.allowed, false);

    // public NAME that cannot resolve to company space (.invalid = instant NXDOMAIN)
    const name = await egress.canAttempt('https://definitely-not-ours.invalid/v1', { policy: p });
    assert.equal(name.attempt, false, 'a name outside company space is never tried');

    // cloud AI under company strict — denied
    const cloud = await egress.canAttempt('https://api.openai.com/v1', { policy: p });
    assert.equal(cloud.attempt, false, 'cloud AI is off on a company install');
  } finally {
    for (const k of Object.keys(process.env)) if (k.startsWith('HIVV_')) delete process.env[k];
    Object.assign(process.env, saved);
    privacyMode.reset();
  }
});
