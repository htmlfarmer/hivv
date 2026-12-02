// api/lib/obs-correlate.js — THE CORRELATION PASS (K3.2 of
// HIVV_KNOWLEDGE_OBSERVATORY_PLAN.md).
//
// The example from the plan, made mechanical:
//
//   API LATENCY INCREASE ─┬─ Database latency increased
//                         ├─ Queue depth increased
//                         ├─ Node B became unavailable
//                         ├─ Router shifted traffic
//                         └─ Remaining nodes saturated
//                         → ONE incident, five sources
//
// A pure function over items — no database, no clock of its own (the caller
// supplies ts), no model. Deterministic: the same input always yields the
// same groups, so a test can pin the behaviour rather than a probability.
//
// ── THE LAW (plan §0 law 6) ────────────────────────────────────────────────
// **A group exists only because of evidence.** Every union records WHY it
// happened, and a group with no evidence cannot be constructed — union()
// takes an evidence object and refuses null. Similarity alone never merges:
// "these look related" is five findings, not one incident.
//
// Three evidence types, strongest first:
//   shared_id      — the same trace/task/request id (exact, not fuzzy)
//   same_component — same component inside the time window
//   dependency     — related components inside the time window, with the
//                    DEPENDENCY PATH attached (obs-deps.related)
//
// Singletons are NOT groups. A lone finding is returned as-is in
// `ungrouped` — inflating size-1 groups would make every list look like a
// correlation engine.

'use strict';

const obsDeps = require('./obs-deps');

const ID_KEYS = ['trace_id', 'task_id', 'request_id', 'node_id'];

/**
 * Union-find over n items. BOTH the parent array and find() come from here —
 * a second parent array would desynchronise them and union() would write
 * into an array find() never reads (found by reading, caught by tests).
 */
function _makeSets(n) {
  const parent = Array.from({ length: n }, (_, i) => i);
  const find = (i) => {
    while (parent[i] !== i) { parent[i] = parent[parent[i]]; i = parent[i]; }
    return i;
  };
  return { parent, find };
}

/**
 * Group items that share evidence.
 *
 * @param {Array<object>} items — each may carry:
 *   id            (string, unique-ish; falls back to index)
 *   component     (string, a dep-registry id — optional)
 *   ts            (epoch ms — optional; without it, only shared-id applies)
 *   trace_id / task_id / request_id / node_id  (optional correlation ids)
 *   …anything else, passed through untouched
 * @param {object} opts {window_ms} — default 5 minutes
 * @returns {{groups:Array, ungrouped:Array, law:string}}
 *   group = {size, members[], components[], span_ms, evidence[]}
 *   evidence entry = {type, ...detail}
 */
function correlate(items, opts = {}) {
  const windowMs = Math.max(0, Number(opts.window_ms) || 5 * 60 * 1000);
  const list = Array.isArray(items) ? items : [];
  const { parent, find } = _makeSets(list.length);
  const union = (a, b, evidence) => {
    // LAW: no evidence, no union. This is the whole engine's honesty.
    if (!evidence || !evidence.type) return;
    const ra = find(a); const rb = find(b);
    if (ra === rb) {
      // already one group — attach the extra evidence to the root
      groups.get(ra).evidence.push(evidence);
      return;
    }
    parent[rb] = ra;
    groups.get(ra).members.push(...groups.get(rb).members);
    groups.get(ra).evidence.push(...groups.get(rb).evidence, evidence);
    groups.get(rb).merged = true;
  };

  const groups = new Map();
  list.forEach((it, i) => groups.set(i, {
    members: [i], evidence: [], merged: false,
  }));

  // 1) SHARED IDS — exact, window-independent (a trace spans minutes)
  for (const key of ID_KEYS) {
    const byVal = new Map();
    list.forEach((it, i) => {
      const v = it ? it[key] : null;
      if (!v) return;
      const k = String(v);
      if (!byVal.has(k)) byVal.set(k, []);
      byVal.get(k).push(i);
    });
    for (const [val, idxs] of byVal) {
      for (let j = 1; j < idxs.length; j++) {
        union(idxs[0], idxs[j], { type: 'shared_id', key, value: val });
      }
    }
  }

  // 2) TIME + COMPONENT — same or dependency-related, inside the window
  for (let i = 0; i < list.length; i++) {
    for (let j = i + 1; j < list.length; j++) {
      const a = list[i]; const b = list[j];
      if (!a || !b) continue;
      if (find(i) === find(j)) continue;         // already one story
      if (typeof a.ts !== 'number' || typeof b.ts !== 'number') continue;
      if (Math.abs(a.ts - b.ts) > windowMs) continue;

      const ca = a.component || null;
      const cb = b.component || null;
      if (ca && cb && ca === cb) {
        union(i, j, { type: 'same_component', component: ca,
                      window_ms: windowMs });
        continue;
      }
      if (ca && cb) {
        const rel = obsDeps.related(ca, cb);
        if (rel.connected && rel.hops > 0) {
          union(i, j, { type: 'dependency', path: rel.path, hops: rel.hops,
                        window_ms: windowMs });
        }
      }
    }
  }

  // 3) ASSEMBLE — only real (size >= 2) groups; singletons stay ungrouped
  const out = [];
  const ungrouped = [];
  const seen = new Set();
  list.forEach((it, i) => {
    if (!it) return;                          // null members were skipped by
    const root = find(i);                     // every rule; skip them here too
    if (seen.has(root)) return;
    seen.add(root);
    const g = groups.get(root);
    if (g.members.length < 2) {
      ungrouped.push(it);
      return;
    }
    const members = g.members.map((idx) => list[idx]);
    const tsList = members.map((m) => m.ts).filter((t) => typeof t === 'number');
    const comps = [...new Set(members.map((m) => m.component).filter(Boolean))];
    out.push({
      size: g.members.length,
      members,
      components: comps,
      span_ms: tsList.length >= 2 ? Math.max(...tsList) - Math.min(...tsList) : null,
      evidence: _dedupeEvidence(g.evidence),
    });
  });
  out.sort((a, b) => b.size - a.size);

  return {
    groups: out,
    ungrouped,
    law: 'a group exists only because of evidence — shared id, same component, '
      + 'or a dependency path inside the window; similarity alone never merges',
  };
}

/** The same shared_id unioned twice is one piece of evidence, not two. */
function _dedupeEvidence(list) {
  const seen = new Set();
  const out = [];
  for (const e of list || []) {
    const key = e.type === 'shared_id' ? `${e.type}:${e.key}:${e.value}`
      : e.type === 'same_component' ? `${e.type}:${e.component}`
      : `${e.type}:${(e.path || []).join('>')}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(e);
  }
  return out;
}

module.exports = { correlate };
