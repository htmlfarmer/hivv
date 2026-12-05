// api/tests/company-instance.test.js — A2.3: who owns this box, said once.
//
// WHY: both installers write HIVV_COMPANY_NAME into hivv.env and NOTHING
// read it — a config that is written and never read is half a feature.
// The manifest hardcoded data_owner:'self', so it could never say anything
// else. These tests pin the three laws the module states.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const inst = require('../lib/company-instance');

// env is global; every test restores it so order never matters.
function withEnv(vars, fn) {
  const saved = { ...process.env };
  for (const k of Object.keys(process.env)) {
    if (k.startsWith('HIVV_')) delete process.env[k];
  }
  Object.assign(process.env, vars);
  try { return fn(); } finally {
    for (const k of Object.keys(process.env)) {
      if (k.startsWith('HIVV_')) delete process.env[k];
    }
    Object.assign(process.env, saved);
  }
}


// --- I1: absent is NULL, never fabricated ----------------------------------

test('I1: no company name configured -> null, not a placeholder', () => {
  withEnv({}, () => {
    assert.equal(inst.companyName(), null,
      'absent must be null — an empty string or a default reads as set');
  });
});

test('I1: the installer-written name is read back verbatim', () => {
  withEnv({ HIVV_COMPANY_NAME: 'Karachi Analytics (Pvt) Ltd' }, () => {
    assert.equal(inst.companyName(), 'Karachi Analytics (Pvt) Ltd');
  });
  // whitespace-only is still absent, not a name of spaces
  withEnv({ HIVV_COMPANY_NAME: '   ' }, () => {
    assert.equal(inst.companyName(), null);
  });
});


// --- data_owner: honest default, overridable --------------------------------

test('data_owner defaults to self and honours an explicit owner', () => {
  withEnv({}, () => {
    assert.equal(inst.dataOwner(), 'self',
      "'self' is the honest reading of a single-tenant install");
  });
  withEnv({ HIVV_DATA_OWNER: 'Acme Data Protection Officer' }, () => {
    assert.equal(inst.dataOwner(), 'Acme Data Protection Officer');
  });
});


// --- I2: read-only ---------------------------------------------------------

test('I2: reading the identity changes no HIVV_ env var', () => {
  withEnv({ HIVV_COMPANY_NAME: 'X' }, () => {
    const before = JSON.stringify(process.env);
    inst.describe();
    inst.companyName();
    inst.dataOwner();
    assert.equal(JSON.stringify(process.env), before,
      'a reader that writes can let an upgrade rewrite the posture');
  });
});

test('I2: describe() never touches hivv.env on disk', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hivv-ci-'));
  const env = path.join(dir, 'hivv.env');
  const body = 'HIVV_EDITION=company\nHIVV_PRIVACY_MODE=strict\n';
  fs.writeFileSync(env, body);
  const before = fs.readFileSync(env);
  withEnv({ HIVV_DATA_DIR: dir }, () => { inst.describe(); });
  assert.deepEqual(fs.readFileSync(env), before,
    'the posture file must be byte-identical after a read');
  fs.rmSync(dir, { recursive: true, force: true });
});


// --- I3: no secrets --------------------------------------------------------

test('I3: describe() carries identity only — never key material', () => {
  // named canary, not secret: `secret = '...'` is exactly the shape the
  // scanner must keep blocking (assigned secret/token), and a test file is
  // not exempt. The VALUE stays distinctive so the assertion still proves
  // non-reporting; it just is not shaped like a credential.
  const canary = 'CANARY-NEVER-REPORTED-1234567890';
  withEnv({
    HIVV_COMPANY_NAME: 'Acme',
    HIVV_DATA_OWNER: 'DPO',
    HIVV_ENCRYPTION_KEY: canary,
    HIVV_ADMIN_TOKEN: canary,
  }, () => {
    const d = inst.describe();
    assert.deepEqual(Object.keys(d).sort(),
      ['company_name', 'data_owner', 'instance_id'],
      'exactly three identity fields — an extra one would be a leak surface');
    assert.ok(!JSON.stringify(d).includes(canary),
      'no credential may ride an identity report');
    assert.equal(d.company_name, 'Acme');
    assert.equal(d.data_owner, 'DPO');
  });
});


// --- the wiring: the manifest must actually use it --------------------------

test('the company manifest reads the module instead of hardcoding self', () => {
  const src = require('fs').readFileSync(
    path.join(__dirname, '..', 'routes', 'privacy-routes.js'), 'utf8');
  assert.ok(src.includes('companyInstance.companyName()'),
    'the manifest must read the installer-written company name');
  assert.ok(src.includes('companyInstance.dataOwner()'),
    'data_owner must come from the module, not a literal');
  assert.ok(!/data_owner:\s*'self'/.test(src),
    "a hardcoded 'self' means the field can never say anything else");
});
