"""HIVV-EVAL — the model quality benchmark (the ask: "a model quality
benchmark ... community nodes could contribute benchmark results").

What this pins, and why each law matters:

  * THE SUITES are real: 14 collections load through the CLI's own loader,
    each carries a Submission-Test canary, each uses only deterministic
    graders, each declares a category the board can group by.
  * THE SPEC FINGERPRINT holds: adding a `category` label to a pre-existing
    suite did NOT move its suite_hash — the hash covers cases only, so a
    reworded description never invalidates a stored run.
  * THE ALLOWLIST IS THE PRIVACY BOUNDARY: a submission carrying a prompt or
    an answer is refused at the door (refused_field), before any store sees
    it. Raw model output never enters hivv_eval_runs.
  * null != 0: a run where every case was skipped reports pass_rate null,
    and the model board renders an empty category as a NOTE, never a zero.
  * THE ANTI-FLUKE STATISTIC: 2/2 must never outrank 40/45. Quality ranks
    on the Wilson lower bound, so evidence depth is part of the score.
  * THE DISPATCH TRAP: 'eval report' reaches its handler and can never fall
    through to the smart-default and get sent to the model as chat.
  * THE NINE-BEE-BOARD CONTRACT still holds — model quality rides as a
    SECOND array (model_categories), never a mutation of the nine keys.

The JS laws ride `node -e` because pytest is the deploy gate.
"""

from __future__ import annotations

import importlib.util
import json
import pathlib
import re
import subprocess
import unittest

REPO = pathlib.Path(__file__).resolve().parents[1]
CLI = REPO / "public_html" / "hivv-cli.py"
SUITES = REPO / "eval-suites"
API = REPO / "api"
MIGRATIONS = REPO / "api" / "migrations"


def _load_cli():
    spec = importlib.util.spec_from_file_location("hivv_cli_bench", CLI)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def _src(rel: str) -> str:
    """Read a repo source file by its REPO-RELATIVE path.

    The path is written as a full literal ("api/lib/eval-runs.js") rather
    than an API / "lib" / ... chain on purpose: tests/gen_testmap.py builds
    its coverage map from path LITERALS, so a chained expression is invisible
    to it and the file would be reported as unmapped.
    """
    return (REPO / rel).read_text(encoding="utf-8")


def _node(script: str):
    """Run a node snippet in api/ and parse its JSON stdout."""
    proc = subprocess.run(
        ["node", "-e", script],
        cwd=str(API), capture_output=True, text=True, timeout=60,
    )
    assert proc.returncode == 0, f"node failed: {proc.stderr[:900]}"
    return json.loads(proc.stdout)


class Suites(unittest.TestCase):
    """The task collections are real, loadable, and honest."""

    def test_at_least_ten_suites_exist(self):
        files = sorted(SUITES.glob("*.json"))
        self.assertGreaterEqual(
            len(files), 14,
            f"expected the 4 seed suites + 10 category suites, found "
            f"{[f.name for f in files]}")

    def test_every_suite_loads_through_the_cli_loader(self):
        mod = _load_cli()
        for f in sorted(SUITES.glob("*.json")):
            s = mod._eval_load_suite(str(f))
            self.assertTrue(s["cases"], f"{f.name} must carry cases")

    def test_every_suite_carries_a_canary(self):
        """Law 2 (Submission Test) — every suite, no exceptions."""
        mod = _load_cli()
        for f in sorted(SUITES.glob("*.json")):
            s = mod._eval_load_suite(str(f))
            canaries = [c for c in s["cases"]
                        if c["expect"].get("type") == "abstains"]
            self.assertTrue(canaries, f"{f.name} has no Submission-Test canary")

    def test_every_suite_declares_a_category(self):
        """The board groups by category — a suite without one is invisible
        to every quality ranking except 'overall'."""
        for f in sorted(SUITES.glob("*.json")):
            data = json.loads(f.read_text(encoding="utf-8"))
            self.assertTrue(
                data.get("category"),
                f"{f.name} must declare a category (knowledge/math/coding/...)")
            self.assertRegex(data["category"], r"^[a-z]+$")

    def test_seed_graders_stay_deterministic(self):
        mod = _load_cli()
        for f in sorted(SUITES.glob("*.json")):
            s = mod._eval_load_suite(str(f))
            for c in s["cases"]:
                self.assertIn(
                    c["expect"].get("type", "contains"), mod._EVAL_GRADERS,
                    f"{f.name}/{c['id']}: non-deterministic grader")

    def test_case_ids_unique_within_a_suite(self):
        for f in sorted(SUITES.glob("*.json")):
            data = json.loads(f.read_text(encoding="utf-8"))
            ids = [c.get("id") for c in data["cases"]]
            self.assertEqual(len(ids), len(set(ids)),
                             f"{f.name} has duplicate case ids")

    def test_the_ten_asked_categories_are_covered(self):
        """The ask named ten kinds of task. Every one must have a home."""
        cats = set()
        for f in SUITES.glob("*.json"):
            cats.add(json.loads(f.read_text(encoding="utf-8"))["category"])
        for want, label in [
            ("knowledge", "general knowledge"),
            ("math", "mathematical reasoning"),
            ("coding", "coding"),
            ("json", "JSON generation"),
            ("multilingual", "multilingual translation"),
            ("longcontext", "long-context retrieval"),
            ("instruction", "instruction following"),
            ("tools", "tool calling"),
            ("vision", "image understanding"),
            ("summary", "summarization"),
        ]:
            self.assertIn(want, cats, f"no suite covers: {label}")

    def test_vision_images_ride_as_a_field_not_as_text(self):
        """router.js messagesNeedVision() looks for an image_url PART in an
        content ARRAY. Base64 stuffed into the prompt string ships as text
        and the model reads gibberish, not pixels."""
        data = json.loads(
            (SUITES / "image-understanding.json").read_text(encoding="utf-8"))
        with_image = [c for c in data["cases"] if c.get("image")]
        self.assertTrue(with_image, "vision cases must carry an image field")
        for c in with_image:
            self.assertTrue(str(c["image"]).startswith("data:image/"),
                            f"{c['id']}: image must be a data URI")
            # the image must NOT also be inlined in the prompt text
            self.assertNotIn("base64", c["prompt"],
                             f"{c['id']}: image leaked into prompt text")
            self.assertEqual(c.get("requires"), "vision")

    def test_future_green_no_dates_in_prompts(self):
        """A benchmark with a date in it scores differently next year."""
        for f in SUITES.glob("*.json"):
            data = json.loads(f.read_text(encoding="utf-8"))
            for c in data["cases"]:
                if c.get("image"):
                    continue  # data URIs are hex, not prose
                self.assertNotRegex(
                    c["prompt"], r"\b(20[2-9][0-9])-(0[1-9]|1[0-2])-",
                    f"{f.name}/{c['id']}: dated prompt breaks comparability")


class SpecFingerprint(unittest.TestCase):
    """suite_hash covers CASES only — a label never invalidates a run."""

    EXPECTED = {
        "general-reasoning": "033ad573625d",
        "islamic-knowledge": "4b5bcc9474a3",
        "submission-canaries": "f82953288342",
        "websearch": "a288ef1fdc8b",
    }

    def test_labels_did_not_move_the_seed_hashes(self):
        """Adding 'category' to the four seed suites must not change their
        fingerprints — stored runs stay comparable across this release."""
        mod = _load_cli()
        for name, want in self.EXPECTED.items():
            s = mod._eval_load_suite(str(SUITES / f"{name}.json"))
            got = mod._suite_hash(s)[:12]
            self.assertEqual(got, want,
                             f"{name}: hash moved {got} != {want}")

    def test_hash_is_formatting_independent(self):
        mod = _load_cli()
        s = mod._eval_load_suite(str(SUITES / "math.json"))
        h1 = mod._suite_hash(s)
        h2 = mod._eval_load_suite(str(SUITES / "math.json"))
        self.assertEqual(h1, mod._suite_hash(h2))

    def test_a_changed_case_moves_the_hash(self):
        mod = _load_cli()
        s = mod._eval_load_suite(str(SUITES / "math.json"))
        before = mod._suite_hash(s)
        s["cases"][0]["prompt"] = "different prompt"
        self.assertNotEqual(before, mod._suite_hash(s),
                            "a changed expectation must invalidate the spec")


class AllowlistIsTheBoundary(unittest.TestCase):
    """Law 2: raw prompts and raw answers never enter the ledger."""

    def setUp(self):
        self.mod = _node(
            "const er=require('./lib/eval-runs');"
            "console.log(JSON.stringify({allowed:[...er.ALIVE||er.ALLOWED]}));"
        )

    def _sanitize(self, body: dict) -> dict:
        return _node(
            "const er=require('./lib/eval-runs');"
            f"console.log(JSON.stringify(er.sanitize({json.dumps(body)})));"
        )

    def test_a_prompt_is_refused(self):
        out = self._sanitize({"suite": "math", "suite_hash": "a" * 64,
                              "total_count": 9, "prompt": "steal me"})
        self.assertFalse(out["ok"])
        self.assertEqual(out["error"], "refused_field")
        self.assertEqual(out["field"], "prompt")

    def test_an_answer_is_refused(self):
        out = self._sanitize({"suite": "math", "suite_hash": "a" * 64,
                              "total_count": 9, "answer": "42"})
        self.assertFalse(out["ok"])
        self.assertEqual(out["field"], "answer")

    def test_results_array_is_refused(self):
        """Per-case detail stays on the box; the hub gets the summary."""
        out = self._sanitize({"suite": "math", "suite_hash": "a" * 64,
                              "total_count": 9, "results": []})
        self.assertFalse(out["ok"])
        self.assertEqual(out["field"], "results")

    def test_a_clean_body_is_accepted(self):
        out = self._sanitize({"suite": "math", "suite_hash": "a" * 64,
                              "category": "math", "model": "gemma-4",
                              "pass_count": 8, "total_count": 9,
                              "skipped_count": 0, "client": "cli"})
        self.assertTrue(out["ok"], out)
        self.assertEqual(out["run"]["pass_count"], 8)

    def test_pass_cannot_exceed_total(self):
        out = self._sanitize({"suite": "math", "suite_hash": "a" * 64,
                              "pass_count": 10, "total_count": 9,
                              "skipped_count": 0})
        self.assertFalse(out["ok"])

    def test_skipped_cannot_exceed_total(self):
        out = self._sanitize({"suite": "math", "suite_hash": "a" * 64,
                              "pass_count": 0, "total_count": 9,
                              "skipped_count": 12})
        self.assertFalse(out["ok"])

    def test_bad_suite_hash_is_refused(self):
        out = self._sanitize({"suite": "math", "suite_hash": "not-hex",
                              "total_count": 9})
        self.assertFalse(out["ok"])

    def test_rate_is_derived_not_trusted(self):
        """A caller claiming pass_rate 1.0 alongside 1/9 counts is ignored:
        the hub recomputes from the counts."""
        out = self._sanitize({"suite": "math", "suite_hash": "a" * 64,
                              "pass_count": 1, "total_count": 9,
                              "skipped_count": 0, "pass_rate": 1.0})
        self.assertTrue(out["ok"])
        self.assertAlmostEqual(out["run"]["pass_rate"], 0.111, places=3)

    def test_nothing_ran_means_null_not_zero(self):
        out = self._sanitize({"suite": "image-understanding",
                              "suite_hash": "b" * 64,
                              "pass_count": 0, "total_count": 5,
                              "skipped_count": 5})
        self.assertTrue(out["ok"], out)
        self.assertIsNone(out["run"]["pass_rate"],
                          "an all-skipped run must report null, never 0.0")


class LocalFirstPipeline(unittest.TestCase):
    """pool === null is a VALID configuration — the whole loop works."""

    def _run(self):
        script = r'''
const er = require('./lib/eval-runs');
const mb = require('./lib/model-board');
er.init(null, { dataDir: process.env.TMPD });
(async () => {
  const H = c => c.repeat(64);
  const subs = [
    {run_id:'r1', suite:'math', suite_hash:H('a'), category:'math',
     model:'gemma-4', pass_count:8, total_count:9, skipped_count:0, avg_ms:700},
    {run_id:'r2', suite:'math', suite_hash:H('a'), category:'math',
     model:'gemma-4', pass_count:9, total_count:9, skipped_count:0, avg_ms:650},
    {run_id:'r1', suite:'math', suite_hash:H('a'), category:'math',
     model:'gemma-4', pass_count:8, total_count:9, skipped_count:0},
    {run_id:'r4', suite:'image-understanding', suite_hash:H('d'),
     category:'vision', model:'gemma-4', pass_count:0, total_count:5,
     skipped_count:5},
  ];
  const results = [];
  for (const s of subs) {
    const r = await er.submit(s, { principal: 'visitor:x', node_id: 'bee1' });
    results.push({ id: s.run_id, ok: r.ok, dup: !!r.duplicate });
  }
  const agg = await er.aggregate({ days: 30, group_by: 'model' });
  const list = await er.list({ limit: 50 });
  const board = mb.build({ evalGroups: agg.groups });
  const math = agg.groups.find(g => g.suite === 'math');
  const vis = agg.groups.find(g => g.suite === 'image-understanding');
  console.log(JSON.stringify({
    results,
    total: list.total,
    groups: agg.groups.length,
    mathRate: math ? math.pass_rate : 'MISSING',
    mathPass: math ? math.pass : null,
    visRate: vis ? vis.pass_rate : 'MISSING',
    emptyNotes: board.categories.filter(c => !c.rows.length && c.note).length,
    rowsCount: board.categories.filter(c => c.rows.length > 0).length,
    categories: board.categories.length,
    anyZeroNote: board.categories.some(c => !c.rows.length && / 0 /.test(c.note||'')),
  }));
})().catch(e => { console.error(e); process.exit(1); });
'''
        import os
        import tempfile
        with tempfile.TemporaryDirectory() as td:
            env = dict(os.environ, TMPD=td)
            proc = subprocess.run(["node", "-e", script], cwd=str(API),
                                  capture_output=True, text=True, timeout=60,
                                  env=env)
            self.assertEqual(proc.returncode, 0, proc.stderr[:900])
            return json.loads(proc.stdout)

    def test_submissions_dedupe_by_run_id(self):
        out = self._run()
        self.assertEqual(out["total"], 3,
                         "5 submitted, 1 exact duplicate -> 3 rows")

    def test_pooling_is_counts_not_averaged_rates(self):
        """8/9 then 9/9 pools to 17/18 = 0.944 — averaging the rates would
        give (0.889+1.0)/2 = 0.944 here, but would lie for uneven modes."""
        out = self._run()
        self.assertEqual(out["mathPass"], 17)
        self.assertAlmostEqual(out["mathRate"], 0.944, places=3)

    def test_all_skipped_group_is_null_never_zero(self):
        out = self._run()
        self.assertIsNone(out["visRate"],
                          "vision with no vision model must be null")

    def test_every_category_has_rows_or_a_note(self):
        """The real law: no category is ever silent. This pipeline HAS data
        (math + vision runs), so some categories carry rows and the rest
        must carry a note — never neither, never both-as-zero."""
        out = self._run()
        self.assertEqual(out["categories"], 9)
        self.assertEqual(out["emptyNotes"] + out["rowsCount"], 9,
                         "every category must have rows or a note")
        self.assertFalse(out["anyZeroNote"],
                         "an empty note must never contain a bare zero")


class AntiFlukeStatistic(unittest.TestCase):
    """Law 3 of the model board: evidence depth is part of the score."""

    def test_two_of_two_never_outranks_forty_of_fortyfive(self):
        out = _node(
            "const mb=require('./lib/model-board');"
            "console.log(JSON.stringify({"
            " a: mb.wilsonLower(2,2), b: mb.wilsonLower(40,45),"
            " c: mb.wilsonLower(0,0), d: mb.wilsonLower(9,9)}));"
        )
        self.assertLess(out["a"], out["b"],
                        "2/2 must rank below 40/45 — a fluke cannot top "
                        "a well-evidenced run")
        # Evidence depth is part of the score: 9/9 (0.701) sits BELOW 40/45
        # (0.765) because 45 cases are stronger evidence than 9, even though
        # 9/9 is a perfect raw score. That is the law working, not a bug —
        # a perfect tiny sample is still a tiny sample.
        self.assertLess(out["d"], out["b"],
                        "9/9 must not outrank 40/45 — depth is evidence")
        self.assertGreater(out["d"], out["a"],
                        "9/9 must still beat 2/2 — same rate, more evidence")
        self.assertIsNone(out["c"], "0/0 is null, not 0")

    def test_bounded_to_the_unit_interval(self):
        for p, n in [(0, 1), (1, 1), (5, 5), (50, 100), (99, 100)]:
            v = _node(
                f"const mb=require('./lib/model-board');"
                f"console.log(JSON.stringify(mb.wilsonLower({p},{n})));"
            )
            self.assertIsNotNone(v)
            self.assertGreaterEqual(v, 0.0)
            self.assertLessEqual(v, 1.0)


class ModelBoard(unittest.TestCase):
    """Nine model categories, same laws as the bee board."""

    def test_nine_categories_each_with_method_and_source(self):
        out = _node("const mb=require('./lib/model-board');"
                    "console.log(JSON.stringify(mb.build({})));")
        self.assertEqual(len(out["categories"]), 9)
        for c in out["categories"]:
            self.assertTrue(c["title"], c["key"])
            self.assertTrue(c["question"], c["key"])
            self.assertGreater(len(c["method"]), 40,
                               f"{c['key']} must explain HOW it measures")
            self.assertTrue(c["source"], f"{c['key']} must cite its source")

    def test_empty_board_is_notes_not_zeros(self):
        out = _node("const mb=require('./lib/model-board');"
                    "console.log(JSON.stringify(mb.build({})));")
        for c in out["categories"]:
            self.assertEqual(c["rows"], [], c["key"])
            self.assertTrue(c["note"], f"{c['key']} must carry an empty note")
            self.assertGreater(len(c["note"]), 15, c["key"])

    def test_no_math_random_anywhere(self):
        """The law is about CODE, not prose — the file's own header says
        'No Math.random', so the check strips comments first (matching the
        leaderboard test's intent rather than its literal)."""
        src = _src("api/lib/model-board.js")
        code = "\n".join(
            line for line in src.split("\n")
            if not line.lstrip().startswith("//"))
        self.assertNotIn("Math.random(", code,
                         "a measurement must never be random")

    def test_unknown_cost_is_not_free(self):
        """A model with no cost measurement must not appear on the free
        board — 'unknown' is not 'complimentary'."""
        out = _node(r'''
const mb=require('./lib/model-board');
const H=c=>c.repeat(64);
const g=[{subject:'mystery',suite:'math',suite_hash:H('a'),category:'math',
  runs:3,pass:24,total:27,skipped:0,avg_ms:500,contributors:1,last_at:Date.now()}];
const b=mb.build({evalGroups:g});   // no provByModel at all
const free=b.categories.find(c=>c.key==='m_free');
const dollar=b.categories.find(c=>c.key==='m_dollar');
console.log(JSON.stringify({freeRows:free.rows.length,dollarRows:dollar.rows.length,
  freeNote:free.note}));
''')
        self.assertEqual(out["freeRows"], 0,
                         "no cost data must not read as free")
        self.assertEqual(out["dollarRows"], 0)
        self.assertTrue(out["freeNote"])

    def test_alias_models_never_rank(self):
        out = _node(r'''
const mb=require('./lib/model-board');
const H=c=>c.repeat(64);
const g=['auto','local','relay','unknown'].map(m=>({
  subject:m,suite:'math',suite_hash:H('a'),category:'math',
  runs:5,pass:45,total:45,skipped:0,avg_ms:100,contributors:1,last_at:Date.now()}));
const b=mb.build({evalGroups:g});
const any=b.categories.some(c=>c.rows.length>0);
console.log(JSON.stringify({any:any}));
''')
        self.assertFalse(out["any"],
                         "transport aliases are not models and must not rank")

    def test_a_thin_run_never_tops_the_board(self):
        """6 pooled cases is the floor — 3 cases of perfect scores is noise."""
        out = _node(r'''
const mb=require('./lib/model-board');
const H=c=>c.repeat(64);
const thin={subject:'lucky',suite:'math',suite_hash:H('a'),category:'math',
  runs:1,pass:3,total:3,skipped:0,avg_ms:100,contributors:1,last_at:Date.now()};
const solid={subject:'steady',suite:'math',suite_hash:H('a'),category:'math',
  runs:4,pass:40,total:45,skipped:0,avg_ms:200,contributors:2,last_at:Date.now()};
const b=mb.build({evalGroups:[thin,solid]});
const r=b.categories.find(c=>c.key==='m_reasoning');
console.log(JSON.stringify({rows:r.rows.map(x=>x.subject),note:r.note}));
''')
        self.assertEqual(out["rows"], ["steady"],
                         "a 3-case run is below the evidence floor")


class BeeBoardContract(unittest.TestCase):
    """The nine bee categories are a CONTRACT — model quality rides beside
    them as a second array, never as a mutation of the nine."""

    def test_nine_keys_in_order_still_hold(self):
        out = _node("const lb=require('./lib/leaderboard');"
                    "console.log(JSON.stringify(lb.build({})));")
        keys = [c["key"] for c in out["categories"]]
        self.assertEqual(keys, [
            "fastest", "reliable", "reviewer", "researcher", "tooluser",
            "reasoning", "value", "localmodel", "collaborative",
        ])

    def test_model_categories_are_a_separate_array(self):
        src = _src("api/routes/honey-routes.js")
        self.assertIn("model_categories", src,
                      "the model board must be published")
        self.assertIn("modelBoard.build", src)

    def test_a_broken_model_source_cannot_500_the_bee_board(self):
        src = _src("api/routes/honey-routes.js")
        self.assertIn("model_error", src,
                      "a failing model board must degrade, not throw")


class RoutesAndMount(unittest.TestCase):
    """The doors exist and are mounted."""

    def test_routes_file_declares_four_doors(self):
        src = _src("api/routes/eval-routes.js")
        for door in ["router.post('/runs'", "router.get('/runs'",
                     "router.get('/board'", "router.get('/suites'"]:
            self.assertIn(door, src, f"missing door: {door}")

    def test_server_mounts_the_routes(self):
        src = _src("api/server.js")
        self.assertIn("app.use('/api/eval', EvalRoutes)", src)
        self.assertIn("EvalRoutes.inject", src)

    def test_public_reads_drop_principal(self):
        """Identity never rides a public read (the MIND/MEMORY law)."""
        src = _src("api/routes/eval-routes.js")
        self.assertIn("delete out.principal", src)

    def test_write_door_has_a_per_ip_limiter(self):
        """A flooder can rotate a header, never an IP (mind-routes lesson).

        The call also names its CLASS ('write') — reads, writes and runs
        keep separate budgets, because sharing one counter let a page that
        listed suites starve its own run budget (found live, pinned in
        test_eval_routes.py). An unnamed class would rejoin the shared
        bucket this exists to prevent.
        """
        src = _src("api/routes/eval-routes.js")
        self.assertIn("_limited(_ip(req), WRITE_MAX, 'write')", src)
        # and no call may be left unnamed
        bare = re.findall(r"_limited\(_ip\(req\),\s*\w+\)", src)
        self.assertEqual(bare, [], f"limiter call without a class: {bare}")

    def test_migration_exists_and_is_idempotent(self):
        m = MIGRATIONS / "049_hivv_eval_runs.sql"
        self.assertTrue(m.is_file(), "migration 049 is the durable path")
        sql = m.read_text(encoding="utf-8")
        self.assertIn("CREATE TABLE IF NOT EXISTS hivv_eval_runs", sql)
        self.assertIn("CREATE UNIQUE INDEX IF NOT EXISTS hivv_eval_runs_run_id", sql)
        self.assertIn("CREATE INDEX IF NOT EXISTS hivv_eval_runs_suite_at", sql)

    def test_migration_name_does_not_collide(self):
        """The 043 lesson: CREATE TABLE IF NOT EXISTS on a name you did not
        check is not idempotent, it is INVISIBLE."""
        others = [p.name for p in MIGRATIONS.glob("*.sql")
                  if p.name != "049_hivv_eval_runs.sql"]
        for p in MIGRATIONS.glob("*.sql"):
            sql = p.read_text(encoding="utf-8")
            if "CREATE TABLE hivv_eval_runs" in sql and p.name != "049_hivv_eval_runs.sql":
                self.fail(f"{p.name} also creates hivv_eval_runs")

    def test_lib_schema_matches_migration(self):
        """ensureSchema() must carry the FULL statement set — a self-heal
        that creates the table without its indexes is a half-migrated box
        (the 034 lesson)."""
        mig = (MIGRATIONS / "049_hivv_eval_runs.sql").read_text(encoding="utf-8")
        lib = _src("api/lib/eval-runs.js")
        for token in ["hivv_eval_runs_run_id", "hivv_eval_runs_suite_at",
                      "hivv_eval_runs_category_at", "hivv_eval_runs_model_at"]:
            self.assertIn(token, mig, f"migration missing {token}")
            self.assertIn(token, lib, f"ensureSchema missing {token}")
        for col in ["suite_hash", "pass_count", "total_count", "skipped_count",
                    "pass_rate", "answered_by", "principal", "node_id"]:
            self.assertIn(col, mig)
            self.assertIn(col, lib)


class CliWiring(unittest.TestCase):
    """'eval report' reaches its handler — and never the model."""

    def setUp(self):
        self.src = CLI.read_text(encoding="utf-8", errors="replace")

    def test_report_is_in_the_dispatch_allowlist(self):
        self.assertIn('in ("run", "cases", "baseline", "compare", "report")',
                      self.src)

    def test_report_has_a_handler(self):
        mod = _load_cli()
        self.assertIn("eval report", mod.COMMANDS)
        self.assertTrue(callable(mod.COMMANDS["eval report"]))
        self.assertTrue(hasattr(mod, "cmd_eval_report"))

    def test_report_is_a_parser_subcommand(self):
        self.assertIn('ev_sub.add_parser("report"', self.src)

    def test_run_has_a_report_flag(self):
        self.assertIn('sp_er.add_argument("--report"', self.src)

    def test_chooser_advertises_report(self):
        mod = _load_cli()
        import io
        import contextlib
        buf = io.StringIO()
        with contextlib.redirect_stdout(buf):
            mod.cmd_eval(None)
        self.assertIn("eval report", buf.getvalue())

    def test_payload_carries_no_raw_text(self):
        mod = _load_cli()
        run = {"suite": "math", "suite_hash": "a" * 64,
               "modes": ["smart"], "model_pin": "gemma-4", "duration_ms": 100,
               "summary": {"smart": {"pass": 5, "total": 6, "skipped": 0,
                                     "pass_rate": 0.833, "avg_ms": 400}},
               "results": [{"mode": "smart", "id": "x", "pass": True,
                            "answer": "SECRET ANSWER",
                            "detail": "want 42",
                            "answered_by": "bee1/gemma-4 (direct)"}]}
        p = mod._eval_report_payload(run)
        blob = json.dumps(p)
        self.assertNotIn("SECRET ANSWER", blob)
        self.assertNotIn("answer", p)
        self.assertNotIn("results", p)
        self.assertNotIn("detail", p)
        # every field must be on the hub's allowlist
        allowed = _node("const er=require('./lib/eval-runs');"
                        "console.log(JSON.stringify([...er.ALLOWED]));")
        for k in p:
            self.assertIn(k, allowed, f"{k} would be refused by the hub")

    def test_payload_total_includes_skipped(self):
        """The hub's contract: total = asked + skipped. Sending asked-only
        makes skipped > total, which the hub rightly refuses."""
        mod = _load_cli()
        run = {"suite": "image-understanding", "suite_hash": "b" * 64,
               "modes": ["smart"],
               "summary": {"smart": {"pass": 0, "total": 0, "skipped": 5,
                                     "pass_rate": None, "avg_ms": 0}},
               "results": []}
        p = mod._eval_report_payload(run)
        self.assertEqual(p["total_count"], 5)
        self.assertEqual(p["skipped_count"], 5)
        self.assertNotIn("pass_rate", p,
                         "a null rate is dropped; the hub re-derives null")

    def test_payload_round_trips_through_the_hub_sanitizer(self):
        """The real contract test: a payload this CLI builds must be
        ACCEPTED by eval-runs.sanitize()."""
        mod = _load_cli()
        run = {"suite": "math", "suite_hash": "c" * 64,
               "modes": ["quality", "fast"], "model_pin": "gemma-4",
               "duration_ms": 5000,
               "summary": {
                   "quality": {"pass": 8, "total": 9, "skipped": 0,
                               "pass_rate": 0.889, "avg_ms": 700},
                   "fast": {"pass": 7, "total": 9, "skipped": 0,
                            "pass_rate": 0.778, "avg_ms": 300}},
               "results": [{"mode": "quality", "id": "a", "pass": True,
                            "answered_by": "bee1/gemma-4 (direct)"}]}
        p = mod._eval_report_payload(run)
        out = _node("const er=require('./lib/eval-runs');"
                    f"console.log(JSON.stringify(er.sanitize({json.dumps(p)})));")
        self.assertTrue(out["ok"], out)
        # pooled, not averaged: 15/18 = 0.833, mean(0.889,0.778)=0.834
        self.assertAlmostEqual(out["run"]["pass_rate"], 0.833, places=3)

    def test_strict_ignores_skipped_cases(self):
        """A skipped case is not a failure — --strict must not exit 1 on it."""
        mod = _load_cli()
        self.assertIn('r["pass"] is False for r in results', self.src)
        self.assertNotIn('any(not r["pass"] for r in results)', self.src)

    def test_summary_counts_skipped_separately(self):
        self.assertIn('"skipped": skipped', self.src)
        self.assertIn('asked = [r for r in rows if r["pass"] is not None]',
                      self.src)


    def test_the_payload_carries_the_suite_category(self):
        """Without category the hub stores NULL and every category-filtered
        board (reasoning, coding, multilingual, instruction) stays empty
        while 'overall' fills — overall is the only board that does not
        filter. Found by watching m_reasoning stay empty after two real runs
        had already landed in the ledger."""
        mod = _load_cli()
        run = {"suite": "math", "suite_hash": "d" * 64,
               "category": "math", "modes": ["balanced"],
               "summary": {"balanced": {"pass": 5, "total": 9, "skipped": 0,
                                        "pass_rate": 0.556, "avg_ms": 500}},
               "results": []}
        p = mod._eval_report_payload(run)
        self.assertEqual(p.get("category"), "math")
        # an older saved run with no category stays NULL — never guessed
        # from the suite's name, because a renamed suite would then lie
        run.pop("category")
        p2 = mod._eval_report_payload(run)
        self.assertIsNone(p2.get("category"))

    def test_run_record_stores_the_category(self):
        """cmd_eval_run must put the suite's category in the saved doc, or
        the report above has nothing to send."""
        src = CLI.read_text(encoding="utf-8", errors="replace")
        self.assertIn('"category": suite.get("category")', src)


class VisionSkip(unittest.TestCase):
    """A case the model cannot honestly be asked is skipped, not failed."""

    def test_helpers_exist(self):
        mod = _load_cli()
        for fn in ("_eval_vision", "_eval_can_run", "_eval_skip_reason"):
            self.assertTrue(hasattr(mod, fn), f"missing {fn}")

    def test_unknown_requirement_still_runs(self):
        """We never silently shrink a suite: an unrecognised requirement
        runs rather than vanishing."""
        mod = _load_cli()
        cache: dict = {}
        self.assertTrue(mod._eval_can_run("telepathy", "gemma-4", cache))

    def test_vision_without_a_pin_is_skipped_with_a_reason(self):
        mod = _load_cli()
        cache: dict = {}
        self.assertFalse(mod._eval_can_run("vision", None, cache))
        reason = mod._eval_skip_reason("vision", None, cache)
        self.assertTrue(reason)
        self.assertIn("--model", reason, "the reason must say how to fix it")


class LiveSuiteInventory(unittest.TestCase):
    """The inventory the CLI and the page read."""

    def test_categories_used_by_the_board_exist_in_the_suites(self):
        """Every category the model board filters on is either produced by
        a suite or the board's empty note explains itself — a typo in a
        category name would silently empty a ranking."""
        board_cats = _node(
            "const mb=require('./lib/model-board');"
            "console.log(JSON.stringify(mb.CATEGORIES"
            ".filter(c=>c.cats).flatMap(c=>c.cats)));")
        suite_cats = set()
        for f in SUITES.glob("*.json"):
            suite_cats.add(json.loads(f.read_text(encoding="utf-8"))["category"])
        for c in board_cats:
            self.assertIn(c, suite_cats,
                          f"board filters on category {c!r} but no suite "
                          f"produces it — this ranking would never fill")


if __name__ == "__main__":
    unittest.main()
