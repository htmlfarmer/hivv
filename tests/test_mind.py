#!/usr/bin/env python3
"""tests/test_mind.py — HIVV-MIND (HIVV_MIND_PLAN.md): knowledge discovery
across homes, privacy by construction.

Covers:
  · migration 039: idempotent shape, three tables, both capability rows
  · the BUILTIN_CAPABILITIES mirror stays in lockstep with the SQL (law)
  · the CLI: dispatch, help table, the forgiving search default (NEVER chat),
    dedupe hashing LOCALLY — only the hex travels
  · the JS laws via node (the deploy gate is PYTEST — these pins are what
    actually gates a deploy): law 1 refused_field never reaches the store,
    law 5 hive cards are 404 to anonymous readers (get AND search),
    and the indexCache.idf query-vector fix in match.js

No network, no $HOME writes, no database.
"""
import importlib.util
import json
import re
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

REPO = Path(__file__).resolve().parent.parent
API = REPO / "api"
CLI = REPO / "public_html" / "hivv-cli.py"

sys.path.insert(0, str(API))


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


def _load_cli():
    spec = importlib.util.spec_from_file_location("hivvcli_mind", CLI)
    mod = importlib.util.module_from_spec(spec)
    sys.modules["hivvcli_mind"] = mod
    spec.loader.exec_module(mod)
    return mod


class MigrationShape(unittest.TestCase):
    """039 must be idempotent and complete — deploy ABORTS on failure
    (AGENTS.md Known Issue 6, fixed 2026-11-29), so the file itself is the
    contract."""

    def setUp(self):
        self.sql = (API / "migrations" / "039_hivv_mind.sql").read_text()

    def test_three_tables_idempotent(self):
        for table in ("hivv_mind_cards", "hivv_mind_links", "hivv_mind_fingerprints"):
            self.assertRegex(self.sql, rf"CREATE TABLE IF NOT EXISTS {table}")
        # every index follows the same idempotent law
        for line in self.sql.splitlines():
            if "CREATE INDEX" in line:
                self.assertIn("IF NOT EXISTS", line)

    def test_visibility_and_kind_are_checked_in_sql(self):
        # defense in depth: JS sanitizes, SQL refuses too
        self.assertIn("CHECK (visibility IN ('public','hive'))", self.sql)
        self.assertIn("'research','project','problem','solution','expertise','idea'", self.sql)
        self.assertIn("char_length(title) BETWEEN 1 AND 200", self.sql)
        self.assertIn("char_length(abstract) BETWEEN 1 AND 1000", self.sql)

    def test_both_capabilities_with_full_shape(self):
        self.assertIn("INSERT INTO hivv_capabilities", self.sql)
        self.assertIn("ON CONFLICT (key) DO NOTHING", self.sql)
        for key, tier, verdict in (("knowledge.advertise", "side-effect", "ask"),
                                   ("knowledge.discover", "read", "allow")):
            self.assertIn(f"'{key}'", self.sql)
            block = re.search(rf"\(\s*'{key}'.*?\)", self.sql, re.S)
            if block is None:
                raise AssertionError(f"{key} missing from the capability INSERT")
            self.assertIn(f"'{tier}'", block.group(0))
            self.assertIn(f"'{verdict}'", block.group(0))

    def test_links_dst_shape_survives_postgres_pk_laws(self):
        # PK columns are implicitly NOT NULL — a nullable pair would reject
        # the very rows the table exists to hold (the plan's §3 note)
        self.assertIn("PRIMARY KEY (src, dst, kind)", self.sql)
        self.assertIn("dst ~ '^https?://'", self.sql)


class MirrorLockstep(unittest.TestCase):
    """BUILTIN_CAPABILITIES mirrors the registry for local-first mode —
    both keys must exist in BOTH places or offline publishes a different
    capability surface than the hub."""

    def test_both_keys_in_sql_and_builtin(self):
        sql = (API / "migrations" / "039_hivv_mind.sql").read_text()
        caps = (API / "lib" / "capabilities.js").read_text()
        for key in ("knowledge.advertise", "knowledge.discover"):
            self.assertIn(f"'{key}'", sql, f"{key} missing from migration 039")
            self.assertIn(f"key: '{key}'", caps, f"{key} missing from BUILTIN_CAPABILITIES")

    def test_mirror_carries_tier_and_verdict(self):
        caps = (API / "lib" / "capabilities.js").read_text()
        adv = re.search(r"\{ key: 'knowledge\.advertise'.*?\},", caps, re.S)
        dis = re.search(r"\{ key: 'knowledge\.discover'.*?\},", caps, re.S)
        self.assertIsNotNone(adv)
        self.assertIsNotNone(dis)
        self.assertIn("tier: 'side-effect'", adv.group(0))
        self.assertIn("default_verdict: 'ask'", adv.group(0))
        self.assertIn("tier: 'read'", dis.group(0))
        self.assertIn("default_verdict: 'allow'", dis.group(0))


class CliSurface(unittest.TestCase):
    """The four places: parser · COMMANDS · cmd_mind · help table."""

    @classmethod
    def setUpClass(cls):
        cls.cli = _load_cli()

    def test_dispatch_resolves_to_cmd_mind(self):
        self.assertIs(self.cli.COMMANDS.get("mind"), self.cli.cmd_mind)

    def test_help_table_lists_mind(self):
        src = CLI.read_text()
        self.assertIn('"mind":', src)
        self.assertIn("advertisements only", src)
        self.assertIn("refused_field", src)   # the help tells the truth

    def test_parser_takes_raw_words(self):
        parser = self.cli.build_parser()
        args = parser.parse_args(["mind", "distributed", "task", "leasing"])
        self.assertEqual(args.words, ["distributed", "task", "leasing"])

    def test_bare_mind_prints_help_and_never_chats(self):
        import io
        import contextlib
        calls = []
        self.cli.http = lambda *a, **k: calls.append(a) or (200, {})
        parser = self.cli.build_parser()
        buf = io.StringIO()
        with contextlib.redirect_stdout(buf):
            self.cli.cmd_mind(parser.parse_args(["mind"]))
        self.assertIn("HIVV-MIND", buf.getvalue())
        self.assertEqual(calls, [], "a bare `hivv mind` must not call anything")

    def test_unknown_words_become_a_search_never_chat(self):
        calls = []
        def fake_http(method, path, **kw):
            calls.append((method, path, kw.get("body")))
            return 200, {"engine": "deterministic", "ms": 1,
                         "concepts": [], "results": [], "identified": False}
        self.cli.http = fake_http
        import io
        import contextlib
        parser = self.cli.build_parser()
        buf = io.StringIO()
        with contextlib.redirect_stdout(buf):
            # NOT a known sub — words starting with a known verb dispatch
            # to that verb now (that is the feature), so pick free words
            self.cli.cmd_mind(parser.parse_args(
                ["mind", "future", "graph", "embeddings"]))
        self.assertEqual(len(calls), 1)
        self.assertEqual(calls[0][1], "/api/mind/search")
        self.assertEqual(calls[0][2]["query"], "future graph embeddings")

    def test_dedupe_hashes_locally_only_hex_travels(self):
        calls = []
        def fake_http(method, path, **kw):
            calls.append((method, path, kw.get("body")))
            if path == "/api/mind/oprf":
                # PSI: the FIRST call carries the BLIND, never the digest
                self.assertRegex(kw["body"]["blinded"], r"^[0-9a-f]{2,514}$")
                return 200, {"evaluated": "b7" * 64, "algo": "oprf-v1"}
            return 200, {"matches": [], "identified": False}
        self.cli.http = fake_http
        import io
        import contextlib
        parser = self.cli.build_parser()
        with tempfile.NamedTemporaryFile("w", suffix=".txt", delete=False) as f:
            f.write("SECRET-DOCUMENT-BODY-that-must-never-travel\n")
            path = f.name
        buf = io.StringIO()
        with contextlib.redirect_stdout(buf):
            self.cli.cmd_mind(parser.parse_args(["mind", "dedupe", path]))
        # two steps: blind → query; content appears in NEITHER
        self.assertEqual([c[1] for c in calls],
                         ["/api/mind/oprf", "/api/mind/dedupe"])
        method, url, body = calls[1]
        self.assertEqual(len(body["sha256s"]), 1)
        self.assertRegex(body["sha256s"][0], r"^[0-9a-f]{64}$")
        self.assertNotIn("SECRET-DOCUMENT-BODY", json.dumps(calls))
        self.assertNotIn("SECRET-DOCUMENT-BODY", buf.getvalue())

    def test_advertise_builds_the_declared_body(self):
        calls = []
        def fake_http(method, path, **kw):
            calls.append((method, path, kw.get("body")))
            return 201, {"ok": True, "card_id": "x", "kind": "research",
                         "visibility": "hive", "concepts": []}
        self.cli.http = fake_http
        import io
        import contextlib
        parser = self.cli.build_parser()
        buf = io.StringIO()
        with contextlib.redirect_stdout(buf):
            self.cli.cmd_mind(parser.parse_args([
                "mind", "advertise", "--title", "Lease recovery",
                "--abstract", "A paper on relay leases",
                "--kind", "research", "--tags", "networking,relay", "--public"]))
        body = calls[0][2]
        self.assertEqual(body["title"], "Lease recovery")
        self.assertEqual(body["visibility"], "public")
        self.assertEqual(body["tags"], ["networking", "relay"])
        # no field outside the contract ever leaves the CLI
        for forbidden in ("principal", "card_id", "concepts", "documents"):
            self.assertNotIn(forbidden, body)


class P2Doors(unittest.TestCase):
    """P2 — previously solved problems + expertise reach their doors."""

    @classmethod
    def setUpClass(cls):
        cls.cli = _load_cli()

    def _run(self, argv, response):
        calls = []
        def fake_http(method, path, **kw):
            calls.append((method, path, kw.get("body")))
            return 200, response
        self.cli.http = fake_http
        import io
        import contextlib
        parser = self.cli.build_parser()
        buf = io.StringIO()
        with contextlib.redirect_stdout(buf):
            self.cli.cmd_mind(parser.parse_args(argv))
        return calls, buf.getvalue()

    def test_solved_searches_solution_cards_only(self):
        calls, out = self._run(
            ["mind", "solved", "relay", "double", "delivery"],
            {"engine": "deterministic", "ms": 2, "concepts": [],
             "results": [], "identified": False})
        self.assertEqual(len(calls), 1)
        method, path, body = calls[0]
        self.assertEqual(path, "/api/mind/search")
        self.assertEqual(body["card_kinds"], ["solution"])
        self.assertEqual(body["query"], "relay double delivery")
        self.assertIn("HIVV-MIND solved", out)

    def test_solutions_reads_the_problem_door(self):
        pid = "11111111-2222-3333-4444-555555555555"
        calls, out = self._run(
            ["mind", "solutions", pid],
            {"problem": {"title": "Relay double delivery"},
             "linked": [], "similar": [], "engine": "deterministic"})
        self.assertEqual(calls[0][1], f"/api/mind/solutions/{pid}?top_k=5")
        self.assertIn("HIVV-MIND solutions", out)
        self.assertIn("Relay double delivery", out)

    def test_expertise_reads_the_rollup_door(self):
        calls, out = self._run(
            ["mind", "expertise", "networking", "--limit", "5"],
            {"expertise": [{"principal": "node:ashy", "node_id": "ashy",
                            "cards": 3, "sample": ["Lease recovery"],
                            "kinds": ["research"]}],
             "concept": "networking", "identified": True})
        self.assertEqual(calls[0][1],
                         "/api/mind/expertise?concept=networking&limit=5")
        self.assertIn("HIVV-MIND expertise", out)
        self.assertIn("ashy", out)

    def test_emerging_reads_the_p3_door(self):
        calls, out = self._run(
            ["mind", "emerging", "--days", "7", "--limit", "10"],
            {"rise": {"observed": False, "window_days": 7,
                      "concepts": None, "emerging": None},
             "novelty": {"state": "insufficient_data", "cards": None,
                         "n": 0, "dims": 0},
             "identified": True})
        self.assertEqual(calls[0][1], "/api/mind/emerging?days=7&limit=10")
        self.assertIn("HIVV-MIND emerging", out)
        self.assertIn("unknown, NOT zero", out, "the null law must be spoken")
        self.assertIn("insufficient_data", out)

    def test_expertise_without_concept_lists_holders(self):
        calls, _ = self._run(
            ["mind", "expertise"], {"expertise": [], "concept": None,
                                    "identified": True})
        self.assertEqual(calls[0][1], "/api/mind/expertise?limit=20")

    def test_parser_accepts_the_p2_words(self):
        parser = self.cli.build_parser()
        a = parser.parse_args(["mind", "solved", "my", "problem"])
        self.assertEqual(a.words, ["solved", "my", "problem"])
        b = parser.parse_args(["mind", "expertise", "geospatial"])
        self.assertEqual(b.words, ["expertise", "geospatial"])


class PgPathGuards(unittest.TestCase):
    """The expertise 500 (found by the post-deploy smoke): memory-mode units
    passed while the Postgres path was a syntax error. Guard both halves —
    the SQL shape statically, and the REAL door live whenever a gateway runs."""

    def test_oprf_door_live(self):
        """PSI: the blind-evaluation door answers with REAL math on the real
        key. RED against the not-yet-deployed gateway by design; green in
        this branch's own deploy gate."""
        import urllib.request
        import urllib.error
        p = int(_js_prime(), 16)
        x = int(__import__("hashlib").sha256(b"live oprf probe").hexdigest(), 16) + 2
        r = 2 ** 255 + 13          # odd, well inside the safe-prime range
        blinded = format(pow(x, r, p), "x")
        req = urllib.request.Request(
            self.GATEWAY + "/api/mind/oprf",
            data=json.dumps({"blinded": blinded}).encode(),
            headers={"content-type": "application/json"}, method="POST")
        try:
            with urllib.request.urlopen(req, timeout=8) as resp:
                code = resp.status
                payload = json.loads(resp.read().decode())
        except urllib.error.HTTPError as e:
            code = e.code
            payload = {}
        except Exception as e:
            self.skipTest(f"no gateway on 127.0.0.1:3011 ({e})")
        self.assertEqual(code, 200, "POST /api/mind/oprf must evaluate")
        self.assertRegex(str(payload.get("evaluated", "")), r"^[0-9a-f]{2,514}$")
        self.assertEqual(payload.get("algo"), "oprf-v1")

    def test_p3_emerging_door_live(self):
        """P3: a NEW query against the real DB — the expertise lesson says
        every PG path earns a live check. RED against the not-yet-deployed
        gateway by design; green in this deploy's own gate."""
        import urllib.request
        import urllib.error
        try:
            with urllib.request.urlopen(
                    self.GATEWAY + "/api/mind/emerging?days=7",
                    timeout=8) as r:
                code = r.status
        except urllib.error.HTTPError as e:
            code = e.code
        except Exception as e:
            self.skipTest(f"no gateway on 127.0.0.1:3011 ({e})")
        self.assertEqual(code, 200,
                         "GET /api/mind/emerging must be 200 — the P3 door "
                         "and its PG window query")

    def test_no_limit_inside_array_agg(self):
        """array_agg(x ORDER BY y LIMIT n) is invalid Postgres — the limit
        belongs in JS. A regression here is a 500 only on the DB path."""
        src = (API / "lib" / "mind.js").read_text()
        self.assertNotRegex(
            src, r"array_agg\([^)]*LIMIT",
            "LIMIT inside array_agg is a Postgres syntax error — slice in JS")

    def test_expertise_door_live_not_500(self):
        """Hit the REAL gateway (which has a REAL database) — the exact
        request the memory-mode units can never make. Skips when no
        gateway is up (clone-and-run CI has none)."""
        import urllib.request
        import urllib.error
        try:
            with urllib.request.urlopen(
                    self.GATEWAY + "/api/mind/expertise?limit=5",
                    timeout=8) as r:
                code = r.status
        except urllib.error.HTTPError as e:
            code = e.code
        except Exception as e:
            self.skipTest(f"no gateway on 127.0.0.1:3011 ({e})")
        self.assertEqual(code, 200,
                         "GET /api/mind/expertise must be 200 — the PG path "
                         "syntax-error 500 found by the 2026-11-29 smoke")

    def test_solutions_and_list_doors_live(self):
        """The other PG paths the smoke proved once — keep them honest."""
        import urllib.request
        import urllib.error
        checks = [
            ("/api/mind/cards?limit=3", 200),
            ("/api/mind/topics?days=30", 200),
            ("/api/mind/solutions/11111111-2222-3333-4444-555555555555", 404),
        ]
        for path, want in checks:
            try:
                with urllib.request.urlopen(self.GATEWAY + path,
                                            timeout=8) as r:
                    code = r.status
            except urllib.error.HTTPError as e:
                code = e.code
            except Exception as e:
                self.skipTest(f"no gateway on 127.0.0.1:3011 ({e})")
            self.assertEqual(code, want, f"{path} -> {code}, wanted {want}")

    GATEWAY = "http://127.0.0.1:3011"


class ToolkitMindTool(unittest.TestCase):
    """The v2 tool (MCP + chat loop + hivv call + invoke API, one entry):
    read-only by design, law 5 by context."""

    def test_catalog_is_read_only_and_gated(self):
        out = _node("""
        (() => {
          const tk = require('./lib/toolkit');
          const caps = require('./lib/capabilities');
          const t = tk.resolveTool('mind');
          const acts = t && t.parameters.properties.action.enum;
          console.log(JSON.stringify({
            hasTool: !!t,
            capability: t && t.capability,
            acts,
            toolCap: caps.toolToCap('mind'),
            aliasCap: caps.toolToCap('hivv_mind'),
            advertised: tk.advertisedTools().some(x => x.name === 'mind'),
          }));
        })()""")
        self.assertTrue(out["hasTool"], "mind must be in the toolkit catalog")
        self.assertEqual(out["capability"], "knowledge.discover")
        self.assertEqual(out["toolCap"], "knowledge.discover")
        self.assertEqual(out["aliasCap"], "knowledge.discover")
        self.assertTrue(out["advertised"], "allow-tier: MCP must advertise it")
        for write in ("advertise", "publish", "retract", "write"):
            self.assertNotIn(write, out["acts"],
                             f"the tool must stay READ-ONLY — no {write} action")

    def test_tool_visibility_and_read_only_behavior(self):
        out = _node("""
        (async () => {
          const tk = require('./lib/toolkit');
          const mind = require('./lib/mind');
          mind._reset(); mind.init(null);
          await mind.publish(
            {title: 'Hive mind card', abstract: 'Satellite imagery secrets'},
            {principal: 'visitor:h'});
          await mind.publish(
            {title: 'Public mind card', abstract: 'Satellite imagery work',
             visibility: 'public'}, {principal: 'visitor:p'});
          const ctx = (p) => ({principal: p, transport: 'test', reason: 't'});
          const anon = await tk.execute('mind', {action: 'list'}, ctx(null));
          const signed = await tk.execute('mind', {action: 'list'}, ctx('visitor:x'));
          const bad = await tk.execute('mind', {action: 'advertise', title: 'x'},
                                       ctx('visitor:x'));
          const search = await tk.execute('mind',
            {action: 'search', query: 'satellite imagery'}, ctx(null));
          const titles = (d) => ((d && d.cards) || []).map((c) => c.title);
          console.log(JSON.stringify({
            anonTitles: titles(anon.data),
            signedTitles: titles(signed.data),
            badOk: bad.ok, badErr: String(bad.error || ''),
            searchOk: search.ok,
            anonSearchLeak: ((search.data && search.data.results) || [])
              .some((r) => r.label === 'Hive mind card'),
            searchDigestOnly: !!(search.data && search.data.query_digest),
          }));
          mind._reset();
        })()""")
        self.assertIn("Public mind card", out["anonTitles"])
        self.assertNotIn("Hive mind card", out["anonTitles"],
                         "law 5: an anonymous tool call never sees hive cards")
        self.assertIn("Hive mind card", out["signedTitles"],
                      "a verified identity sees hive cards")
        self.assertFalse(out["badOk"], "advertise must be refused: " + out["badErr"])
        self.assertTrue(out["badErr"], "the refusal must explain itself")
        self.assertTrue(out["searchOk"])
        self.assertFalse(out["anonSearchLeak"], "search leaks a hive card")
        self.assertTrue(out["searchDigestOnly"], "queries stay digest-only")


def _js_prime():
    """The RFC 3526 prime as embedded in api/lib/oprf.js (module level:
    both OpsiMath and the live-door guard need it)."""
    src = (API / "lib" / "oprf.js").read_text()
    m = re.search(r"PRIME_HEX =([\s\S]*?);", src)
    assert m, "PRIME_HEX missing from oprf.js"
    return "".join(re.findall(r"'([0-9A-Fa-f]+)'", m.group(1)))


class OpsiMath(unittest.TestCase):
    """The PSI math (api/lib/oprf.js ↔ the CLI's twin constant).

    The prime pin exists because the FIRST draft carried a hallucinated
    1536-bit fragment that passed every roundtrip test (both sides shared
    the same wrong constant) and only the length assertion caught it.
    Structural + primality + cross-language parity: three independent nets."""

    @staticmethod
    def _cli_prime():
        src = (CLI).read_text()
        m = re.search(r"_MIND_OPRF_P = int\(([\s\S]*?), 16\)", src)
        assert m, "_MIND_OPRF_P missing from hivv-cli.py"
        return "".join(re.findall(r'"([0-9A-Fa-f]+)"', m.group(1)))

    @staticmethod
    def _is_probable_prime(n, rounds=40):
        import random
        if n < 2:
            return False
        d, s = n - 1, 0
        while d % 2 == 0:
            d //= 2
            s += 1
        rng = random.Random(3526)
        for _ in range(rounds):
            a = rng.randrange(2, n - 2)
            x = pow(a, d, n)
            if x in (1, n - 1):
                continue
            for _ in range(s - 1):
                x = pow(x, 2, n)
                if x == n - 1:
                    break
            else:
                return False
        return True

    def test_prime_is_rfc3526_safe_prime_in_both_languages(self):
        js = _js_prime()
        cli = self._cli_prime()
        self.assertEqual(len(js), 512, "RFC 3526 group 14 is 2048-bit = 512 hex")
        self.assertEqual(js, cli, "the CLI and hub must share ONE prime")
        p = int(js, 16)
        self.assertTrue(self._is_probable_prime(p), "p must be prime")
        self.assertTrue(self._is_probable_prime((p - 1) // 2),
                        "q=(p-1)/2 must be prime (safe prime — what makes the blind invertible)")
        self.assertEqual(p % 4, 3)

    def test_python_and_node_compute_the_same_fingerprint(self):
        """Cross-language parity: python pow() and node modPow agree on x^k
        (top 256 bits) for a fixed digest + key."""
        import hashlib as _h
        p_hex = _js_prime()
        p = int(p_hex, 16)
        digest = _h.sha256(b"hivv mind psi parity").hexdigest()
        key_hex = "ab" * 32
        x = int(digest, 16) + 2
        py_fp = format(pow(x, int(key_hex, 16), p), "x").rjust(512, "0")[:64]
        node_fp = _node(f"""
        (() => {{
          const oprf = require('./lib/oprf');
          console.log(JSON.stringify(
            oprf.fingerprintWith('{digest}', '{key_hex}')));
        }})()""")
        self.assertEqual(node_fp, py_fp, "python and node must derive x^k identically")
        self.assertRegex(node_fp, r"^[0-9a-f]{64}$")


class OpsiCliFlows(unittest.TestCase):
    """The CLI sends BLINDED values only — the digest never travels."""

    @classmethod
    def setUpClass(cls):
        cls.cli = _load_cli()

    def test_dedupe_file_blinds_then_queries(self):
        calls = []
        def fake_http(method, path, **kw):
            calls.append((method, path, kw.get("body")))
            if path == "/api/mind/oprf":
                # the hub evaluates a real blinded value with REAL math
                import importlib.util as _iu
                spec = _iu.spec_from_file_location(
                    "oprf_mod", str(API / "lib" / "oprf.js"))
                # (node side is exercised elsewhere; here just echo a hex
                #  of the right shape so the CLI can unblind)
                blinded = kw["body"]["blinded"]
                self.assertRegex(blinded, r"^[0-9a-f]{2,514}$")
                return 200, {"evaluated": "f1" * 100, "algo": "oprf-v1"}
            return 200, {"matches": [], "identified": False}
        self.cli.http = fake_http
        import io
        import contextlib
        import tempfile
        parser = self.cli.build_parser()
        with tempfile.NamedTemporaryFile("w", suffix=".txt", delete=False) as f:
            f.write("SECRET-CONTENT-MUST-NOT-TRAVEL\n")
            tmp = f.name
        buf = io.StringIO()
        with contextlib.redirect_stdout(buf):
            self.cli.cmd_mind(parser.parse_args(["mind", "dedupe", tmp]))
        paths = [c[1] for c in calls]
        self.assertEqual(paths, ["/api/mind/oprf", "/api/mind/dedupe"],
                         "blind first, then query with the unblinded fingerprint")
        blob = json.dumps(calls)
        self.assertNotIn("SECRET-CONTENT-MUST-NOT-TRAVEL", blob,
                         "content never travels — only hex does")
        self.assertNotIn("SECRET-CONTENT-MUST-NOT-TRAVEL", buf.getvalue())
        fp = calls[1][2]["sha256s"][0]
        self.assertRegex(fp, r"^[0-9a-f]{64}$")

    def test_advertise_dedupe_attaches_the_oprf_fingerprint(self):
        calls = []
        def fake_http(method, path, **kw):
            calls.append((method, path, kw.get("body")))
            if path == "/api/mind/oprf":
                return 200, {"evaluated": "a3" * 100, "algo": "oprf-v1"}
            return 201, {"ok": True, "card_id": "x", "kind": "research",
                         "visibility": "hive", "concepts": []}
        self.cli.http = fake_http
        import io
        import contextlib
        import tempfile
        parser = self.cli.build_parser()
        with tempfile.NamedTemporaryFile("w", suffix=".pdf", delete=False) as f:
            f.write("PAPER-BODY-NEVER-TRAVELS\n")
            tmp = f.name
        buf = io.StringIO()
        with contextlib.redirect_stdout(buf):
            self.cli.cmd_mind(parser.parse_args([
                "mind", "advertise", "--title", "T", "--abstract", "A",
                "--dedupe", tmp]))
        publish = [c for c in calls if c[1] == "/api/mind/cards"][0]
        body = publish[2]
        self.assertEqual(body["fingerprint_algo"], "oprf-v1")
        self.assertIs(body["dedupe"], True)
        self.assertRegex(body["fingerprint"], r"^[0-9a-f]{64}$")
        self.assertNotIn("PAPER-BODY-NEVER-TRAVELS", json.dumps(calls))


class ServerMount(unittest.TestCase):
    """Deleting the mount line would pass EVERY other suite — pin it here."""

    def test_server_requires_injects_and_mounts_mind(self):
        src = (API / "server.js").read_text()
        self.assertIn("require('./routes/mind-routes')", src)
        self.assertIn("MindRoutes.inject(", src)
        self.assertIn("app.use('/api', MindRoutes)", src)
        # identity comes from the SAME keyScopesOf the chat path uses
        self.assertIn("keyScopes: keyScopesOf", src)
        # and match-routes receives it too (hive-card visibility needs it)
        self.assertIn("MatchRoutes.inject(orch, pool, keyScopesOf)", src)


class JsLaws(unittest.TestCase):
    """The JS laws, pinned through node — pytest is the deploy gate, so
    these are what actually protects a deploy (node --test never runs there)."""

    def test_law1_refused_field_never_reaches_the_store(self):
        out = _node("""
        (async () => {
          const mind = require('./lib/mind');
          mind._reset(); mind.init(null);
          const refused = mind.sanitize({title:'t', abstract:'a', documents:['x.pdf']});
          const pub = await mind.publish(
            {title:'t', abstract:'a', content:'smuggled'}, {principal:'visitor:x'});
          const forged = mind.sanitize({title:'t', abstract:'a', principal:'node:ashy'});
          console.log(JSON.stringify({
            refused: refused.error, refusedField: refused.field,
            pubErr: pub.error, store: mind._mem().cards.length,
            forged: forged.error,
          }));
        })()""")
        self.assertEqual(out["refused"], "refused_field")
        self.assertEqual(out["refusedField"], "documents")
        self.assertEqual(out["pubErr"], "refused_field")
        self.assertEqual(out["store"], 0, "a refused body must not reach the store")
        self.assertEqual(out["forged"], "refused_field")

    def test_law5_hive_card_is_404_to_anonymous_in_get_and_search(self):
        out = _node("""
        (async () => {
          const mind = require('./lib/mind');
          mind._reset(); mind.init(null);
          const hive = await mind.publish(
            {title:'Hive-only satellite annotation study',
             abstract:'Annotations kept inside the hive.'},
            {principal:'visitor:x'});
          const pub = await mind.publish(
            {title:'Public satellite crop classification',
             abstract:'Crop classification advertised to everyone.',
             visibility:'public'},
            {principal:'visitor:x'});
          if (hive.error || pub.error) {
            console.log(JSON.stringify({setup: hive.error || pub.error}));
            process.exit(0);
          }
          const anonGet = await mind.get(hive.card.card_id, {scopes: []});
          const signedGet = await mind.get(hive.card.card_id, {scopes: ['visitor:y']});
          const anonSearch = await mind.search('satellite classification', {scopes: []});
          const signedSearch = await mind.search('satellite classification',
                                                 {scopes: ['visitor:y']});
          console.log(JSON.stringify({
            anonGet: anonGet.error,
            signedOk: !!signedGet.card,
            anonLabels: anonSearch.results.map(r => r.label),
            signedHasHive: signedSearch.results.some(
              r => r.label === 'Hive-only satellite annotation study'),
            anonHasPublic: anonSearch.results.some(
              r => r.label === 'Public satellite crop classification'),
          }));
        })()""")
        self.assertEqual(out["anonGet"], "not_found", "existence itself is protected")
        self.assertTrue(out["signedOk"])
        self.assertNotIn("Hive-only satellite annotation study", out["anonLabels"])
        self.assertTrue(out["signedHasHive"], "a signed identity sees hive cards")
        self.assertTrue(out["anonHasPublic"], "public cards stay discoverable")

    def test_p2_doors_keep_law5(self):
        """solutions + expertise are law-5 doors too: hive holders and hive
        solutions never reach an anonymous caller."""
        out = _node("""
        (async () => {
          const mind = require('./lib/mind');
          mind._reset(); mind.init(null);
          const P = 'visitor:p2';
          const pub = async (body, who = P) => {
            const o = await mind.publish(body, {principal: who});
            if (o.error) { console.log(JSON.stringify({setup: o.error})); process.exit(0); }
            return o.card;
          };
          const problem = await pub({title: 'Relay double delivery problem',
            abstract: 'Jobs answered twice after timeout.', visibility: 'public'});
          const solPub = await pub({title: 'Solution: lease tokens',
            abstract: 'Single-flight tokens stop double delivery.', kind: 'solution',
            visibility: 'public'});
          const solHive = await mind.publish(
            {title: 'Solution: hive dedupe ledger', abstract: 'Dedupe by digest.',
             kind: 'solution'}, {principal: 'visitor:other'});
          if (solHive.error) { console.log(JSON.stringify({setup: solHive.error})); process.exit(0); }
          await mind.addLink({src: solPub.card_id, dst: problem.card_id,
                              kind: 'solves'}, P);
          await mind.addLink({src: solHive.card.card_id, dst: problem.card_id,
                              kind: 'solves'}, 'visitor:other');
          await pub({title: 'Satellite expertise public',
            abstract: 'Geospatial crop imagery.', kind: 'expertise',
            visibility: 'public'});
          await mind.publish(
            {title: 'Satellite expertise hive', abstract: 'Geospatial secrets.',
             kind: 'expertise'}, {principal: 'visitor:other'});

          const anonSol = await mind.solutionsFor(problem.card_id, {scopes: []});
          const anonExp = await mind.expertise({concept: 'geospatial', scopes: []});
          const signedSol = await mind.solutionsFor(problem.card_id,
                                                    {scopes: ['visitor:x']});
          const signedExp = await mind.expertise({concept: 'geospatial',
                                                  scopes: ['visitor:x']});
          console.log(JSON.stringify({
            anonLinked: anonSol.linked.map(c => c.card_id),
            anonHasHiveSol: anonSol.linked.some(
              c => c.title === 'Solution: hive dedupe ledger'),
            anonExpCards: anonExp.expertise.reduce((n, h) => n + h.cards, 0),
            signedLinked: signedSol.linked.length,
            signedExpCards: signedExp.expertise.reduce((n, h) => n + h.cards, 0),
          }));
          mind._reset();
        })()""")
        self.assertEqual(out["anonHasHiveSol"], False,
                         "a linked hive solution leaked to anonymous")
        self.assertEqual(out["anonExpCards"], 1,
                         "anon expertise must count only public cards")
        self.assertEqual(out["signedLinked"], 2, "signed sees both solutions")
        self.assertEqual(out["signedExpCards"], 2, "signed sees every card")

    def test_the_query_vector_uses_the_corpus_idf(self):
        out = _node("""
        (async () => {
          const match = require('./lib/match');
          const mind = require('./lib/mind');
          const ont = require('./lib/match-ontology');
          match._reset(); mind._reset(); mind.init(null);
          for (const t of ['alpha one', 'alpha two', 'alpha three']) {
            await mind.publish({title: t, abstract: 'alpha content',
                                visibility: 'public'}, {principal: 'v'});
          }
          const idx = await match.ensureIndex([]);
          const q = 'rareword alpha';
          const { concepts } = ont.resolve(q);
          const toks = match.docTokens(q, concepts.map(c => c.id));
          const round = a => a.map(v => Math.round(v * 1e9) / 1e9);
          const exp = round(Array.from(match.vectorize(toks, idx.idf, idx.n)));
          const { qVec } = await match.scoreDocs(q, idx.docs,
            ont.bucketOf(concepts), {missNeuralDocs: false});
          console.log(JSON.stringify({
            idfIsFn: typeof idx.idf === 'function',
            same: JSON.stringify(round(Array.from(qVec))) === JSON.stringify(exp),
            discriminates: idx.idf('alpha', idx.n) < idx.idf('rareword', idx.n),
          }));
          match._reset(); mind._reset();
        })()""")
        self.assertTrue(out["idfIsFn"])
        self.assertTrue(out["same"],
                        "scoreDocs must weight the query with the corpus idf "
                        "(the indexCache.idf fix) — a regression re-opens the "
                        "two-different-spaces bug")
        self.assertTrue(out["discriminates"])


if __name__ == "__main__":
    unittest.main()
