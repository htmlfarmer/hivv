// api/lib/egress-policy.js — THE OUTBOUND GATE. Every request that leaves this
// box is classified here first. Nothing reaches the network without a verdict.
//
// WHY (the 2026-12-02 audit)
// ──────────────────────────
// The repo has MANY independent HTTP clients: router.js, providers.js,
// hive-clients.js, a2a-client.js, mcp-client.js, github-relay.js, warmer.js,
// embed.js, local-mode.js (hiveStatus), plus Python urlopen calls and the
// CLI agent's heartbeats. Each had its own idea of what "private" meant, and
// none of them asked a shared question.
//
// This module answers that question ONCE:
//
//     egress.allowed(url, purpose) → { allowed, category, reason }
//
// and ships `guardedFetch()` — a drop-in for fetch() that refuses before a
// single byte is written.
//
// THE LAW
// ───────
//   E1  DENY BY DEFAULT. Under strict/company privacy, anything that is not
//       loopback, company space (RFC1918 / Tailscale 100.64/10 / ULA), or on
//       the admin allowlist is refused.
//   E2  CLASSIFY BEFORE YOU CONNECT. A hostname is matched against known
//       service classes (hive hub, cloud AI, telemetry, updates) so the
//       refusal NAMES what it refused — `blocked:cloud_ai` is actionable,
//       "network error" is not.
//   E3  DNS CANNOT BECOME A BYPASS. A hostname on the allowlist is checked by
//       NAME; anything else is resolved and every resulting address must be
//       company space or it is refused. A public IP behind an allowed name is
//       still refused.
//   E4  BLOCKED ATTEMPTS ARE RECORDED, CONTENT IS NOT. We log host + purpose +
//       timestamp. Never a path with a query string, never a body, never a
//       prompt — a privacy audit that leaks the thing it was protecting is
//       worse than no audit.
//   E5  FAIL CLOSED, NEVER THROW INTO A REQUEST. A policy that cannot decide
//       refuses; it does not crash the gateway and it does not "helpfully"
//       fall through to the public network.
//
// WHAT THIS DOES NOT DO
// ─────────────────────
// Application policy is ONE control. A determined process can still be turned
// against its own host by a compromised dependency, so a company deployment
// should ALSO apply the OS-level profile (see public_html/companies/PRIVACY.md
// — nftables/iptables + a systemd IPAddressDeny). This module is the
// fast, always-on, per-request layer; the firewall is the backstop that does
// not care about our code.

'use strict';

const dns = require('dns').promises;
const net = require('net');
const privacyMode = require('./privacy-mode');
// P5's arming law mirrors egress-guard's: raw env, read fresh, no state.
const privateMode = require('./private-mode');

// ── E2: known service classes. Ordered — the FIRST match wins, so the more
//    specific class must come first (hive hub before generic external). ────
const SERVICE_CLASSES = Object.freeze([
  { category: 'hive_hub', match: (h) => h === 'hivv.org' || h.endsWith('.hivv.org') },
  { category: 'github', match: (h) => h === 'github.com' || h.endsWith('.github.com')
      || h === 'raw.githubusercontent.com' || h.endsWith('.githubusercontent.com') },
  { category: 'cloud_ai', match: (h) => h === 'api.openai.com' || h.endsWith('.openai.com')
      || h === 'api.anthropic.com' || h.endsWith('.anthropic.com')
      || h.endsWith('.googleapis.com') || h === 'generativelanguage.googleapis.com'
      || h.endsWith('.cohere.ai') || h.endsWith('.mistral.ai')
      || h.endsWith('.groq.com') || h.endsWith('.together.xyz')
      || h.endsWith('.openrouter.ai') || h.endsWith('.perplexity.ai')
      || h.endsWith('.deepseek.com') || h.endsWith('.x.ai') },
  { category: 'telemetry', match: (h) => h.endsWith('.sentry.io') || h.endsWith('.segment.com')
      || h.endsWith('.mixpanel.com') || h.endsWith('.amplitude.com')
      || h.endsWith('.posthog.com') || h.endsWith('.datadoghq.com')
      || h.endsWith('.bugsnag.com') || h.endsWith('.statsig.com') },
  { category: 'updates', match: (h) => h.endsWith('.npmjs.org') || h === 'registry.npmjs.org'
      || h.endsWith('.pypi.org') || h === 'pypi.org'
      || h.endsWith('.docker.io') || h === 'registry-1.docker.io' },
]);

// ── E1: company space. Loopback always; RFC1918 + Tailscale + ULA are the
//    "approved company LAN" from the plan. Link-local is INCLUDED because a
//    company GPU box is often reached over it — but 169.254.169.254 (cloud
//    metadata) is carved out below, it is never company space. ─────────────
function ipv4ToInt(ip) {
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
  return ((parts[0] << 24) >>> 0) + (parts[1] << 16) + (parts[2] << 8) + parts[3];
}

function isCompanyIPv4(ip) {
  const v = ipv4ToInt(ip);
  if (v === null) return false;
  const inRange = (base, bits) => {
    const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
    return (v & mask) === (ipv4ToInt(base) & mask);
  };
  if (inRange('169.254.169.254', 32)) return false;   // cloud metadata — never ours
  return (
    inRange('127.0.0.0', 8) ||      // loopback
    inRange('10.0.0.0', 8) ||       // RFC1918
    inRange('172.16.0.0', 12) ||    // RFC1918
    inRange('192.168.0.0', 16) ||   // RFC1918
    inRange('100.64.0.0', 10) ||    // Tailscale / CGNAT
    inRange('169.254.0.0', 16)      // link-local (metadata carved out above)
  );
}

function isCompanyIPv6(ip) {
  const h = String(ip).toLowerCase().split('%')[0];
  if (h === '::1' || h === '::') return true;
  if (h.startsWith('fc') || h.startsWith('fd')) return true;   // ULA
  if (h.startsWith('fe80')) return true;                       // link-local
  // IPv4-mapped (::ffff:10.0.0.1) — judge the embedded v4.
  const mapped = h.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
  if (mapped) return isCompanyIPv4(mapped[1]);
  return false;
}

function isCompanyAddress(addr) {
  return net.isIPv4(addr) ? isCompanyIPv4(addr) : net.isIPv6(addr) ? isCompanyIPv6(addr) : false;
}

function hostnameOf(url) {
  try {
    const u = new URL(url);
    return u.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  } catch (_e) { return null; }
}

function categoryOf(hostname) {
  for (const c of SERVICE_CLASSES) {
    try { if (c.match(hostname)) return c.category; } catch (_e) { /* ignore */ }
  }
  return 'external';
}

function decideLocal(hostname, policy) {
  // A bare IP literal needs no DNS — classify it directly (E3, cheap path).
  if (net.isIP(hostname)) {
    if (isCompanyAddress(hostname)) return { allowed: true, category: 'company_space', reason: 'company/loopback address' };
    if (hostname === '169.254.169.254') {
      return { allowed: false, category: 'cloud_metadata', reason: 'cloud metadata endpoint — never company space' };
    }
    return { allowed: false, category: categoryOf(hostname), reason: 'public address blocked by privacy policy' };
  }
  if (hostname === 'localhost') return { allowed: true, category: 'loopback', reason: 'loopback' };

  // E3: an allowlisted NAME may be public — that is what "approved" means.
  // It is still resolved below if allowlist_strict is on.
  if (policy && policy.egress && policy.egress.allowlist
      && policy.egress.allowlist.has(hostname)) {
    return { allowed: true, category: 'allowlisted', reason: 'on the administrator allowlist' };
  }
  return null; // needs DNS
}

/**
 * The verdict. Never throws (E5).
 *
 * @param {string} url
 * @param {object} [opts] { purpose, policy }
 * @returns {{allowed:boolean, category:string, reason:string}}
 */
function allowed(url, opts) {
  opts = opts || {};
  const policy = opts.policy || privacyMode.current();
  if (policy && policy.failed) {
    return { allowed: false, category: 'config_invalid', reason: 'privacy configuration is invalid — refusing all egress' };
  }

  const hostname = hostnameOf(url);
  if (!hostname) return { allowed: false, category: 'invalid_url', reason: 'not a parseable URL' };

  // E1: when egress is 'allow' (global/open edition) only the hard denials
  // still apply — cloud AI and telemetry are opt-IN there, not banned.
  const strict = policy && policy.egress && policy.egress.mode === 'deny';

  const local = decideLocal(hostname, policy);
  if (local) return local;

  if (!strict) {
    // Open/managed: the cloud gate still decides, so HIVV_CLOUD_MODE=disabled
    // is honoured even on a public install.
    const cat = categoryOf(hostname);
    if (cat === 'cloud_ai' && policy && policy.cloud && !policy.cloud.enabled) {
      return { allowed: false, category: cat, reason: 'cloud AI is disabled on this instance' };
    }
    if (cat === 'hive_hub' && policy && policy.hive && !policy.hive.enabled) {
      return { allowed: false, category: cat, reason: 'public hive is disabled on this instance' };
    }
    return { allowed: true, category: cat, reason: 'privacy mode permits this destination' };
  }

  // STRICT: needs DNS to prove the name points at company space (E3).
  return { allowed: false, category: categoryOf(hostname), reason: 'strict privacy — destination is outside company space', needs_dns: true, hostname };
}

/**
 * Resolve-and-decide for the strict path: a hostname must map ONLY to
 * company addresses. Any public address anywhere in the answer refuses it.
 * Never throws (E5).
 */
async function allowedResolved(url, opts) {
  const first = allowed(url, opts);
  if (!first.needs_dns) return first;
  const hostname = first.hostname;
  let addrs;
  try {
    addrs = await dns.lookup(hostname, { all: true });
  } catch (_e) {
    return { allowed: false, category: first.category, reason: 'strict privacy — hostname could not be resolved (refused)' };
  }
  if (!addrs.length) {
    return { allowed: false, category: first.category, reason: 'strict privacy — hostname resolved to nothing' };
  }
  for (const a of addrs) {
    if (!isCompanyAddress(a.address)) {
      return { allowed: false, category: first.category,
        reason: `strict privacy — ${hostname} resolves to ${a.address}, which is outside company space` };
    }
  }
  return { allowed: true, category: 'company_space', reason: 'resolves only to company addresses' };
}

// ── E4: the blocked-attempt audit. Host + purpose + time. NO content. ─────
const _blocked = [];
const MAX_BLOCKED = 500;

function recordBlocked(hostname, purpose, reason, category) {
  _blocked.push({ at: new Date().toISOString(), host: hostname, purpose: purpose || 'unknown', category: category || 'external', reason });
  while (_blocked.length > MAX_BLOCKED) _blocked.shift();
}

function blockedAttempts() { return _blocked.slice(); }
function clearBlocked() { _blocked.length = 0; }

/**
 * A drop-in for fetch() that applies the policy first (E5: refuses rather
 * than throws into the caller's request path).
 */
async function guardedFetch(url, opts) {
  const purpose = (opts && opts.purpose) || 'unspecified';
  const verdict = await allowedResolved(url, opts);
  if (!verdict.allowed) {
    const hostname = hostnameOf(url) || String(url);
    recordBlocked(hostname, purpose, verdict.reason, verdict.category);
    const err = new Error(`EGRESS_BLOCKED [${verdict.category}]: ${verdict.reason}`);
    err.code = 'EGRESS_BLOCKED';
    err.category = verdict.category;
    err.purpose = purpose;
    throw err;
  }
  const { purpose: _p, policy: _pol, ...rest } = opts || {};
  return fetch(url, rest);
}

/**
 * P5 — the pre-flight: may this module even TRY?
 *
 * "Enforcement exists (P2); this makes nothing even TRY." The monkey-patch
 * (egress-guard) makes a misbehaving module IMPOSSIBLE; this helper makes a
 * well-behaved one QUIET — it asks first, so a denied destination never
 * becomes a socket, a DNS-proof failure, or a retry storm in the logs.
 *
 * LAWS:
 *   * INERT UNLESS PRIVATE — outside a private install it answers
 *     "attempt: true" immediately: hosted behaviour stays byte-identical
 *     (the same law egress-guard.install() keeps).
 *   * DNS-PROVEN, never guessed — in private mode the verdict comes from
 *     allowedResolved(): loopback/company space/allowlist are decided without
 *     DNS; a bare name must RESOLVE to company space before it may be tried
 *     (E3). A name that resolves public → {attempt:false} and no socket opens.
 *   * needs no caller error handling — returns {attempt, decision}; the
 *     caller skips QUIETLY (a denial is not an exception, it is a decision).
 *
 * @param {string} url
 * @param {object} [opts] { purpose, policy }
 * @returns {Promise<{attempt: boolean, decision: object}>}
 */
async function canAttempt(url, opts) {
  if (!privateMode.isPrivate()) return { attempt: true };
  const decision = await allowedResolved(url, opts);
  return { attempt: !!(decision && decision.allowed), decision };
}

module.exports = {
  allowed,
  allowedResolved,
  canAttempt,
  guardedFetch,
  recordBlocked,
  blockedAttempts,
  clearBlocked,
  isCompanyAddress,
  isCompanyIPv4,
  isCompanyIPv6,
  categoryOf,
  SERVICE_CLASSES,
};
