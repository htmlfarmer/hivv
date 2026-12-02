// api/lib/obs-deps.js — THE DEPENDENCY REGISTRY (K3.1 of
// HIVV_KNOWLEDGE_OBSERVATORY_PLAN.md; observatory plan task 8).
//
// WHY THIS EXISTS: the observatory could say "these five things are wrong"
// but never "these five things are ONE thing". Correlation needs a shared
// vocabulary of what depends on what — today that knowledge lives as a
// comment in obs-health.js and nowhere else.
//
// ONE SOURCE, NO DRIFT: the component graph is READ from obs-health's
// COMPONENTS (the same table the SYSTEM door renders). A second copy here
// would drift within a week, and a hive whose health door and correlation
// engine disagree about the architecture has lost the right to explain
// itself. This module adds the two things obs-health does not need:
//
//   1. componentOfFinding() — which component an advice/alert kind is ABOUT;
//   2. related()             — are two components connected, and by WHAT path.
//
// LOCAL-FIRST: no database, no network — the registry is static knowledge
// plus an in-memory seam for edges learned later (observed co-movement
// rides K5's hivv_graph_edges; this file never grows a table of its own).

'use strict';

const obsHealth = require('./obs-health');

/**
 * The live component graph — read from obs-health, never copied.
 * @returns {Array<{id, name, depends_on, group}>}
 */
function components() {
  return (obsHealth.COMPONENTS || []).map((c) => ({
    id: c.id,
    name: c.name,
    depends_on: (c.depends_on || []).slice(),
    group: c.group || null,
  }));
}

/**
 * Which component an advice/alert finding is ABOUT.
 *
 * The slo kinds carry their metric id ('chat.availability') — the PREFIX
 * is the component. Kinds without a natural home map to the closest real
 * component; an unknown kind maps to null and is simply never grouped by
 * dependency (it can still group by shared id or same-component time).
 *
 * @param {object} f a finding {kind, id?}
 * @returns {string|null} a COMPONENTS id, or null
 */
function componentOfFinding(f) {
  if (!f || typeof f !== 'object') return null;
  const kind = String(f.kind || '');
  if (kind === 'slo') {
    const id = String(f.id || '');              // 'slo.chat.availability'
    const prefix = id.replace(/^slo\./, '').split('.')[0];
    if (prefix === 'chat') return 'chat';
    if (prefix === 'tool') return 'toolkit';
    if (prefix === 'relay') return 'queue';
    return 'gateway';
  }
  switch (kind) {
    case 'guard': return 'bees';                // signals are about bees
    case 'fleet': return 'bees';
    case 'latency': return 'chat';              // request latency lives on chat
    case 'policy': return 'gateway';            // the gate sits in the gateway
    case 'pulse': return 'orchestrator';        // forecasts feed scheduling
    default: return null;
  }
}

/** Adjacency: child -> its depends_on parents (both directions walked). */
function _adj() {
  const map = new Map();
  for (const c of components()) {
    if (!map.has(c.id)) map.set(c.id, new Set());
    for (const p of c.depends_on) {
      map.get(c.id).add(p);
      if (!map.has(p)) map.set(p, new Set());
      map.get(p).add(c.id);
    }
  }
  return map;
}

/**
 * Are two components connected in the dependency graph, and by what path?
 *
 * UNDIRECTED on purpose: 'chat depends on gateway' means a gateway problem
 * shows up on chat AND a chat problem is a gateway question — correlation
 * wants either direction. The path is returned as EVIDENCE (law 6): a
 * group that merges two findings must be able to say why.
 *
 * The universal substrate ('host') is deliberately NOT a free connector:
 * everything stands on host, so treating host-sharing as a relation would
 * merge the entire hive into one incident. Paths THROUGH host still count
 * when they are short (<= maxHop), because database -> host -> gateway is
 * a real two-hop story; what must not happen is every pair meeting at host
 * as a hub of degree N.
 *
 * @param {string} a component id
 * @param {string} b component id
 * @param {number} maxHop longest path considered related (default 3)
 * @returns {{connected:boolean, path:Array<string>|null, hops:number}}
 */
function related(a, b, maxHop = 3) {
  if (!a || !b) return { connected: false, path: null, hops: null };
  if (a === b) return { connected: true, path: [a], hops: 0 };
  const adj = _adj();
  if (!adj.has(a) || !adj.has(b)) return { connected: false, path: null, hops: null };
  // BFS for the shortest undirected path
  const prev = new Map([[a, null]]);
  const queue = [a];
  while (queue.length) {
    const cur = queue.shift();
    if (cur === b) break;
    const depth = (() => { let d = 0; let n = cur; while (prev.get(n) !== null) { n = prev.get(n); d++; } return d; })();
    if (depth >= maxHop) continue;
    for (const nb of adj.get(cur) || []) {
      if (prev.has(nb)) continue;
      prev.set(nb, cur);
      queue.push(nb);
    }
  }
  if (!prev.has(b)) return { connected: false, path: null, hops: null };
  const path = [];
  for (let n = b; n !== null; n = prev.get(n)) path.unshift(n);
  return { connected: true, path, hops: path.length - 1 };
}

/** Every component id (cheap helper for callers that need the vocabulary). */
function componentIds() {
  return components().map((c) => c.id);
}

module.exports = { components, componentOfFinding, related, componentIds };
