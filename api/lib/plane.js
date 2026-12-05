// api/lib/plane.js — control plane vs data plane (HIVV_PRIVATE_MESH_PLAN C7).
//
// WHY THIS SPLIT EXISTS
// ─────────────────────
// HIVV can run a PUBLIC network while a PRIVATE company instance sits beside
// it. That only stays safe if the two are separated by something stronger
// than a convention — otherwise a discovery door grows one more field, and a
// company's internal topology is being published to anyone who asks.
//
//   CONTROL PLANE — may be relatively public.
//     which nodes exist · what they offer · approximate performance · trust ·
//     availability · liveness. Coordinates. Needs NO private content.
//
//   DATA PLANE — carries the actual work, classified per job.
//     prompts · documents · memory · embeddings · encrypted payloads ·
//     intermediate results · credentials. Follows the job's privacy level.
//
// THE LAW
// ───────
//   P1  UNKNOWN => DATA. A path we cannot classify is treated as carrying
//       private content and requires authentication. The failure mode of the
//       other choice — defaulting to "probably public" — is the one that
//       leaks, because new routes are added by people who have not read this
//       file.
//   P2  CONTROL PLANE NEVER READS PRIVATE CONTENT. A control-plane door must
//       not touch memory, prompts, documents or keys. If it needs data, it is
//       misclassified.
//   P3  DISCOVERY IS NOT AN ACCOUNTABILITY VEHICLE. The public doors report
//       CAPACITY and HEALTH. They never report WHO asked, what they asked,
//       or anything stored about them.
//   P4  THE PRIVATE INSTANCE IS NOT A HIVE NODE. On a company install the
//       discovery surface must not advertise membership of a network this box
//       has deliberately not joined.
//   P5  FAIL CLOSED, WITH A REASON. A refusal names the plane and the path,
//       so an operator can fix the classification instead of guessing.

'use strict';

// Ordered most-specific first: the first match wins, so a path appearing in
// two lists is resolved by the more precise rule.
const RULES = Object.freeze([
  // CONTROL — capacity and health, safe to publish
  { plane: 'control', re: /^\/api\/health(?:\/|$)/ },
  { plane: 'control', re: /^\/api\/public\// },
  { plane: 'control', re: /^\/(?:api\/hivv\/stats|api\/hive\/stats)$/ },
  { plane: 'control', re: /^\/api\/observatory\// },
  { plane: 'control', re: /^\/api\/capabilities(?:\/|$)/ },
  { plane: 'control', re: /^\/api\/control\/(?:nodes|stats|metrics)/ },
  { plane: 'control', re: /^\/api\/hive\/(?:leaderboard|goal|events)/ },
  { plane: 'control', re: /^\/api\/partner\// },
  { plane: 'control', re: /^\/\.well-known\// },
  { plane: 'control', re: /^\/\.bridge\// },
  { plane: 'control', re: /^\/(?:ai\.txt|robots\.txt|openapi\.yaml|favicon\.svg)$/ },
  { plane: 'control', re: /^\/api\/pulse\/(?:status|forecast|schedule)/ },
  // Posture doors: they report the CONFIGURATION of this box, never stored
  // content — and they are auth-exempt by design (session B's installer and
  // hivv company probe them before a token exists). /api/privacy/audit stays
  // DATA: it reveals attempted destinations, which is behavioural data.
  { plane: 'control', re: /^\/api\/privacy\/(?:status|egress|manifest)/ },
  // The SAME router serves both prefixes, so status/egress/manifest are
  // control under either — classifying /api/company/status as data was a
  // bug in the map, not in the door.
  { plane: 'control', re: /^\/api\/company\/(?:status|egress|manifest)$/ },

  // DATA — carries content, credentials or identity
  { plane: 'data', re: /^\/v1\// },
  { plane: 'data', re: /^\/api\/chat(?:\/|$)/ },
  { plane: 'data', re: /^\/api\/memory\// },
  { plane: 'data', re: /^\/api\/mind\// },
  { plane: 'data', re: /^\/api\/company\// },
  { plane: 'data', re: /^\/api\/privacy\/audit/ },
  { plane: 'data', re: /^\/api\/auth\// },
  { plane: 'data', re: /^\/api\/keys(?:\/|$)/ },
  { plane: 'data', re: /^\/api\/provenance\// },
  { plane: 'data', re: /^\/api\/files\// },
  { plane: 'data', re: /^\/api\/agents(?:\/|$)/ },
  { plane: 'data', re: /^\/api\/a2a(?:\/|$)/ },
  { plane: 'data', re: /^\/mcp(?:\/|$)/ },
]);

/**
 * Classify a request path. Pure, synchronous, no I/O.
 * @returns {{plane:'control'|'data', publicSafe:boolean, reason:string}}
 */
function classify(path) {
  const p = String(path || '').split('?')[0];
  if (!p || p[0] !== '/') {
    return { plane: 'data', publicSafe: false, reason: 'P1: unclassifiable path defaults to data' };
  }
  for (const r of RULES) {
    if (r.re.test(p)) {
      const isControl = r.plane === 'control';
      return {
        plane: r.plane,
        publicSafe: isControl,
        reason: isControl ? 'control plane — capacity and health only' : 'data plane — classified',
      };
    }
  }
  // P1: unknown => data. This is the whole point of the default.
  return { plane: 'data', publicSafe: false, reason: 'P1: unknown path defaults to data' };
}

/** True when a PUBLIC discovery door may serve this path. */
function isPublicSafe(path) { return classify(path).publicSafe; }

/**
 * The P2 assertion, for use inside a control-plane handler: refuses if the
 * handler is about to touch something private. Call it BEFORE reading, so the
 * refusal happens before any data is in scope.
 * @returns {{ok:boolean, problem?:string}}
 */
function assertNoPrivateContent(handlerName, { touches = [] } = {}) {
  const PRIVATE = ['memory', 'prompt', 'document', 'embedding', 'secret', 'key', 'credential'];
  const bad = PRIVATE.filter((s) => touches.some((t) => String(t).toLowerCase().includes(s)));
  if (bad.length) {
    return {
      ok: false,
      problem: 'P2: control-plane handler ' + handlerName + ' reads private content ('
        + bad.join(', ') + ') — it is misclassified, or the content must stop being read here',
    };
  }
  return { ok: true };
}

/**
 * The P4 assertion: on a company install the discovery surface must not
 * advertise membership of a network this box has not joined.
 * @returns {{ok:boolean, problem?:string}}
 */
function assertNoHiveMembership(payload, { edition } = {}) {
  if (edition !== 'company') return { ok: true };
  const text = JSON.stringify(payload || {});
  if (/"hive"\s*:\s*true/.test(text) || /"joined"\s*:\s*true/.test(text)) {
    return {
      ok: false,
      problem: 'P4: a company instance is advertising hive membership it does not have',
    };
  }
  return { ok: true };
}

/**
 * P5: a refusal an operator can act on. Never a bare boolean — say which
 * plane, which path, and what would make it legal.
 */
function refuse(path) {
  const c = classify(path);
  return {
    ok: false,
    status: 404,
    error: 'plane_refused',
    path,
    plane: c.plane,
    reason: c.reason,
    fix: c.plane === 'control'
      ? 'this path IS control-plane; the refusal is coming from somewhere else'
      : 'this path carries private content — it needs authentication, or it is misclassified as public',
  };
}

module.exports = {
  RULES,
  classify,
  isPublicSafe,
  assertNoPrivateContent,
  assertNoHiveMembership,
  refuse,
};
