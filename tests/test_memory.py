#!/usr/bin/env python3
"""tests/test_memory.py — HIVV-MEMORY (HIVV_MEMORY_PLAN.md): universal
persistent memory for humans and AIs.

Covers:
  · migration 042: idempotent shape, seven tables, capability rows
  · the lockstep law: SQL <-> BUILTIN_CAPABILITIES <-> TOOL_CAPS <==
    ml/hivv_net/snapshot.py (drift turns this file red)
  · the CLI: dispatch, help, forgiving search default (NEVER chat),
    remember body contract (no field outside the sanitizer's contract)
  · the server mount (deleting the mount line fails only this)
  · the JS laws via node (pytest is the deploy gate — these pins are what
    actually gates a deploy):
      law 1  a forged 'principal' is REFUSED at the door, never stored
      law 2  cross-principal reads are 404 in get AND list AND search
      law 3  corrections append before/after; delete leaves a tombstone
             whose content is GONE
      law 4  verification without grounds is refused (verify_needs_basis)
      law 5  local-first: the whole round trip works with NO database
      law 9  search reports which engine answered; context respects budget
      gate wiring: routes name the right capability per door (source shape
             — NEVER a hardcoded verdict: the policy is read, not assumed)

No network, no $HOME writes. DB-backed laws skip cleanly when postgres is
absent (the local-install CI has none).
"""
import importlib.util
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

REPO = Path(__file__).resolve().parent.parent
API = REPO / "api"
CLI = REPO / "public_html" / "hivv-cli.py"
MIGRATION = API / "migrations" / "042_hivv_memory.sql"


def _node(script: str, timeout=60):
    """Run a node script (cwd=api) and return its parsed JSON output."""
    env = dict(os.environ)
    # a fresh worktree has no node_modules — borrow the gateway's
    gw_nm = "/var/www/vhosts/hivv.org/api/node_modules"
    if not (API / "node_modules").exists() and os.path.isdir(gw_nm):
        env["NODE_PATH"] = gw_nm
    proc = subprocess.run(
        ["node", "-e", script],
        cwd=str(API), capture_output=True, text=True,
        timeout=timeout, env=env,
    )
    if proc.returncode != 0:
        raise AssertionError(f"node failed ({proc.returncode}): {proc.stderr[-2000:]}")
    out = proc.stdout.strip()
    if not out:
        raise AssertionError("node produced no output")
    return json.loads(out)


def _load_cli():
    spec = importlib.util.spec_from_file_location("hivvcli_memory", CLI)
    mod = importlib.util.module_from_spec(spec)
    sys.modules["hivvcli_memory"] = mod
    spec.loader.exec_module(mod)
    return mod


class MigrationShape(unittest.TestCase):
    """042 must be idempotent and complete — deploy ABORTS on a failed
    migration (Known Issue 6), so the file itself is the contract."""

    def setUp(self):
        self.sql = MIGRATION.read_text()

    def test_all_seven_tables_idempotent(self):
        for table in ("hivv_mem_items", "hivv_mem_events", "hivv_mem_evidence",
                      "hivv_mem_relations", "hivv_mem_scopes", "hivv_mem_access",
                      "hivv_mem_feedback"):
            self.assertRegex(self.sql, rf"CREATE TABLE IF NOT EXISTS {table}")

    def test_every_index_is_idempotent(self):
        for line in self.sql.splitlines():
            if "CREATE INDEX" in line or "CREATE UNIQUE INDEX" in line:
                self.assertIn("IF NOT EXISTS", line,
                              f"index line would abort the deploy on a re-run: {line.strip()}")

    def test_events_have_no_fk_cascade(self):
        """law 3: deleting an item must NOT eat its history — the events
        table deliberately carries no FK to hivv_mem_items."""
        events_block = self.sql.split("hivv_mem_events")[1].split(");")[0]
        self.assertNotIn("REFERENCES", events_block)

    def test_capabilities_with_full_shape(self):
        for key in ("memory.write", "memory.discover", "memory.share"):
            self.assertIn(f"'{key}'", self.sql)
        # full 008 shape: tier + default_verdict + requires_consent present
        self.assertIn("default_verdict, requires_consent", self.sql)

    def test_bodies_are_bounded_in_schema(self):
        self.assertIn("char_length(body) <= 32000", self.sql)
        self.assertIn("char_length(title) BETWEEN 1 AND 200", self.sql)

    def test_scope_key_parity_check(self):
        """personal/home carry no scope_key; the others must."""
        self.assertIn("CHECK ((scope IN ('personal','home')) = (scope_key IS NULL))", self.sql)


class MirrorLockstep(unittest.TestCase):
    """SQL <-> BUILTIN_CAPABILITIES <-> TOOL_CAPS <-> snapshot.py. The
    039 mind lesson: a capability that exists in only one place is a gate
    nobody can see."""

    def test_three_keys_in_sql_and_builtin(self):
        sql = MIGRATION.read_text()
        caps = (API / "lib" / "capabilities.js").read_text()
        for key in ("memory.write", "memory.discover", "memory.share"):
            self.assertIn(f"'{key}'", sql, f"{key} missing from 042")
            self.assertIn(f"key: '{key}'", caps, f"{key} missing from BUILTIN_CAPABILITIES")

    def test_mirror_carries_tier_and_verdict(self):
        caps = (API / "lib" / "capabilities.js").read_text()
        self.assertIn("key: 'memory.share', label: 'HIVV-MEMORY — share memories', tier: 'side-effect'",
                      caps)
        self.assertIn("default_verdict: 'ask'", caps.split("memory.share")[1][:200])

    def test_tool_caps_mirror_snapshot_py(self):
        """TOOL_CAPS in capabilities.js == the Python mirror (strict dict
        equality — the test_hivv_net parity test would also catch this, but
        the failure should point HERE first)."""
        js = _node("console.log(JSON.stringify(require('./lib/capabilities.js').TOOL_CAPS))")
        sys.path.insert(0, str(API.parent / "ml"))
        try:
            from hivv_net import snapshot
            self.assertEqual(js, snapshot.TOOL_CAPS,
                             "python TOOL_CAPS drifted from capabilities.js")
        finally:
            sys.path.pop(0)

    def test_knowledge_tool_maps_to_memory_discover(self):
        js = _node("console.log(JSON.stringify(require('./lib/capabilities.js').toolToCap('knowledge')))")
        self.assertEqual(js, "memory.discover")


class CliSurface(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.cli = _load_cli()

    def test_dispatch_resolves_to_cmd_memory(self):
        self.assertIs(self.cli.COMMANDS.get("memory"), self.cli.cmd_memory)

    def test_help_table_lists_memory(self):
        src = CLI.read_text()
        self.assertIn('"memory":', src)
        self.assertIn("HIVV-MEMORY", src)
        self.assertIn("signed identity", src)   # the help tells the truth

    def test_parser_takes_raw_words(self):
        parser = self.cli.build_parser()
        args = parser.parse_args(["memory", "relay", "lease", "recovery"])
        self.assertEqual(args.words, ["relay", "lease", "recovery"])

    def test_bare_memory_prints_help_and_never_chats(self):
        import io
        import contextlib
        calls = []
        self.cli.http = lambda *a, **k: calls.append(a) or (200, {})
        parser = self.cli.build_parser()
        buf = io.StringIO()
        with contextlib.redirect_stdout(buf):
            self.cli.cmd_memory(parser.parse_args(["memory"]))
        self.assertIn("HIVV-MEMORY", buf.getvalue())
        self.assertEqual(calls, [], "a bare 'hivv memory' must not call anything")

    def test_unknown_words_become_a_search_never_chat(self):
        calls = []
        def fake_http(method, path, **kw):
            calls.append((method, path, kw.get("body")))
            return 200, {"engine": "fts", "count": 0, "items": [], "identified": False}
        self.cli.http = fake_http
        import io
        import contextlib
        parser = self.cli.build_parser()
        buf = io.StringIO()
        with contextlib.redirect_stdout(buf):
            self.cli.cmd_memory(parser.parse_args(
                ["memory", "distributed", "scheduling", "approaches"]))
        self.assertEqual(len(calls), 1, "unknown words must become exactly one search")
        self.assertEqual(calls[0][1], "/api/memory/search")
        self.assertEqual(calls[0][2]["q"], "distributed scheduling approaches")

    def test_remember_builds_only_contract_fields(self):
        calls = []
        def fake_http(method, path, **kw):
            calls.append((method, path, kw.get("body")))
            return 201, {"ok": True, "item": {"item_id": "x", "scope": "personal",
                                              "status": "proposed", "title": "T"}}
        self.cli.http = fake_http
        import io
        import contextlib
        parser = self.cli.build_parser()
        buf = io.StringIO()
        with contextlib.redirect_stdout(buf):
            self.cli.cmd_memory(parser.parse_args([
                "memory", "remember", "--title", "Leases beat locks",
                "--body", "A crashed bee must not block the hive.",
                "--category", "procedural", "--tag", "relay"]))
        body = calls[0][2]
        self.assertEqual(calls[0][1], "/api/memory/remember")
        self.assertEqual(body["title"], "Leases beat locks")
        self.assertEqual(body["category"], "procedural")
        self.assertEqual(body["tags"], ["relay"])
        # no field outside the sanitizer's contract ever leaves the CLI
        for forbidden in ("principal", "item_id", "status", "search_tsv",
                          "created_at", "value"):
            self.assertNotIn(forbidden, body, f"{forbidden} must never be sent")

    def test_verify_requires_basis_flag(self):
        # flags are parsed by the INNER parser at dispatch (cmd_memory), the
        # same two-stage shape as hivv mind
        args = self.cli._memory_inner_parser("verify").parse_args(
            ["abc", "--basis", "live test"])
        self.assertEqual(args.basis, "live test")
        args2 = self.cli._memory_inner_parser("verify").parse_args(["abc"])
        self.assertIsNone(args2.basis)
        args3 = self.cli._memory_inner_parser("verify").parse_args(
            ["abc", "--reject"])
        self.assertTrue(args3.reject)


class ServerMount(unittest.TestCase):
    def test_server_requires_injects_and_mounts_memory(self):
        src = (API / "server.js").read_text()
        self.assertIn("require('./routes/memory-routes')", src)
        self.assertIn("MemoryRoutes.inject({ pool, keyScopes: keyScopesOf })", src)
        self.assertIn("app.use('/api/memory', MemoryRoutes)", src)

    def test_routes_gate_every_door_with_a_capability(self):
        """Source shape: every door names its capability. NEVER assert the
        VERDICT — the policy is read at runtime, not assumed (the 2026-11-28
        lesson: a test that hardcodes 'the first call asks' blocked deploys)."""
        src = (API / "routes" / "memory-routes.js").read_text()
        for door in ("memory.search", "memory.context", "memory.list",
                     "memory.stats", "memory.get", "memory.events",
                     "memory.remember", "memory.update", "memory.delete",
                     "memory.verify", "memory.relate", "memory.share",
                     "memory.unshare", "memory.feedback"):
            self.assertIn(f"'{door}'", src, f"{door} door does not name its capability")
        # the share doors are the ask-TIER capability (side-effect in SQL)
        self.assertIn("_writeGate(req, res, 'memory.share', 'memory.share')", src)
        # …and writes check identity BEFORE the gate (the pending-grants law)
        write_gate = src.split("async function _writeGate")[1].split("\n}")[0]
        self.assertLess(write_gate.index("_scopes(req)"),
                        write_gate.index("_gate("),
                        "identity must be resolved before the gate runs")

    def test_receipt_always_ships(self):
        src = (API / "routes" / "memory-routes.js").read_text()
        self.assertIn("X-Hivv-Policy", src)
        self.assertIn("ALLOW local:offline-fallback", src)


class JsLaws(unittest.TestCase):
    """The laws, executed (pool=null — the whole suite runs with no DB)."""

    SCRIPT = r"""
    const m = require('./lib/hivv-mem');
    const os = require('os');
    const path = require('path');
    const fs = require('fs');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hivv-mem-test-'));
    m.init(null, {dataDir: dir});
    const out = {};
    (async () => {
      // law 1: forged principal never reaches the store
      const forged = m.sanitize({title:'t', body:'b', principal:'user:999',
                                 item_id:'x', status:'verified', search_tsv:'x'});
      out.forged = forged;

      // HOME item: any IDENTIFIED principal may read it (the matrix) —
      // but anonymous reads nothing, ever (law 2)
      const c = await m.create(
        {title:'Leases beat locks', body:'A crashed bee must not block the hive.',
         category:'procedural', tags:['relay'], scope:'home'},
        {principal:'user:1'});
      out.created = c.ok;
      out.itemId = c.item.item_id;
      out.ownerSeesOwn = !!(await m.get(c.item.item_id,
        {principal:'user:1', scopes:['user:1']})).item;
      out.strangerSeesHome = !!(await m.get(c.item.item_id,
        {principal:'visitor:x', scopes:['visitor:x']})).item;
      out.anonGet = (await m.get(c.item.item_id,
        {principal:'', scopes:[]})).error;
      out.anonSearch = (await m.search('crashed bee',
        {principal:'', scopes:[]})).count;

      // PERSONAL item: owner-only — a stranger gets 404 in get AND list
      const p = await m.create({title:'My private note', body:'just mine'},
        {principal:'user:1'});
      out.personalStranger = (await m.get(p.item.item_id,
        {principal:'visitor:x', scopes:['visitor:x']})).error;
      out.personalListStranger = (await m.list(
        {principal:'visitor:x', scopes:['visitor:x'], scope:'personal'})).items.length;
      out.personalItemId = p.item.item_id;

      // PROJECT item: needs a grant — the share/revoke flow lives here
      const proj = await m.create(
        {title:'Task registry is the reuse point', body:'New schedulers plug into the existing registry.',
         category:'architectural', scope:'project', scope_key:'proj:sched'},
        {principal:'user:1'});
      out.projId = proj.item.item_id;
      out.projStrangerBefore = (await m.get(proj.item.item_id,
        {principal:'visitor:x', scopes:['visitor:x']})).error;
      out.strangerShares = (await m.share(proj.item.item_id, {principal:'visitor:z'},
        {principal:'visitor:x', scopes:['visitor:x']})).error;
      const sh = await m.share(proj.item.item_id, {principal:'visitor:z'},
        {principal:'user:1', scopes:['user:1']});
      out.shareOk = sh.ok;
      out.granteeReads = !!(await m.get(proj.item.item_id,
        {principal:'visitor:z', scopes:['visitor:z']})).item;
      await m.unshare(proj.item.item_id, {principal:'visitor:z'},
        {principal:'user:1', scopes:['user:1']});
      out.afterRevoke = (await m.get(proj.item.item_id,
        {principal:'visitor:z', scopes:['visitor:z']})).error;

      // law 3: correction appends before/after
      const up = await m.update(c.item.item_id, {status:'observed'},
        {principal:'user:1', scopes:['user:1']});
      out.updated = up.item.status;
      const evs = await m.events(c.item.item_id,
        {principal:'user:1', scopes:['user:1']});
      out.eventActions = evs.events.map(e => e.action);
      out.correctHasBefore = JSON.stringify(evs.events).includes('before');

      // law 4: verify without grounds refused, with basis accepted
      out.verifyNoBasis = (await m.verify(c.item.item_id, {status:'verified'},
        {principal:'user:1', scopes:['user:1']})).error;
      out.verifyWithBasis = (await m.verify(c.item.item_id,
        {status:'verified', basis:'live test 10/10'},
        {principal:'user:1', scopes:['user:1']})).item.status;

      // law 9: search explains itself; engine is reported
      const s2 = await m.search('crashed hive', {principal:'user:1', scopes:['user:1']});
      out.searchEngine = s2.engine;
      out.searchWhy = s2.items[0] && s2.items[0].why;
      out.searchHit = s2.count > 0;

      // context budget: 30 tokens cannot fit one item (cost >= 20+title+body)
      const ctx = await m.context({q:'crashed', budget: 30},
        {principal:'user:1', scopes:['user:1']});
      out.contextWithinBudget = ctx.used_tokens <= 30;
      out.contextTruncated = ctx.truncated === true;

      // law 3: delete leaves a tombstone whose CONTENT is gone
      await m.remove(c.item.item_id, {principal:'user:1', scopes:['user:1']});
      const evs2 = await m.events(c.item.item_id,
        {principal:'user:1', scopes:['user:1']});
      out.tombstoneActions = evs2.events.map(e => e.action);
      out.tombstoneHasNoBody = !JSON.stringify(evs2.events)
        .includes('crashed bee must not block');
      out.goneGet = (await m.get(c.item.item_id,
        {principal:'user:1', scopes:['user:1']})).error;

      // export envelope
      const ex = await m.exportAll({principal:'user:1', scopes:['user:1']});
      out.exportFormat = ex.format;

      // feedback stores a digest, never the raw query
      await m.feedback(out.personalItemId, {useful:true, query:'my private note'},
        {principal:'user:1', scopes:['user:1']});
      out.localFeedbackDigest = m._mem().feedback[0].query_digest;

      // law 5: the store file exists and is 0600 (atomic write)
      const files = fs.readdirSync(path.join(dir, 'hivv-mem'));
      out.storeFile = files.includes('store.json');
      const st = fs.statSync(path.join(dir, 'hivv-mem', 'store.json'));
      out.mode = (st.mode & 0o777).toString(8);

      console.log(JSON.stringify(out));
    })().catch(e => { console.error(e); process.exit(1); });
    """

    @classmethod
    def setUpClass(cls):
        cls.out = _node(cls.SCRIPT)

    def test_law1_forged_fields_are_refused(self):
        self.assertEqual(self.out["forged"]["error"], "refused_field")
        self.assertEqual(self.out["forged"]["field"], "principal")

    def test_created_and_owner_reads(self):
        self.assertTrue(self.out["created"])
        self.assertTrue(self.out["ownerSeesOwn"])

    def test_law2_anonymous_reads_nothing_ever(self):
        self.assertEqual(self.out["anonGet"], "not_found")
        self.assertEqual(self.out["anonSearch"], 0)

    def test_matrix_home_reaches_identified_personal_does_not(self):
        # the permission matrix itself: home = any identified principal,
        # personal = owner only (404, never 403 — existence is protected)
        self.assertTrue(self.out["strangerSeesHome"])
        self.assertEqual(self.out["personalStranger"], "not_found")
        self.assertEqual(self.out["personalListStranger"], 0)

    def test_project_scope_needs_a_grant(self):
        self.assertEqual(self.out["projStrangerBefore"], "not_found")
        self.assertEqual(self.out["strangerShares"], "not_found")  # not owner
        self.assertTrue(self.out["shareOk"])
        self.assertTrue(self.out["granteeReads"])
        self.assertEqual(self.out["afterRevoke"], "not_found")

    def test_law3_history_records_before_after(self):
        self.assertEqual(self.out["updated"], "observed")
        self.assertIn("create", self.out["eventActions"])
        self.assertIn("update", self.out["eventActions"])
        self.assertTrue(self.out["correctHasBefore"])

    def test_law4_verify_needs_gounds(self):
        self.assertEqual(self.out["verifyNoBasis"], "verify_needs_basis")
        self.assertEqual(self.out["verifyWithBasis"], "verified")

    def test_law9_search_explains_itself(self):
        self.assertTrue(self.out["searchHit"])
        self.assertIn(self.out["searchEngine"], ("fts", "trgm", "ilike", "local"))
        why = self.out["searchWhy"]
        self.assertIsNotNone(why)
        self.assertIn("engine", why)
        self.assertIn("rank", why)

    def test_context_respects_budget_and_says_truncated(self):
        self.assertTrue(self.out["contextWithinBudget"])
        self.assertTrue(self.out["contextTruncated"])

    def test_law3_delete_tombstone_has_no_content(self):
        self.assertIn("delete", self.out["tombstoneActions"])
        self.assertTrue(self.out["tombstoneHasNoBody"])
        self.assertEqual(self.out["goneGet"], "not_found")

    def test_export_is_versioned(self):
        self.assertEqual(self.out["exportFormat"], "hivv.memory.v1")

    def test_law10_feedback_stores_a_digest(self):
        self.assertRegex(self.out["localFeedbackDigest"] or "", r"^[0-9a-f]{64}$")

    def test_law5_local_store_is_private_and_atomic(self):
        self.assertTrue(self.out["storeFile"])
        self.assertEqual(self.out["mode"], "600")


class ToolkitSurface(unittest.TestCase):
    """The knowledge tool: present, honest capabilityOf, gated per action."""

    def test_knowledge_tool_is_in_the_catalog(self):
        out = _node(
            "const t=require('./lib/toolkit');"
            "console.log(JSON.stringify(t.catalog().find(x=>x.name==='knowledge')));")
        self.assertIsNotNone(out)
        self.assertEqual(out["capability"], "memory.discover")  # static default

    def test_capability_of_maps_actions(self):
        out = _node(
            "const t=require('./lib/toolkit');"
            "const tool=t.allTools().find(x=>x.name==='knowledge');"
            "console.log(JSON.stringify(["
            " tool.capabilityOf({action:'share'}),"
            " tool.capabilityOf({action:'remember'}),"
            " tool.capabilityOf({action:'search'}),"
            " tool.capabilityOf({action:'context'}),"
            " tool.capabilityOf({})]));")
        self.assertEqual(out, ["memory.share", "memory.write",
                               "memory.discover", "memory.discover",
                               "memory.discover"])

    def test_the_old_memory_tool_is_untouched(self):
        """Backward compatibility is a requirement, not a courtesy (plan §1)."""
        out = _node(
            "const t=require('./lib/toolkit');"
            "const x=t.allTools().find(y=>y.name==='memory');"
            "console.log(JSON.stringify([x.capability,"
            " typeof x.capabilityOf, x.parameters.properties.action.enum]));")
        self.assertEqual(out[0], "data.memory")
        self.assertEqual(out[1], "undefined")   # no capabilityOf — static
        self.assertEqual(out[2], ["remember", "recall", "forget", "list"])

    def test_knowledge_is_advertised_but_adds_no_briefing_rule(self):
        """knowledge rides in the tool LIST, but adds NO briefing rule.

        The full-set briefing must stay byte-identical to the pre-profile
        text (tool-profiles.test.js pins that law — a changed prompt shape
        is a regression even when every other test passes). The tool's own
        description carries its before/after usage instructions instead —
        so pin BOTH halves: in the list, absent from the rules, and the
        instructions present in the description.
        """
        out = _node(
            "const t=require('./lib/toolkit');"
            "const brief=t.toolBriefing(null);"
            "const full=t.catalog().find(x=>x.name==='knowledge');"
            "console.log(JSON.stringify({"
            " in_list: brief.includes('knowledge'),"
            " has_rule: brief.includes('knowledge(action'),"
            " desc_has_usage: full.description.includes('BEFORE')"
            "   && full.description.includes('AFTER')"
            "   && full.description.includes('unverified'),"
            "}));")
        self.assertTrue(out["in_list"], "knowledge must be in the tool list")
        self.assertFalse(out["has_rule"],
                         "no briefing rule — the prompt shape must not change")
        self.assertTrue(out["desc_has_usage"],
                        "the description carries the before/after usage")


class DataCatalog(unittest.TestCase):
    def test_new_tables_are_in_the_catalog_with_posture(self):
        cat = (REPO / "HIVV_DATA_CATALOG.md").read_text()
        for table in ("hivv_mem_items", "hivv_mem_events", "hivv_mem_evidence",
                      "hivv_mem_access", "hivv_mem_relations",
                      "hivv_mem_feedback", "hivv_mem_scopes"):
            self.assertIn(table, cat, f"{table} missing from HIVV_DATA_CATALOG.md")

    def test_bodies_never_is_a_law(self):
        cat = (REPO / "HIVV_DATA_CATALOG.md").read_text()
        self.assertIn("BODIES NEVER", cat)
        self.assertIn("hivv_mem_items", cat)


if __name__ == "__main__":
    unittest.main()
