#!/usr/bin/env python3
"""tests/test_free_pools.py — HIVV FREE POOLS (HIVV_FREE_POOLS_PLAN.md).

Covers:
  · migration 044: idempotent shape, four tables, the api_format vocabulary
    (with the FULL old vocabulary carried forward), the nine provider rows
  · the registry and the DB seed cannot drift (law: code is the seed)
  · the CLI: `hivv free <verb>` dispatches, the parser takes raw words, a
    bare `hivv free` still prints host memory (it predates the pools), and
    an unknown verb never falls through to chat
  · the server: the free routes are required, injected and mounted; the
    data_class helper is wired into BOTH chat entry points
  · the JS laws via node (pytest is the deploy gate, so these pins are what
    actually gates a deploy): the retention gate, the quota factor, the
    Retry-After handling, the wire translator
  · no door ever returns a credential

No network, no $HOME writes, no database.
"""
import importlib.util
import json
import os
import re
import subprocess
import sys
import unittest
from pathlib import Path

REPO = Path(__file__).resolve().parent.parent
API = REPO / "api"
CLI = REPO / "public_html" / "hivv-cli.py"
MIGRATION = API / "migrations" / "044_hivv_free_pools.sql"

DATA_CLASSES = ("public", "internal", "sensitive", "secret")


def _node(script: str, timeout: int = 90):
    """Run a node script (cwd=api) and return its parsed JSON output."""
    env = dict(os.environ)
    gw_nm = "/var/www/vhosts/hivv.org/api/node_modules"
    if not (API / "node_modules").exists() and os.path.isdir(gw_nm):
        env["NODE_PATH"] = gw_nm
    proc = subprocess.run(["node", "-e", script], cwd=str(API),
                          capture_output=True, text=True, timeout=timeout, env=env)
    if proc.returncode != 0:
        raise AssertionError(f"node failed ({proc.returncode}): {proc.stderr[-2000:]}")
    out = proc.stdout.strip()
    if not out:
        raise AssertionError("node produced no output")
    return json.loads(out)


def _load_cli():
    spec = importlib.util.spec_from_file_location("hivvcli_free", CLI)
    mod = importlib.util.module_from_spec(spec)
    sys.modules["hivvcli_free"] = mod
    spec.loader.exec_module(mod)
    return mod


class MigrationShape(unittest.TestCase):
    """044 must be idempotent and complete — deploy ABORTS on a failed
    migration (AGENTS.md Known Issue 6), so the file itself is the contract."""

    def setUp(self):
        self.sql = MIGRATION.read_text(encoding="utf-8")

    def test_four_tables_idempotent(self):
        for table in ("ai_models", "ai_model_capabilities",
                      "ai_provider_quotas", "ai_provider_health"):
            self.assertRegex(self.sql, rf"CREATE TABLE IF NOT EXISTS {table}",
                             f"{table} must be created idempotently")

    def test_every_index_is_idempotent(self):
        for line in self.sql.splitlines():
            if "CREATE INDEX" in line:
                self.assertIn("IF NOT EXISTS", line)

    def test_the_api_format_vocabulary_is_carried_forward(self):
        """The 017/031/037 lesson: an open vocabulary is how 'warn' and
        'warning' become two series that never join. The old list survives
        IN FULL and the two new dialects are added."""
        for value in ("openai", "anthropic", "google", "custom", "cohere", "cloudflare"):
            self.assertIn(f"'{value}'", self.sql,
                          f"the api_format vocabulary must carry '{value}' forward")
        self.assertIn("DROP CONSTRAINT IF EXISTS ai_providers_api_format_check", self.sql)

    def test_the_nine_new_provider_rows(self):
        for name in ("nvidia", "huggingface", "github_models", "cerebras",
                     "cloudflare", "cohere", "pollinations", "siliconflow", "runcrate"):
            self.assertRegex(self.sql, rf"'{name}',\s*'",
                             f"{name} must be seeded as an ai_providers row")
        self.assertIn("ON CONFLICT (name) DO NOTHING", self.sql)

    def test_free_tiers_cost_nothing(self):
        """A free tier and a paid tier are different products. The paid
        price stays on its own row; the FREE tier must read as free."""
        block = self.sql.split("INSERT INTO ai_providers")[1].split("ON CONFLICT")[0]
        self.assertNotIn(", 0.5, 2)", block.replace("\n", " "),
                         "a free pool must not carry a paid price")

    def test_the_migration_is_the_next_number(self):
        """The 037/039 lesson: numbers must stay contiguous. If another
        session has taken 044, whoever lands second renumbers."""
        nums = sorted(int(p.name.split("_")[0])
                      for p in (API / "migrations").glob("*.sql")
                      if p.name.split("_")[0].isdigit())
        self.assertIn(44, nums, "044 must exist")
        # The law that outlives this file: the numbers stay CONTIGUOUS. A gap
        # means a session picked a number that was already spoken for (the
        # 037/039 lesson). Pinning '044 is the newest' would break the day
        # the next session lands 045 — and break it for NO reason.
        present = set(nums)
        gaps = [n for n in range(min(present), max(present) + 1) if n not in present]
        self.assertEqual(gaps, [],
                         f"migration numbers have gaps: {gaps} — a concurrent "
                         f"session may have taken 044; renumber before landing")


class RegistryDrift(unittest.TestCase):
    """CODE IS THE SEED. The migration's rows must match the registry, or a
    free pool would be routable in code and invisible in the database."""

    def test_the_seeded_models_match_the_registry(self):
        registry = _node("""
        const fp = require('./lib/free-pools');
        console.log(JSON.stringify({
          pools: fp.allPools().map(p => ({
            id: p.id,
            models: p.models.map(m => ({
              id: m.id, ctx: m.ctx ?? null, out: m.out ?? null,
              quality: m.quality ?? 5, license: m.license || null,
              access: p.access, privacy: p.privacyTier,
              display: m.display || m.id,
            })),
          })),
        }));
        """)
        sql = MIGRATION.read_text(encoding="utf-8")
        for pool in registry["pools"]:
            for m in pool["models"]:
                mid = f"{pool['id']}:{m['id']}"
                # the row must exist in the seed
                self.assertIn(f"('{mid}'", sql.replace("('", "('").replace(
                    "', '", "', '"), f"{mid} is in the registry but not in the seed")
                self.assertIn(f"'{m['id']}'", sql,
                              f"{mid} must be seeded with its model id")

    def test_every_pool_has_a_provider_row_in_the_seed(self):
        registry = _node("""
        const fp = require('./lib/free-pools');
        console.log(JSON.stringify(fp.knownPoolIds()));
        """)
        sql = MIGRATION.read_text(encoding="utf-8")
        for pid in registry:
            # a pool that predates this work already has its row in
            # ai_providers; a new one must be seeded here.
            self.assertTrue(
                re.search(rf"'{re.escape(pid)}',\s*'", sql)
                or pid in ("google", "groq", "openrouter", "mistral", "qwen"),
                f"{pid} must have an ai_providers row")

    def test_the_registry_and_the_donation_allow_list_agree(self):
        out = _node("""
        const fp = require('./lib/free-pools');
        const kd = require('./lib/key-donation');
        const missing = fp.knownPoolIds().filter(id => !kd.KNOWN_PROVIDERS.has(id));
        console.log(JSON.stringify({missing}));
        """)
        self.assertEqual(out["missing"], [],
                         "a pool that is routable but not donatable")


class CliSurface(unittest.TestCase):
    """The CLI surface: dispatch, the parser, the free-pool verbs."""

    @classmethod
    def setUpClass(cls):
        cls.cli = _load_cli()

    def test_pools_is_registered(self):
        self.assertIs(self.cli.COMMANDS.get("pools"), self.cli.cmd_pools)

    def test_free_still_exists_as_the_memory_command(self):
        """`hivv free` predates the pools. It must keep working."""
        self.assertIs(self.cli.COMMANDS.get("free"), self.cli.cmd_free)

    def test_the_parser_takes_raw_words(self):
        parser = self.cli.build_parser()
        args = parser.parse_args(["free", "list", "--json"])
        self.assertEqual(args.words, ["list", "--json"])
        args2 = parser.parse_args(["pools", "status"])
        self.assertEqual(args2.words, ["status"])

    def test_a_bare_free_prints_memory_and_never_calls_the_hub(self):
        calls = []
        self.cli.http = lambda *a, **k: calls.append(a) or (200, {})
        parser = self.cli.build_parser()
        import io
        import contextlib
        buf = io.StringIO()
        with contextlib.redirect_stdout(buf):
            self.cli.cmd_free(parser.parse_args(["free"]))
        out = buf.getvalue()
        self.assertIn("mem:", out)
        self.assertEqual(calls, [], "a bare `hivv free` must not call anything")

    def test_free_mem_line_falls_back_to_darwin_collectors(self):
        """Darwin has no /proc — the mem line must come from sysctl+vm_stat.

        Found 2026-12-01: cmd_free read ONLY _meminfo_kb(), so on macOS the
        line silently vanished and the test pinning it went red on every
        required check (main itself was red). The fallback is pinned here
        with fixtures — no Mac needed to keep it honest."""
        orig_mi = self.cli._meminfo_kb
        orig_dm = self.cli._darwin_mem_metrics
        orig_sw = self.cli._swapinfo_kb
        try:
            self.cli._meminfo_kb = lambda: {}
            self.cli._darwin_mem_metrics = lambda: {
                "mem_total_mb": 16384, "mem_avail_mb": 8192}
            # the REAL macOS shape of _swapinfo_kb: no /proc → {} (the
            # KeyError: 'total' the CI runner found the hard way)
            self.cli._swapinfo_kb = lambda: {}
            calls = []
            self.cli.http = lambda *a, **k: calls.append(a) or (200, {})
            parser = self.cli.build_parser()
            import io
            import contextlib
            buf = io.StringIO()
            with contextlib.redirect_stdout(buf):
                self.cli.cmd_free(parser.parse_args(["free"]))
            out = buf.getvalue()
        finally:
            self.cli._meminfo_kb = orig_mi
            self.cli._darwin_mem_metrics = orig_dm
            self.cli._swapinfo_kb = orig_sw
        self.assertIn("mem:", out)
        self.assertIn("8.0G used / 16.0G total (8.0G avail)", out)
        self.assertEqual(calls, [], "a bare `hivv free` must not call anything")

    def test_free_with_a_pool_verb_goes_to_the_pools(self):
        calls = []
        def fake_http(method, path, **kw):
            calls.append((method, path))
            return 200, {"pools": [], "total": 0}
        self.cli.http = fake_http
        parser = self.cli.build_parser()
        import io
        import contextlib
        buf = io.StringIO()
        with contextlib.redirect_stdout(buf):
            self.cli.cmd_free(parser.parse_args(["free", "list"]))
        self.assertTrue(calls and calls[0][1] == "/api/free/providers",
                        f"the pool verb must reach the hub: {calls}")
        self.assertIn("free pools", buf.getvalue())

    def test_an_unknown_pool_verb_dies_and_never_chats(self):
        parser = self.cli.build_parser()
        with self.assertRaises(SystemExit):
            self.cli.cmd_pools(parser.parse_args(["free", "not-a-verb"]))


class ServerMount(unittest.TestCase):
    """Deleting the mount line would pass EVERY other suite — pin it here."""

    def setUp(self):
        self.src = (API / "server.js").read_text(encoding="utf-8")

    def test_the_server_requires_injects_and_mounts_the_free_routes(self):
        self.assertIn("require('./routes/free-routes')", self.src)
        self.assertIn("FreeRoutes.inject(", self.src)
        self.assertIn("app.use('/api/free', FreeRoutes)", self.src)
        self.assertIn("FreeRoutes.v1router", self.src)

    def test_the_data_class_helper_is_wired_into_both_chat_entry_points(self):
        self.assertIn("function dataClassOf(req)", self.src)
        # BOTH /v1/chat/completions AND /api/chat build an osOpts block
        self.assertEqual(self.src.count("data_class: dataClassOf(req)"), 2,
                         "both chat entry points must carry the data class")

    def test_the_data_class_helper_is_in_SCOPE_for_both_chat_entry_points(self):
        """Spelling is not scope. A helper declared INSIDE one handler's body
        is invisible to the other, and /api/chat answered 500 to every
        request ('dataClassOf is not defined') while the string assertions
        above kept passing. The declaration must precede BOTH registrations."""
        decl = self.src.index("function dataClassOf(req)")
        for opener in ("app.post('/v1/chat/completions'",
                       "app.post(['/api/chat'"):
            at = self.src.index(opener)
            self.assertLess(
                decl, at,
                f"dataClassOf must be declared at MODULE scope, before {opener} "
                f"({opener} registers at {at}, helper at {decl})")

        # and it must NOT be nested: a declaration indented inside a handler
        # body is scoped to that handler alone.
        for line in self.src.splitlines():
            if "function dataClassOf" in line and line[:1].isspace():
                self.fail("dataClassOf is indented — it is nested inside a "
                          "handler and the other chat entry point cannot see it")

    def test_the_tool_loop_exit_never_reads_the_per_round_data_binding(self):
        """`const data` is declared INSIDE the `for (round…)` body, so the
        'exceeded max rounds' exit — which runs AFTER the loop — could not see
        it and threw 'data is not defined', turning exactly the requests that
        ran tools long enough to exhaust the rounds into a 500. The receipt
        has to be carried out on a binding declared before the loop."""
        # the per-round binding must stay inside the loop
        self.assertIn("const data = await router.chatCompletion(msgList, {", self.src)
        # and the loop exit must NOT reference it
        self.assertNotIn("_sendSigned(lastData, data.answeredBy)", self.src,
                         "`data` is scoped to one round — the post-loop exit "
                         "cannot read it. Carry the receipt out instead.")
        self.assertIn("_sendSigned(lastData, lastAnsweredBy)", self.src)
        # declared before the loop that assigns it
        decl = self.src.index("let lastAnsweredBy = null;")
        loop = self.src.index("for (let round = 0; round < MAX_TOOL_ROUNDS; round++) {", decl)
        self.assertLess(decl, loop,
                        "lastAnsweredBy must be declared before the round loop")
        # and it is actually written somewhere inside the loop
        self.assertIn("lastAnsweredBy = data.answeredBy || null;", self.src)

    def test_no_helper_is_declared_inside_one_handler_and_used_by_another(self):
        """THE BUG CLASS both bugs above belong to - scanned, not listed.

        A function declaration is scoped to the block it sits in, not to the
        file. Paste a helper into a route handler and every OTHER route that
        calls it throws a ReferenceError at REQUEST time, which no string
        assertion can see: the call site is present, only the scope is wrong.
        The two pinned cases above name themselves; this scan catches the
        NEXT one, whoever writes it.
        """
        lines = self.src.splitlines()
        # A handler is an app.post/app.get line that opens a block, running to
        # the first column-0 "});" - the file's own formatting convention.
        # app.use(...) is excluded on purpose: its line ends ");" and is not a
        # block, so treating it as one swallowed half the file (false alarms).
        ranges = []
        for i, line in enumerate(lines):
            if re.match(r"^app\.(post|get)\(", line) and line.rstrip().endswith("{"):
                for j in range(i + 1, len(lines)):
                    if lines[j] == "});":
                        ranges.append((i, j, line))
                        break
        self.assertGreater(len(ranges), 50, "handler scan found too few routes")

        leaks = []
        for i, line in enumerate(lines):
            m = re.match(r"function ([A-Za-z_$][\w$]*)\(", line)
            if not m:
                continue
            name = m.group(1)
            owner = [r for r in ranges if r[0] < i < r[1]]
            if not owner:
                continue        # column-0 outside every handler = module scope
            start, end, route = owner[0]
            outside = [j for j, other in enumerate(lines)
                       if name in other and not (start < j < end)]
            if outside:
                leaks.append(f"{name} is declared inside {route.strip()[:55]} "
                             f"but referenced at line {outside[0] + 1}")
        self.assertEqual(leaks, [],
                         "helpers called from two places must be module-scoped: "
                         + "; ".join(leaks))

    def test_the_data_class_vocabulary_is_closed(self):
        for value in DATA_CLASSES:
            self.assertIn(f"'{value}'", self.src,
                          f"the data_class vocabulary must include '{value}'")

    def test_the_agent_facing_subset_is_under_v1_free(self):
        """'/v1/models' is ALREADY the OpenAI-compatible surface — the
        provider list every OpenAI client probes on connect. The free-pool
        registry must NOT shadow it, and must not change its shape."""
        src = (API / "routes" / "free-routes.js").read_text(encoding="utf-8")
        self.assertIn("v1router.get('/free/providers'", src)
        self.assertIn("v1router.get('/free/models'", src)
        self.assertNotIn("v1router.get('/models'", src)
        self.assertNotIn("v1router.get('/providers'", src)

    def test_the_benchmark_and_the_observatory_trio_exist(self):
        """The spec named POST /v1/models/benchmark and the /v1/observatory
        trio. They live under /api/free and /v1/free — the /v1/models path
        is already the OpenAI-compatible surface and must not be shadowed."""
        src = (API / "routes" / "free-routes.js").read_text(encoding="utf-8")
        self.assertIn("router.post('/benchmark/:id'", src)
        for path in ("/free/observatory/providers", "/free/observatory/models",
                     "/free/observatory/usage"):
            self.assertIn("v1router.get('" + path + "'", src,
                          path + " must exist")

    def test_the_quota_book_is_booted(self):
        self.assertIn("free-quota", self.src)
        self.assertRegex(self.src, r"free-quota'\)\.init\(pool\)|free-quota'\)\.init\(pool\)")


class JsLaws(unittest.TestCase):
    """The JS laws, pinned through node — pytest is the deploy gate, so
    these are what actually protects a deploy."""

    def test_law6_the_retention_gate_is_a_hard_filter_in_both_paths(self):
        out = _node("""
        const fs = require('fs');
        const src = fs.readFileSync('./lib/router.js', 'utf8');
        const fp = require('./lib/free-pools');
        console.log(JSON.stringify({
          gates: src.split('freePools.allowsDataClass(').length - 1,
          sensitiveAllowed: fp.allowsDataClass('groq', 'sensitive'),
          publicAllowed: fp.allowsDataClass('groq', 'public'),
          unknownPoolSensitive: fp.allowsDataClass('not-a-pool', 'sensitive'),
        }));
        """)
        self.assertGreaterEqual(out["gates"], 2,
                                "the retention gate must guard the scored tier AND the pinned provider")
        self.assertFalse(out["sensitiveAllowed"],
                         "an opt_in tier may not carry a sensitive payload")
        self.assertTrue(out["publicAllowed"],
                        "a normal payload must still ride the free pools")
        self.assertFalse(out["unknownPoolSensitive"],
                         "an unknown provider is NOT trusted with a secret")

    def test_law3_the_quota_factor_is_monotone_and_unknown_is_neutral(self):
        out = _node("""
        const rf = require('./lib/route-factors');
        const vals = [0, 10, 20, 30, 40, 50].map(u => rf.quotaFactor({rpdUsed: u, rpdLimit: 50}));
        let monotone = true;
        for (let i = 1; i < vals.length; i++) if (vals[i] > vals[i-1] + 1e-9) monotone = false;
        const modes = Object.keys(rf.DEFAULT_WEIGHTS).map(m => rf.DEFAULT_WEIGHTS[m].quota);
        console.log(JSON.stringify({
          unknown: rf.quotaFactor({}),
          neutral: rf.NEUTRAL,
          vals, monotone,
          everyModeHasAWeight: modes.every(w => Number.isFinite(w) && w >= 0),
        }));
        """)
        self.assertEqual(out["unknown"], out["neutral"], "unknown must be NEUTRAL")
        self.assertTrue(out["monotone"], "the quota factor must be monotone")
        self.assertTrue(out["everyModeHasAWeight"], "every mode needs a quota weight")

    def test_law5_a_429_honours_retry_after_in_both_shapes(self):
        out = _node("""
        const q = require('./lib/free-quota');
        q.reset();
        q.note429('groq', 'llama-3.3-70b-versatile', 5000);
        console.log(JSON.stringify({
          seconds: q.parseRetryAfter('5'),
          junk: q.parseRetryAfter('soon'),
          throttled: q.isThrottled('groq', 'llama-3.3-70b-versatile'),
          siblingUntouched: q.isThrottled('groq', 'llama-3.1-8b-instant'),
          otherPoolUntouched: q.isThrottled('openrouter', 'llama-3.3-70b-versatile'),
        }));
        """)
        self.assertEqual(out["seconds"], 5000)
        self.assertIsNone(out["junk"], "a nonsense Retry-After is null")
        self.assertTrue(out["throttled"])
        self.assertFalse(out["siblingUntouched"], "one model must not blind its sibling")
        self.assertFalse(out["otherPoolUntouched"], "one pool must not blind another")

    def test_law9_the_translator_normalises_every_dialect(self):
        out = _node("""
        const a = require('./lib/free-pools-adapters');
        console.log(JSON.stringify({
          cohere: a.adapterFor('cohere').parseBody({message:{content:[{type:'text',text:'ok'}]}}).content,
          cloudflare: a.adapterFor('cloudflare').parseBody({result:{response:'ok'}}).content,
          google: a.adapterFor('google').parseBody({candidates:[{content:{parts:[{text:'ok'}]}}]}).content,
          unknownFallsBack: a.adapterFor('nope').wire,
        }));
        """)
        self.assertEqual(out["cohere"], "ok")
        self.assertEqual(out["cloudflare"], "ok")
        self.assertEqual(out["google"], "ok")
        self.assertEqual(out["unknownFallsBack"], "openai")

    def test_law10_local_first_works_without_a_database(self):
        out = _node("""
        const q = require('./lib/free-quota');
        const h = require('./lib/free-health');
        q.init(null); q.reset(); h.reset();
        q.noteRequest('groq', 'llama-3.3-70b-versatile');
        h.noteOk('groq', 'llama-3.3-70b-versatile', 300);
        console.log(JSON.stringify({
          used: q.headroom('groq', 'llama-3.3-70b-versatile').rpd_used,
          status: h.poolHealth('groq').status,
        }));
        """)
        self.assertEqual(out["used"], 1)
        self.assertEqual(out["status"], "up")


class TheHumanSurface(unittest.TestCase):
    """A human (or an agent) must be able to find the pools and add one
    without reading the source."""

    def setUp(self):
        self.page = (REPO / "public_html" / "free-pools" / "index.html").read_text(encoding="utf-8")
        self.nav = (REPO / "public_html" / "js" / "hivv-nav.js").read_text(encoding="utf-8")
        self.discovery = (API / "routes" / "capability-discovery.js").read_text(encoding="utf-8")

    def test_the_page_exists_and_is_served_at_its_own_path(self):
        self.assertTrue((REPO / "public_html" / "free-pools" / "index.html").exists())
        self.assertIn("FREE AI POOLS", self.page)
        self.assertIn('href="/css/shared.css"', self.page)

    def test_the_page_shows_the_command_that_adds_a_pool(self):
        self.assertIn("hivv free enable pollinations", self.page)
        self.assertIn("hivv free add", self.page)

    def test_the_page_has_no_inline_handler(self):
        """AGENTS.md: never build an on* attribute by concatenation. The page
        attaches ONE listener on a stable ancestor and the buttons carry
        data-copy, so a rebuilt innerHTML cannot lose the handler."""
        import re
        handlers = re.findall(r"\son(click|error|load|change|submit|mouseover)\s*=", self.page)
        self.assertEqual(handlers, [], "the page must not carry inline handlers")
        self.assertIn("addEventListener", self.page)
        self.assertIn("data-copy", self.page)

    def test_the_page_escapes_what_the_hub_sends(self):
        self.assertIn("function esc(", self.page)
        self.assertIn("function escAttr(", self.page)

    def test_the_nav_lists_the_page(self):
        self.assertIn("href: '/free-pools/'", self.nav)

    def test_the_manifest_advertises_the_pools_to_agents(self):
        self.assertIn("free_pools:", self.discovery)
        self.assertIn("how_to_add", self.discovery)
        self.assertIn("/v1/free/models", self.discovery)

    def test_the_registry_says_what_signing_up_costs(self):
        """A person decides whether to sign up BEFORE they sign up: no card
        for any of them, a phone number for three."""
        out = _node("""
        const fp = require('./lib/free-pools');
        console.log(JSON.stringify({
          pools: fp.allPools().map(p => ({
            id: p.id, card: p.needsCard ?? null, phone: p.needsPhone ?? null,
            keyEnv: p.keyEnv || null, keyless: !!(p.auth && p.auth.optional),
          })),
        }));
        """)
        for p in out["pools"]:
            self.assertIn(p["id"], [q["id"] for q in out["pools"]])
            self.assertIsNotNone(p["card"], p["id"] + " must say whether it needs a card")
            self.assertIsNotNone(p["phone"], p["id"] + " must say whether it needs a phone")
            self.assertTrue(p["keyEnv"], p["id"] + " must name where its key comes from")


class NoCredentialDoor(unittest.TestCase):
    """No door ever returns a credential — the law is the whole point of
    publishing the registry to agents and browsers alike."""

    def test_the_door_source_has_no_credential_field(self):
        # The door may REPORT that a key exists; it may never CARRY one.
        #
        # The enable door WRITES an ai_keys row (with an EMPTY key value - a
        # keyless provider), so the column name appears in its SQL. What must
        # never appear is a credential being READ into a response: no JS
        # property named after a credential, and no SELECT of one.
        src = (API / "routes" / "free-routes.js").read_text(encoding="utf-8")
        code_lines = [ln for ln in src.splitlines() if not ln.strip().startswith("//")]
        code = "\n".join(code_lines)
        for field in ("key_value", "api_key", "keyValue"):
            self.assertNotIn(field + ":", code,
                             f"the free door must never carry {field}")
            self.assertNotIn("SELECT " + field, code,
                             f"the free door must never SELECT a {field}")
        # it may report PRESENCE, never the thing itself
        self.assertIn("key_present", src)

    def test_the_projection_carries_no_credential(self):
        out = _node(r"""
        const fp = require('./lib/free-pools');
        const text = JSON.stringify(fp.allPools().map(p => fp.describePool(p)));
        console.log(JSON.stringify({
          hasField: /"(api[_-]?key|key[_-]?value|secret|token|password|bearer)"\s*:/i.test(text),
          hasBearer: /Bearer [A-Za-z0-9._-]{8,}/.test(text),
        }));
        """)
        self.assertFalse(out["hasField"], "a credential field leaked into the projection")
        self.assertFalse(out["hasBearer"], "a bearer token leaked into the projection")


if __name__ == "__main__":
    unittest.main()
