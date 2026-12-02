#!/usr/bin/env python3
"""tests/test_graph.py — THE KNOWLEDGE GRAPH v1 (K5 of
HIVV_KNOWLEDGE_OBSERVATORY_PLAN.md): edges for WHY and change-impact.

Covers:
  · migration 050: idempotent shape, the CLOSED kind vocabulary (carried
    in full — the 017/031 lesson), relation shape-check, the four indexes
  · the server mount pin (deleting the mount line fails only this)
  · the JS laws via node (the deploy gate is PYTEST — these pins are what
    actually gates a deploy): validate-at-the-door, idempotent append,
    evidence on every projected edge, depth-capped cycle-safe walks,
    local-first (pool === null), and law 4 — no principal/prompt in code

No network, no $HOME writes, no database.
"""
import json
import re
import subprocess
import unittest
from pathlib import Path

REPO = Path(__file__).resolve().parent.parent
API = REPO / "api"
MIGRATION = API / "migrations" / "050_hivv_graph_edges.sql"
GRAPH_JS = API / "lib" / "graph.js"
SERVER_JS = API / "server.js"


def _node(script: str):
    """Run a node script (cwd=api) and return its parsed JSON output."""
    proc = subprocess.run(
        ["node", "-e", script],
        cwd=str(API), capture_output=True, text=True, timeout=60,
    )
    if proc.returncode != 0:
        raise AssertionError(f"node failed ({proc.returncode}): {proc.stderr[-2000:]}")
    out = proc.stdout.strip()
    if not out:
        raise AssertionError("node produced no output")
    return json.loads(out)


class MigrationShape(unittest.TestCase):
    """050 must be idempotent and complete — deploy ABORTS on a failing
    migration, so the file itself is the contract."""

    def setUp(self):
        self.sql = MIGRATION.read_text()

    def test_exists_and_is_the_next_number(self):
        nums = sorted(int(p.name.split("_")[0]) for p in (API / "migrations").glob("*.sql"))
        self.assertIn(50, nums, "050_hivv_graph_edges.sql must exist")
        # contiguity: no gaps around it (the observed-number lesson)
        gaps = [n for n in range(1, max(nums) + 1) if n not in nums]
        self.assertEqual(gaps, [], f"migration numbers have gaps: {gaps}")

    def test_idempotent_and_bounded(self):
        self.assertIn("CREATE TABLE IF NOT EXISTS hivv_graph_edges", self.sql)
        self.assertIn("PRIMARY KEY (src_kind, src_id, dst_kind, dst_id, relation)", self.sql)
        # law 5: the table cannot grow a row with an empty id
        self.assertIn("src_id <> ''", self.sql)

    def test_the_kind_vocabulary_is_closed_and_complete(self):
        # The full spine from the plan §9 plus its side objects — and the
        # CHECK must name EVERY one of them (a subset would refuse legal
        # edges; the 017/031 lesson: carry vocabulary forward in full).
        for kind in ["human", "identity", "agent", "task", "routing", "node",
                     "model", "tool", "result", "memory", "home", "project",
                     "permission", "policy", "repository", "event", "evidence",
                     "card", "request", "match", "proposal"]:
            self.assertIn(f"'{kind}'", self.sql, f"kind vocabulary missing {kind}")
        self.assertIn("chk_graph_src_kind", self.sql)
        self.assertIn("chk_graph_dst_kind", self.sql)

    def test_relation_is_shape_checked_not_vocabulary(self):
        # law 4 of graph.js: verbs are prose, kinds are the joins
        self.assertIn("relation ~ '^[a-z][a-z0-9_]*$'", self.sql)

    def test_the_four_indexes_exist(self):
        for idx in ["idx_graph_edges_src", "idx_graph_edges_dst",
                    "idx_graph_edges_obs", "idx_graph_edges_ev"]:
            self.assertIn(idx, self.sql, f"missing {idx}")

    def test_no_principal_or_prompt_column(self):
        # law 4: ids and relations only — the memory-value law, applied
        stripped = re.sub(r"--.*", "", self.sql)
        self.assertNotRegex(stripped, r"\b(principal|prompt)\b",
                            "migration 050 stores no principal/prompt column")


class ServerMount(unittest.TestCase):
    def test_graph_routes_are_mounted(self):
        src = SERVER_JS.read_text()
        self.assertIn("app.use('/api/graph'", src,
                      "the graph door must be mounted (delete the line and only this fails)")
        self.assertIn("require('./lib/graph').start(pool)", src,
                      "the projector must be wired to the pool at boot")


class JsLaws(unittest.TestCase):
    """The laws ride node because pytest is the deploy gate."""

    def test_validate_at_the_door(self):
        out = _node(r"""
const g = require('./lib/graph');
const bad = [
  [{src_kind:'nope',src_id:'x',dst_kind:'node',dst_id:'y',relation:'r'},'src_kind'],
  [{src_kind:'node',src_id:'bad id',dst_kind:'node',dst_id:'y',relation:'r'},'src_id'],
  [{src_kind:'request',src_id:'not-a-uuid',dst_kind:'node',dst_id:'y',relation:'r'},'src_id'],
  [{src_kind:'node',src_id:'y',dst_kind:'node',dst_id:'z',relation:'UPPER'},'relation'],
  [{src_kind:'node',src_id:'y',dst_kind:'node',dst_id:'z',relation:'r',weight:9},'weight'],
];
const results = bad.map(([e, f]) => {
  const v = g.validateEdge(e);
  return { ok: v.ok, field: v.field || null, want: f };
});
console.log(JSON.stringify(results));
""")
        for row in out:
            self.assertFalse(row["ok"], f"must refuse: {row}")
            self.assertEqual(row["field"], row["want"], f"refusal names the field: {row}")

    def test_append_is_idempotent_and_rejections_report(self):
        out = _node(r"""
process.env.HIVV_DATA_DIR = require('os').tmpdir() + '/hivv-graph-pytest-' + Date.now();
const g = require('./lib/graph');
(async () => {
  const edge = {src_kind:'node',src_id:'a',dst_kind:'model',dst_id:'m',relation:'serves'};
  await g.append([edge]);
  await g.append([edge]);
  const r = await g.append([
    {src_kind:'node',src_id:'a',dst_kind:'model',dst_id:'m',relation:'serves'},
    {src_kind:'node',src_id:'bad id',dst_kind:'model',dst_id:'m',relation:'serves'},
  ]);
  const s = await g.stats();
  console.log(JSON.stringify({ total: s.total, appended2: r.appended,
                               rejected: r.rejected.length,
                               rejected_field: r.rejected[0].field }));
})().catch((e) => { console.error(e); process.exit(1); });
""")
        self.assertEqual(out["total"], 1, "same edge twice is ONE edge")
        self.assertEqual(out["appended2"], 1, "the valid one appends")
        self.assertEqual(out["rejected"], 1, "the invalid one is reported")
        self.assertEqual(out["rejected_field"], "src_id")

    def test_walks_are_capped_and_cycle_safe(self):
        out = _node(r"""
process.env.HIVV_DATA_DIR = require('os').tmpdir() + '/hivv-graph-pytest-' + Date.now();
const g = require('./lib/graph');
(async () => {
  await g.append([
    {src_kind:'node',src_id:'a',dst_kind:'node',dst_id:'b',relation:'peers_with',evidence_ref:'1'},
    {src_kind:'node',src_id:'b',dst_kind:'node',dst_id:'a',relation:'peers_with',evidence_ref:'2'},
    {src_kind:'node',src_id:'a',dst_kind:'node',dst_id:'c',relation:'peers_with',evidence_ref:'3'},
  ]);
  const why = await g.why('node', 'a', { depth: 4 });
  const impact = await g.impact('node', 'c');
  const bad = await g.why('nonsense', 'x');
  console.log(JSON.stringify({
    why_nodes: why.nodes.map((n) => n.id).sort(),
    impact_nodes: impact.nodes.map((n) => n.id).sort(),
    why_edges_have_evidence: why.edges.every((e) => !!e.evidence_ref),
    bad_ok: bad.ok, bad_error: bad.error,
  }));
})().catch((e) => { console.error(e); process.exit(1); });
""")
        self.assertEqual(out["why_nodes"], ["a", "b", "c"], "cycle visited once each")
        # inbound from c: c ← a (a→c), then a ← b (b→a) — three nodes, once each
        self.assertEqual(out["impact_nodes"], ["a", "b", "c"], "inbound walk from c")
        self.assertTrue(out["why_edges_have_evidence"], "every edge auditable (law 2)")
        self.assertFalse(out["bad_ok"], "unknown kind refused")
        self.assertIn("unknown kind", out["bad_error"])

    def test_projector_mappings_are_honest(self):
        out = _node(r"""
process.env.HIVV_DATA_DIR = require('os').tmpdir() + '/hivv-graph-pytest-' + Date.now();
const g = require('./lib/graph');
const claimed = g.edgesFromEvent({ id:'evt_'+'a'.repeat(24), kind:'task.claimed', ts:1,
  ids:{ task_id:'tsk_0123456789abcdef0123' }, attrs:{ worker:'ashy' } });
const routed = g.edgesFromEvent({ id:'evt_'+'b'.repeat(24), kind:'routing.decided', ts:1,
  ids:{ request_id:'550e8400-e29b-41d4-a716-446655440000' },
  attrs:{ node:'yalla', model:'gemma-4' } });
const prov = g.edgesFromProvenance({ request_id:'550e8400-e29b-41d4-a716-446655440000',
  answered_by_node:'yalla', model:'gemma-4', route_mode:'balanced' });
const none = g.edgesFromEvent({ id:'evt_'+'c'.repeat(24), kind:'node.status_changed',
  ids:{}, attrs:{} });
console.log(JSON.stringify({
  claimed: claimed.length, claimed_rel: claimed[0] && claimed[0].relation,
  routed: routed.length,
  routed_all_valid: [...claimed, ...routed, ...prov].every((e) => g.validateEdge(e).ok),
  prov: prov.length, none: none.length,
  no_evidence: [...claimed, ...routed, ...prov].filter((e) => !e.evidence_ref).length,
}));
""")
        self.assertEqual(out["claimed"], 1)
        self.assertEqual(out["claimed_rel"], "claimed_by")
        # decided_by + selected + routed_to + used_model = 4
        self.assertEqual(out["routed"], 4, "request→event→node, request→node, event→model")
        self.assertEqual(out["prov"], 3, "answered_by, used_model, routed_in_mode")
        self.assertEqual(out["none"], 0, "an unrelated event maps to nothing")
        self.assertTrue(out["routed_all_valid"], "projected shapes pass the door")
        self.assertEqual(out["no_evidence"], 0, "law 2: evidence on every edge")

    def test_local_first_ring_survives_a_restart(self):
        out = _node(r"""
const fs = require('fs'); const os = require('os'); const path = require('path');
process.env.HIVV_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'hivv-graph-restart-'));
const g = require('./lib/graph');
(async () => {
  await g.append([{ src_kind:'home', src_id:'local_abcd1234', dst_kind:'node',
                    dst_id:'ashy', relation:'hosts', evidence_ref:'evt_'+'7'.repeat(24) }]);
  g._reset();
  const empty = await g.stats();
  g._loadRing();
  const back = await g.stats();
  console.log(JSON.stringify({ empty: empty.total, back: back.total, source: back.source }));
})().catch((e) => { console.error(e); process.exit(1); });
""")
        self.assertEqual(out["empty"], 0, "reset forgets the memory ring")
        self.assertEqual(out["back"], 1, "the file brings it back")
        self.assertEqual(out["source"], "ring")


if __name__ == "__main__":
    unittest.main()
