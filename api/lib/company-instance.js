// api/lib/company-instance.js — WHO owns this box, said once.
//
// WHY THIS EXISTS (HIVV_COMPANY_PRIVATE_TODO A2.3)
// ─────────────────────────────────────────────────
// Both installers already write HIVV_COMPANY_NAME into hivv.env
// (companies/install-hivv.sh --company, .ps1 -CompanyName) — and NOTHING
// in the gateway ever read it. A config that is written and never read is
// half a feature: the operator names the company, the manifest reports
// nothing. Meanwhile data_owner was hardcoded 'self' at the one call site,
// so it could never say anything else.
//
// This module is the single reader for the three identity fields A2.3
// names: instance_id · company_name · data_owner.
//
// THE LAWS
// ────────
//   I1  ABSENT IS NULL, NEVER FABRICATED. No company name configured →
//       null — not "your-company", not an empty string that reads as set.
//       The manifest must be able to say "not configured" honestly.
//   I2  READ-ONLY. This module never writes. instance_id() may create the
//       id file once (local-mode does that, 0600), but nothing here ever
//       touches hivv.env — the posture file a reader that writes would
//       let an upgrade rewrite (A7.9 pins that from the other side).
//   I3  NO SECRETS. These are IDENTITY fields, not credentials: nothing
//       here reads a key, token or password, and nothing here may report
//       one. A company name in a response is fine; a key is not.

'use strict';

const localMode = require('./local-mode');

/**
 * The stable id for this installation. Delegates to local-mode, which
 * reads HIVV_INSTANCE_ID or persists one at $HIVV_DATA_DIR/instance-id.
 */
function instanceId() {
  return localMode.instanceId();
}

/**
 * I1: the company name the installer recorded, or null when absent.
 * Reads HIVV_COMPANY_NAME — the var install-hivv.sh --company and
 * install-hivv.ps1 -CompanyName already write into hivv.env.
 */
function companyName() {
  const v = String(process.env.HIVV_COMPANY_NAME || '').trim();
  return v || null;
}

/**
 * Who is accountable for the data this box holds.
 *
 * Default 'self' is the honest reading of a single-tenant company
 * install: the box owns its own data. A deployment that answers to a
 * different principal (a holding company, a DPO, a regulator) sets
 * HIVV_DATA_OWNER in hivv.env — the same file the installers write.
 */
function dataOwner() {
  const v = String(process.env.HIVV_DATA_OWNER || '').trim();
  return v || 'self';
}

/**
 * All three, for one honest answer.
 * @returns {{instance_id: string, company_name: string|null, data_owner: string}}
 */
function describe() {
  return {
    instance_id: instanceId(),
    company_name: companyName(),
    data_owner: dataOwner(),
  };
}

module.exports = { instanceId, companyName, dataOwner, describe };
