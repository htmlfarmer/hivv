// api/routes/privacy-routes.js — the privacy doors, machine-readable.
// Mounted at /api/privacy and /api/company.
//
//   GET /api/privacy/status   what this instance's privacy contract IS
//   GET /api/privacy/egress   every destination class, allowed or blocked
//   GET /api/privacy/audit    locally-recorded blocked attempts (no content)
//   GET /api/company/manifest who owns this instance and what it controls
//
// WHY THIS EXISTS
// A company must be able to VERIFY its own privacy posture without reading
// our source code, and an AI agent pointed at hivv.org must be able to tell
// a prospective customer exactly what a private install does and does not do.
// These four doors answer that from RUNTIME TRUTH - the same resolver the
// router enforces - never from a restatement of environment variables.
//
// DESIGN RULES
//  · Works with NO database (local-first: pool === null still answers GETs).
//  · Never claims a control is active that is not wired (privacy-mode L6).
//  · The audit door returns HOST + PURPOSE + TIME only - never a path with a
//    query string, never a body, never a prompt (egress-policy E4).
//  · Read-only. Nothing here mutates configuration.

const express = require('express');
const router = express.Router();
const privacyMode = require('../lib/privacy-mode');
const companyInstance = require('../lib/company-instance');  // A2.3
const egressPolicy = require('../lib/egress-policy');

// ── GET /api/privacy/status ────────────────────────────────────────────────
// The contract, as the runtime sees it. An agent reading this knows in one
// call whether the box it is talking to may send anything anywhere.
router.get('/status', (req, res) => {
  const status = privacyMode.status();
  res.json({
    data: {
      ...status,
      // What a caller may ask for. The router CLAMPS to this ceiling; a
      // client cannot widen it by sending a different route.privacy.
      allowed_privacy_values: ['local_only', 'company_private', 'hive', 'any'],
      note: status.ok
        ? 'privacy posture is enforced by api/lib/privacy-mode.js and api/lib/egress-policy.js'
        : status.note,
    },
    meta: { version: 'v1', generated_at: new Date().toISOString() },
  });
});

// ── GET /api/privacy/egress ────────────────────────────────────────────────
// The destination matrix: every class, with the verdict THIS configuration
// returns for it. Sourced from the real classifier, not a hand-written table
// that could drift from the code that actually enforces it.
router.get('/egress', (req, res) => {
  const policy = privacyMode.current();
  if (policy.failed) {
    res.status(500).json({ error: 'privacy configuration is invalid', detail: policy.error });
    return;
  }
  const probe = (url, purpose) => egressPolicy.allowed(url, { policy, purpose });
  const classes = [
    { class: 'local_ai', example: 'http://127.0.0.1:8080/v1/chat/completions', purpose: 'local model on this box' },
    { class: 'company_lan', example: 'http://10.0.0.12:11434/api', purpose: 'approved company model server' },
    { class: 'company_postgres', example: 'http://127.0.0.1:5432', purpose: 'company database' },
    { class: 'public_hub', example: 'https://hivv.org/api/health', purpose: 'the public HIVV hub' },
    { class: 'hive_peer', example: 'http://203.0.113.7:8080/v1', purpose: 'a volunteer bee on the public hive' },
    { class: 'cloud_ai', example: 'https://api.openai.com/v1/chat/completions', purpose: 'external AI provider' },
    { class: 'external_telemetry', example: 'https://o123.ingest.sentry.io/api', purpose: 'external telemetry' },
    { class: 'cloud_metadata', example: 'http://169.254.169.254/latest/meta-data', purpose: 'cloud metadata endpoint' },
  ].map((c) => {
    const v = probe(c.example, c.purpose);
    return {
      class: c.class,
      example: c.example,
      purpose: c.purpose,
      allowed: v.allowed,
      category: v.category,
      reason: v.reason,
    };
  });

  res.json({
    data: {
      mode: policy.egress.mode,
      default: policy.egress.default,
      allow_company_space: policy.egress.allow_company_space,
      allowlist: Array.from(policy.egress.allowlist || []),
      destinations: classes,
      blocked_count: egressPolicy.blockedAttempts().length,
    },
    meta: { version: 'v1', generated_at: new Date().toISOString() },
  });
});

// ── GET /api/privacy/audit ─────────────────────────────────────────────────
// Locally-recorded attempts to leave the box. HOST + PURPOSE + TIME ONLY -
// the audit must never contain the thing it was protecting (egress-policy E4).
router.get('/audit', (req, res) => {
  const all = egressPolicy.blockedAttempts();
  const limit = Math.min(parseInt(req.query.limit, 10) || 100, 500);
  const rows = all.slice(-limit).reverse();
  res.json({
    data: {
      total: all.length,
      shown: rows.length,
      // Explicit about what is NOT here, so nobody assumes a fuller log exists.
      excludes: ['request bodies', 'URL paths', 'query strings', 'prompts', 'model output'],
      attempts: rows,
    },
    meta: { version: 'v1', generated_at: new Date().toISOString() },
  });
});

// ── GET /api/company/manifest ──────────────────────────────────────────────
// Who owns this instance. On a public install this honestly says so - it is
// not a company instance just because someone asked.
router.get('/manifest', (req, res) => {
  const p = privacyMode.current();
  if (p.failed) {
    res.status(500).json({ error: 'privacy configuration is invalid', detail: p.error });
    return;
  }
  const isCompany = p.edition === 'company';
  res.json({
    data: {
      product: 'HIVV',
      edition: p.edition,
      profile: p.profile,
      api_version: 'v1',
      instance: {
        type: isCompany ? 'private' : 'shared',
        owner: isCompany ? 'company' : 'operator',
        deployment: 'self_hosted',
        // A2.3: read from the same hivv.env the installers WRITE (--company /
        // -CompanyName) — nothing read it before, so the manifest could only
        // ever say 'self'. Absent company_name is null, never fabricated (I1).
        instance_id: companyInstance.instanceId(),
        company_name: companyInstance.companyName(),
        data_owner: companyInstance.dataOwner(),
        storage_location: isCompany ? 'company_controlled' : 'operator_controlled',
      },
      privacy: {
        mode: p.privacyMode,
        data_location: p.edition === 'global' ? 'distributed' : 'company_controlled',
        external_telemetry: p.telemetry.enabled,
        public_hive: p.hive.enabled,
        cloud_ai: p.cloud.enabled,
        external_tools: p.external_tools.enabled,
        external_memory: false,
        external_egress: p.egress.mode === 'allow',
      },
      storage: {
        database: p.database.required ? 'required' : 'optional',
        database_local: true,
        bind: p.bind.host,
      },
      capabilities: {
        chat: true,
        local_models: true,
        company_memory: true,
        mcp: true,
        observatory: true,
        hive_join: p.hive.enabled,
        cloud_fallback: false,
      },
      // Where an agent should send company inference. NEVER hivv.org.
      endpoints: {
        base: '/',
        chat: '/v1/chat/completions',
        models: '/v1/models',
        health: '/api/health',
        mcp: '/mcp',
        privacy_status: '/api/privacy/status',
        privacy_egress: '/api/privacy/egress',
      },
      verification: {
        command: 'hivv company verify-privacy',
        status_endpoint: '/api/privacy/status',
      },
    },
    meta: { version: 'v1', generated_at: new Date().toISOString() },
  });
});

module.exports = router;