// api/lib/trust-list.js — the operator's own trust list (C6).
//
// WHY THIS EXISTS
// ──────────────
// GUARD computes trust from OBSERVED evidence, which is right most of the
// time. Sometimes the operator knows more than the observations do:
//   deny  — "never send work to this peer", whatever it has proven
//   allow — "I vouch for this peer", so a demotion from observed
//           signals does not apply to it
//
// It lives at $HIVV_DATA_DIR/trust.json — the same shape and place the
// admin egress allowlist uses (privacy.json), so the operator learns one
// file convention, not two.
//
// THE LAWS
// ────────
//   T1  TRUST ONLY, NEVER AUTHORIZATION. An allowlisted peer is subject
//       to policy.gate exactly as before this file existed. This list
//       decides WHERE work goes, never WHAT may happen — reputation is
//       never security authorization (the same law GUARD obeys, and the
//       reason policy.js must never require THIS module).
//   T2  FAIL-OPEN, WITH A REASON. A missing file is an empty list; a
//       malformed one is an empty list WITH the reason recorded. An
//       operator who writes bad JSON must not lock the hive out of its
//       own work — a deny-all on a typo would be a self-inflicted
//       outage, and routing to a bad bee beats routing to nobody.
//   T3  READ FRESH, EVERY CALL. Like privacy.json: an edit needs no
//       restart, and a revoke lands on the next request.
//   T4  NOTHING LEAVES. This is local state. No door may publish the
//       list verbatim — a peer list is topology.
//   T5  A FILTER THAT WOULD EMPTY THE LIST DOES NOT APPLY. Same fail-open
//       as GUARD's quarantine: routing to the worst candidate beats
//       routing to nobody.

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

function _file() {
  const dir = process.env.HIVV_DATA_DIR
    || path.join(os.homedir(), '.local', 'share', 'hivv');
  return path.join(dir, 'trust.json');
}

/**
 * T2/T3: read the file fresh. Never throws.
 * @returns {{allow: string[], deny: string[], reason: string|null}}
 */
function load() {
  const empty = (reason) => ({ allow: [], deny: [], reason });
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(_file(), 'utf8'));
  } catch (e) {
    if (e && e.code === 'ENOENT') return empty(null);   // absent = not configured
    return empty('trust.json unreadable: ' + String(e && e.message));
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return empty('trust.json must be an object with allow[] and deny[]');
  }
  const norm = (v) => {
    if (!Array.isArray(v)) return null;   // null marks WRONG SHAPE, not empty
    return v.map((x) => String(x).trim().toLowerCase()).filter(Boolean);
  };
  const allow = norm(raw.allow);
  const deny = norm(raw.deny);
  if (allow === null || deny === null) {
    return empty('trust.json: allow and deny must both be arrays');
  }
  return { allow, deny, reason: null };
}

function isAllowed(id) {
  const { allow } = load();
  return allow.includes(String(id || '').trim().toLowerCase());
}

function isDenied(id) {
  const { deny } = load();
  return deny.includes(String(id || '').trim().toLowerCase());
}

function allowSet() { return new Set(load().allow); }
function denySet() { return new Set(load().deny); }

/**
 * T5: filter candidates by the deny list, FAILING OPEN.
 *
 * Returns the filtered list — or the ORIGINAL when the filter would
 * empty it, because routing to the worst candidate beats routing to
 * nobody (the same call GUARD's quarantine makes). A caller can tell
 * what happened by comparing lengths; `reason` says why when nothing
 * was removed.
 *
 * @param {Array<object>} targets
 * @param {(t: object) => string} idOf  how to read a peer id from a row
 */
function filterCandidates(targets, idOf) {
  const list = Array.isArray(targets) ? targets : [];
  const { deny, reason } = load();
  if (!deny.length || !list.length) return list;
  const key = typeof idOf === 'function' ? idOf : (t) => t && (t.node_id || t.id);
  const kept = list.filter((t) => !deny.includes(String(key(t) || '').trim().toLowerCase()));
  if (!kept.length) return list;   // T5 — would empty it: do not apply
  return kept;
}

module.exports = { load, isAllowed, isDenied, allowSet, denySet, filterCandidates, _file };
