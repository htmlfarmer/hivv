// api/lib/privacy-mode.js — THE privacy contract. One module decides what may
// leave this box; every other file asks it. Nothing re-reads the env itself.
//
// WHY THIS EXISTS (the 2026-12-02 audit)
// ──────────────────────────────────────
// "Private" meant five different things depending on which file you read:
//
//   local-mode.js    HIVV_MODE=local      → don't contact the public hub
//   router.js        privacy 'localhost'  → don't route off this box
//   router.js        mode 'private'       → maps to privacy 'hive' (!)
//   node-privacy.js  visibility 'private' → don't PUBLISH this bee's address
//   ssrf.js          → block INTERNAL targets (the OPPOSITE direction)
//
// Four of those are reachability, one is publication, and the one literally
// named "private" (route mode `private`) maps to privacy `hive` — it means
// "no cloud", NOT "no network". A company that set route.mode=private would
// still have handed its prompts to a stranger's bee across the internet.
//
// So a company could believe it was locked down while three separate code
// paths quietly reached the public internet.
//
// THE LAW
// ───────
//   L1  ONE resolver. `resolve()` is the only reader of HIVV_EDITION /
//       HIVV_PRIVACY_MODE. Callers consume the returned policy.
//   L2  FAIL CLOSED. An unknown edition, an unknown privacy mode, or a
//       contradictory combination is a STARTUP ERROR — never a warning, and
//       never a silent downgrade to a permissive default.
//   L3  STRICT IS STICKY. Once privacy=strict, no individual env var can
//       widen it. HIVV_HIVE_JOIN=1 under strict is a REJECTION, not an
//       override — that is exactly the "accidental override" this prevents.
//   L4  COMPANY NEVER JOINS THE PUBLIC HIVE. HIVV_EDITION=company forces
//       hive participation off regardless of any other setting.
//   L5  DENY IS THE DEFAULT. egress.mode is 'deny' unless a destination is
//       loopback, RFC1918/Tailscale company space, or on the admin allowlist.
//   L6  REPORTED, NOT ASSERTED. `status()` describes runtime truth for
//       /api/privacy/status — it never claims a control is active that has
//       not been wired up.
//
// THE FOUR EDITIONS (HIVV_EDITION)
// ────────────────────────────────
//   personal   a person's own box           default privacy: controlled
//   company    a company's own infrastructure default privacy: strict  ★
//   global     the public hivv.org hive     default privacy: open
//
// THE THREE PRIVACY MODES (HIVV_PRIVACY_MODE)
// ───────────────────────────────────────────
//   strict      no egress beyond company space. fail closed.
//   controlled  egress only where an admin has explicitly configured it.
//   open        normal public-hive behaviour (the historical default).
//
// For your brother:  HIVV_EDITION=company  HIVV_PRIVACY_MODE=strict

'use strict';

const fs = require('fs');
const path = require('path');

const EDITIONS = Object.freeze(['personal', 'company', 'global']);
const PRIVACY_MODES = Object.freeze(['strict', 'controlled', 'open']);

// THE THREE TOPOLOGIES (HIVV_MESH_MODE) — what this box IS, not what it may
// send. Orthogonal to edition/privacy: a company box can be single-machine or
// a mesh of its own machines, and neither may ever become the public hive.
//
//   strict-local   this box only (the Company Private posture, the default)
//   private-mesh   this box + HIVV_ALLOWED_PEERS, mutual auth mandatory
//   public-hive    global hive participation (the historical behaviour)
const MESH_MODES = Object.freeze(['strict-local', 'private-mesh', 'public-hive']);

// The human-readable profile each (edition, privacy) pair describes. Used by
// /api/privacy/status and the installer's summary card so a human reading the
// screen and an AI reading the API are told the SAME thing.
const PROFILES = Object.freeze({
  'personal|strict': 'Personal Local',
  'personal|controlled': 'Personal Managed',
  'personal|open': 'Personal Connected',
  'company|strict': 'Company Private',
  'company|controlled': 'Company Connected',
  'company|open': null,      // rejected — L2
  'global|strict': null,     // rejected — a global hive with no egress is a contradiction
  'global|controlled': 'Global Managed',
  'global|open': 'Global Hive',
});

class PrivacyConfigError extends Error {
  constructor(message, detail) {
    super(message);
    this.name = 'PrivacyConfigError';
    this.code = 'PRIVACY_CONFIG_INVALID';
    this.detail = detail || null;
  }
}

function truthy(v) {
  if (v === undefined || v === null || v === '') return false;
  return ['1', 'true', 'yes', 'on'].includes(String(v).toLowerCase());
}

// Tri-state: 'enabled' | 'disabled' | null (unset → edition default).
function triState(name, env) {
  const raw = env[name];
  if (raw === undefined || raw === '') return null;
  const v = String(raw).toLowerCase();
  if (['1', 'true', 'yes', 'on', 'enabled'].includes(v)) return 'enabled';
  if (['0', 'false', 'no', 'off', 'disabled'].includes(v)) return 'disabled';
  throw new PrivacyConfigError(
    `${name}=${raw} is not understood — use 'enabled' or 'disabled'`,
    { variable: name, value: raw },
  );
}

function normalizeEdition(raw, env) {
  if (raw === undefined || raw === '') {
    // L1/L2: no edition declared. strict implies company-grade, so a box that
    // asks for strict but forgets the edition is promoted, never downgraded.
    if (env.HIVV_PRIVACY_MODE && String(env.HIVV_PRIVACY_MODE).toLowerCase() === 'strict') {
      return { edition: 'company', source: 'derived-from-strict' };
    }
    // Historical default: this codebase has always been able to join the hive
    // and use cloud keys. Defaulting to `global` keeps every existing install
    // working exactly as before; the company installer sets HIVV_EDITION.
    return { edition: 'global', source: 'default' };
  }
  const e = String(raw).toLowerCase().trim();
  if (!EDITIONS.includes(e)) {
    throw new PrivacyConfigError(
      `HIVV_EDITION=${raw} is not a known edition — use one of: ${EDITIONS.join(', ')}`,
      { variable: 'HIVV_EDITION', value: raw, allowed: EDITIONS },
    );
  }
  return { edition: e, source: 'env' };
}

function normalizePrivacy(raw, edition) {
  if (raw === undefined || raw === '') {
    // The edition's own default. company → strict is the whole point.
    const d = edition === 'company' ? 'strict' : edition === 'personal' ? 'controlled' : 'open';
    return { privacyMode: d, source: 'edition-default' };
  }
  const p = String(raw).toLowerCase().trim();
  if (!PRIVACY_MODES.includes(p)) {
    throw new PrivacyConfigError(
      `HIVV_PRIVACY_MODE=${raw} is not a known privacy mode — use one of: ${PRIVACY_MODES.join(', ')}`,
      { variable: 'HIVV_PRIVACY_MODE', value: raw, allowed: PRIVACY_MODES },
    );
  }
  return { privacyMode: p, source: 'env' };
}

// Admin-approved extra destinations. Two sources, both company-controlled:
//   * HIVV_EGRESS_ALLOW="host1,host2"          (comma separated)
//   * $HIVV_DATA_DIR/privacy.json  { "allow": ["host"] }
// A hostname here is matched case-insensitively against the request host.
function readAllowlist(env) {
  const out = new Set();
  const add = (h) => {
    const s = String(h || '').trim().toLowerCase();
    if (s) out.add(s);
  };
  String(env.HIVV_EGRESS_ALLOW || '').split(',').forEach(add);
  const dataDir = env.HIVV_DATA_DIR || '';
  if (dataDir) {
    try {
      const file = path.join(dataDir, 'privacy.json');
      const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (Array.isArray(raw && raw.allow)) raw.allow.forEach(add);
    } catch (_e) { /* absent or unreadable → no extras. never fatal. */ }
  }
  return out;
}

// HIVV_ALLOWED_PEERS — the ONLY machines a private mesh may reach.
// Comma-separated: hostnames, IPs, or node:<id> fingerprints. Parsed here so
// nothing downstream re-reads the env (L1). Duplicates collapse; blanks drop.
function readPeers(env) {
  const out = new Set();
  String(env.HIVV_ALLOWED_PEERS || '')
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean)
    .forEach((s) => out.add(s));
  return out;
}

/**
 * Resolve the privacy contract. PURE: takes an env, returns a frozen policy.
 * THROWS PrivacyConfigError on any unknown or contradictory configuration (L2).
 *
 * @param {object} [env] defaults to process.env
 * @returns {object} the frozen policy
 */
function resolve(env) {
  env = env || process.env;

  // ── D9 alias (HIVV_PRIVATE_PLAN): HIVV_PRIVATE=1 is the original TODO's
  //    switch — sugar for company edition at STRICT privacy. Only injected
  //    when the mode is unset; an explicit contradiction is REJECTED here
  //    (L2 style) rather than silently widened (L3: strict is sticky, so the
  //    safer reading must never be the one that loses). ──────────────────
  if (truthy(env.HIVV_PRIVATE)) {
    const explicitMode = (env.HIVV_PRIVACY_MODE === undefined || env.HIVV_PRIVACY_MODE === '')
      ? null
      : String(env.HIVV_PRIVACY_MODE).toLowerCase().trim();
    if (explicitMode && !['strict', 'controlled'].includes(explicitMode)) {
      throw new PrivacyConfigError(
        `HIVV_PRIVACY_MODE=${explicitMode} contradicts HIVV_PRIVATE=1 — the private switch means strict; `
        + 'unset one of them',
        { HIVV_PRIVATE: '1', HIVV_PRIVACY_MODE: explicitMode },
      );
    }
    env = Object.assign({}, env);
    if (explicitMode === null) env.HIVV_PRIVACY_MODE = 'strict';
    // Edition: injected when unset so controlled works too (normalizeEdition
    // only derives company from strict). An EXPLICIT edition is never
    // overwritten — a contradictory one fails the profile check below (L2).
    if (env.HIVV_EDITION === undefined || env.HIVV_EDITION === '') {
      env.HIVV_EDITION = 'company';
    }
  }

  const ed = normalizeEdition(env.HIVV_EDITION, env);
  const pv = normalizePrivacy(env.HIVV_PRIVACY_MODE, ed.edition);

  const edition = ed.edition;
  const privacyMode = pv.privacyMode;
  const profile = PROFILES[`${edition}|${privacyMode}`];

  // ── L2: contradictory combinations are startup errors ────────────────────
  if (profile === null) {
    throw new PrivacyConfigError(
      `HIVV_EDITION=${edition} with HIVV_PRIVACY_MODE=${privacyMode} is contradictory — ` +
      (edition === 'company'
        ? 'a company edition can be strict or controlled, never open'
        : 'a global-hive edition cannot be strict; use personal or company for a no-egress box'),
      { edition, privacyMode },
    );
  }

  const strict = privacyMode === 'strict';
  const company = edition === 'company';

  // ── L3/L4: strict and company are STICKY — an opt-in that contradicts
  //    them is rejected, not honoured. This is the accidental-override guard. ─
  const rejections = [];
  const hiveJoin = truthy(env.HIVV_HIVE_JOIN);
  const cloudState = triState('HIVV_CLOUD_MODE', env);
  const telemetryState = triState('HIVV_TELEMETRY', env);
  const toolsState = triState('HIVV_EXTERNAL_TOOLS', env);

  if (hiveJoin && strict) {
    rejections.push('HIVV_HIVE_JOIN=1 contradicts HIVV_PRIVACY_MODE=strict — strict never contacts the public hub');
  }
  if (hiveJoin && company) {
    rejections.push('HIVV_HIVE_JOIN=1 contradicts HIVV_EDITION=company — a company instance never registers with the public hive');
  }
  if (cloudState === 'enabled' && strict) {
    rejections.push('HIVV_CLOUD_MODE=enabled contradicts HIVV_PRIVACY_MODE=strict — strict has no cloud AI');
  }
  if (telemetryState === 'enabled' && strict) {
    rejections.push('HIVV_TELEMETRY=enabled contradicts HIVV_PRIVACY_MODE=strict — strict sends no telemetry');
  }
  if (toolsState === 'enabled' && strict) {
    rejections.push('HIVV_EXTERNAL_TOOLS=enabled contradicts HIVV_PRIVACY_MODE=strict — strict runs no external tools');
  }

  // ── THE MESH (HIVV_MESH_MODE) — topology, fail closed (C0.1–C0.4). ──────
  // A mesh is NOT a smaller hive: it is company machines talking to each
  // other. Every rule below exists to stop 'private mesh' quietly becoming
  // 'reachable by strangers', which is the one failure that would make the
  // whole company edition a lie.
  const meshRaw = String(env.HIVV_MESH_MODE === undefined ? 'strict-local' : env.HIVV_MESH_MODE)
    .toLowerCase().trim();
  if (!MESH_MODES.includes(meshRaw)) {
    rejections.push(
      `HIVV_MESH_MODE=${env.HIVV_MESH_MODE} is not a known topology — use one of: ${MESH_MODES.join(', ')}`,
    );
  }
  const peers = readPeers(env);
  const meshPrivate = meshRaw === 'private-mesh';
  const meshHive = meshRaw === 'public-hive';

  // C0.3: a mesh with nobody on it is not a mesh — it is a silent single box
  // that an operator believes is connected. Refuse rather than disappoint.
  if (meshPrivate && peers.size === 0) {
    rejections.push(
      'HIVV_MESH_MODE=private-mesh needs at least one peer in HIVV_ALLOWED_PEERS ' +
      '(comma-separated hostnames, IPs, or node:<id>) — an empty allowlist would ' +
      'look connected while reaching nobody',
    );
  }
  // C0.4: a mesh is not the public hive. Joining the hub would put company
  // machines on a network whose members were never allowlisted.
  if (meshPrivate && hiveJoin) {
    rejections.push(
      'HIVV_MESH_MODE=private-mesh contradicts HIVV_HIVE_JOIN=1 — a mesh is ' +
      'company machines only; it never registers with the public hive',
    );
  }
  if (meshHive && strict) {
    rejections.push(
      'HIVV_MESH_MODE=public-hive contradicts HIVV_PRIVACY_MODE=strict — ' +
      'the public hive is egress, which strict forbids',
    );
  }

  if (rejections.length) {
    throw new PrivacyConfigError(
      'Unsafe privacy configuration — refusing to start:\n  - ' + rejections.join('\n  - '),
      { rejections, edition, privacyMode },
    );
  }

  // ── Capability gates. Under strict every one of these is false and no env
  //    var in this list can turn it back on (L3) — they were rejected above. ─
  //    Under controlled/open they follow the explicit opt-ins, which is how
  //    every existing install behaved before this module existed.
  const hiveEnabled = strict ? false : (company ? false : hiveJoin);
  const cloudEnabled = strict ? false
    : company ? cloudState === 'enabled'
      : cloudState !== 'disabled'; // historical default: cloud keys were usable
  const telemetryEnabled = strict ? false : telemetryState === 'enabled';
  const externalToolsEnabled = strict ? false
    : company ? toolsState === 'enabled'
      : toolsState !== 'disabled';
  // Remote model discovery (registries, model hubs) is NEVER a company-strict
  // concern: models are discovered by probing local/ approved LAN ports only.
  const remoteDiscovery = strict ? false : cloudEnabled;

  const dbRequired = company
    ? env.HIVV_DB_REQUIRED !== '0'   // company keeps accounts/usage/audit → real Postgres
    : env.HIVV_DB_REQUIRED === '1';

  // ── Bind address. THIS MUST EQUAL what app.listen() actually does. ─
  //    socket + gate + posture all read private-mode.effectiveBind(); this
  //    mirrors that rule so /api/privacy/status cannot report a bind the box
  //    did not take. Found live 2026-12-03: production listened on 0.0.0.0
  //    while this door said 127.0.0.1 — two endpoints, two truths, and one of
  //    them lying about a security control. api/tests/privacy-mode.test.js
  //    pins this against private-mode.effectiveBind() so the two cannot
  //    drift apart again.
  //      explicit HIVV_BIND / HIVV_BIND_HOST wins;
  //      else loopback when the box is private, the historical 0.0.0.0 if not.
  //    `isPrivate` here reads the RAW env exactly as private-mode does —
  //    using the resolved edition instead would disagree with the socket for
  //    a box that sets only HIVV_PRIVACY_MODE=strict.
  const explicitBind = String(env.HIVV_BIND || env.HIVV_BIND_HOST || '').trim();
  const boxIsPrivate = truthy(env.HIVV_PRIVATE)
    || String(env.HIVV_EDITION || '').trim().toLowerCase() === 'company';
  const bindHost = explicitBind || (boxIsPrivate ? '127.0.0.1' : '0.0.0.0');
  const loopbackBind = bindHost === '127.0.0.1' || bindHost === '::1' || bindHost === 'localhost';

  const policy = {
    // identity
    edition,
    privacyMode,
    profile,
    edition_source: ed.source,
    privacy_source: pv.source,

    // gates — the things that can reach OUT
    hive: Object.freeze({ enabled: hiveEnabled, join: hiveEnabled, contact_hub: hiveEnabled }),
    cloud: Object.freeze({ enabled: cloudEnabled }),
    telemetry: Object.freeze({ enabled: telemetryEnabled }),
    external_tools: Object.freeze({ enabled: externalToolsEnabled }),
    remote_discovery: Object.freeze({ enabled: remoteDiscovery }),
    auto_updates: Object.freeze({ enabled: !strict && !company }),

    // storage / process
    database: Object.freeze({ required: dbRequired, local: true }),
    bind: Object.freeze({ host: bindHost, loopback: loopbackBind }),

    // egress (L5)
    egress: Object.freeze({
      mode: strict ? 'deny' : (privacyMode === 'controlled' ? 'deny' : 'allow'),
      allow_company_space: true,
      allowlist: readAllowlist(env),
      default: strict ? 'deny' : 'allow',
    }),

    // routing — the vocabulary the router actually enforces (see router.js)
    routing: Object.freeze({
      mode: strict ? 'company_private' : (hiveEnabled ? 'hive' : 'local_only'),
      allow_localhost: true,
      allow_company_network: true,
      allow_hive: hiveEnabled,
      allow_cloud: cloudEnabled,
      allow_external_fallback: false,   // never silently hand off to another AI
    }),

    // THE MESH — topology + the allowlist that is the whole of its blast
    // radius. `peers` is a Set so membership checks are O(1) in the router
    // hot path; `mutual_auth` is asserted true because C0.5 makes it
    // mandatory — a peer is never trusted on address alone.
    mesh: Object.freeze({
      mode: meshRaw,
      enabled: meshPrivate,
      peers: Object.freeze(peers),
      peer_count: peers.size,
      mutual_auth: true,
      // What a private_mesh route may touch: this box, company space, and
      // NOTHING else. Relay, free pools, cloud and external APIs are all
      // outside the company, so they are out of scope by construction.
      allows: Object.freeze({
        localhost: true,
        company_space: true,
        allowlisted_peers: true,
        relay: false,
        free_pools: false,
        cloud: false,
        external_apis: false,
        public_hive: false,
      }),
    }),

    // L6: what is actually wired, so /api/privacy/status never over-claims.
    enforced_by: Object.freeze({
      privacy_mode: 'api/lib/privacy-mode.js',
      egress: 'api/lib/egress-policy.js',
      routing: 'api/lib/router.js',
      bind: 'api/server.js',
    }),

    violations: Object.freeze(rejections),
  };

  return Object.freeze(policy);
}

// Never-throwing variant for request-time callers. Startup uses `resolve()`
// and dies loudly (L2); a request that hits a bad config gets a refusal, not
// a stack trace.
function resolveSafe(env) {
  try {
    return { ok: true, policy: resolve(env) };
  } catch (e) {
    return { ok: false, error: e.message, detail: e.detail || null };
  }
}

// The cached process-wide policy. Built once; invalidate only in tests.
let _cached = null;
function current() {
  if (!_cached) {
    const r = resolveSafe(process.env);
    _cached = r.ok ? r.policy : { failed: true, error: r.error, detail: r.detail };
  }
  return _cached;
}
function reset() { _cached = null; }

// ── The machine-readable status block (L6). Every field is a runtime truth,
//    never a restatement of an env var we hope is set. ─────────────────────
function status() {
  const p = current();
  if (p.failed) {
    return {
      ok: false,
      error: p.error,
      detail: p.detail,
      note: 'privacy configuration is invalid — this instance refuses to serve until it is fixed',
    };
  }
  return {
    ok: true,
    edition: p.edition,
    privacy_mode: p.privacyMode,
    profile: p.profile,
    data_location: p.edition === 'global' ? 'distributed' : 'company_controlled',
    external_egress: p.egress.mode === 'allow',
    hive: p.hive.enabled,
    cloud_ai: p.cloud.enabled,
    telemetry: p.telemetry.enabled,
    external_tools: p.external_tools.enabled,
    database: p.database.required ? 'required' : 'optional',
    bind: p.bind.host,
    routing_mode: p.routing.mode,
    // topology (C0.7): what this box is, and how many peers it may reach.
    mesh: p.mesh.enabled ? 'private-mesh' : p.mesh.mode,
    mesh_peers: p.mesh.peer_count,
    mesh_mutual_auth: p.mesh.mutual_auth,
    enforced_by: p.enforced_by,
  };
}

module.exports = {
  EDITIONS,
  PRIVACY_MODES,
  MESH_MODES,
  PrivacyConfigError,
  resolve,
  resolveSafe,
  current,
  reset,
  status,
};
