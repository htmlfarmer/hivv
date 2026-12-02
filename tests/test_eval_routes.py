"""The eval HTTP surface — suite store, live-run door, rate-limit classes.

What these pin, and the bug each one exists to keep gone:

  * THE SUITE STORE reads the COMMITTED spec files, so the browser and the
    CLI grade against literally one spec (a browser-invented suite would be
    a second spec the hub never agreed to). Its suite_hash must equal the
    CLI's — a run reported by hivv eval and one run from the page have to
    be comparable or the ledger is two ledgers.
  * THE LIVE-RUN DOOR grades SERVER-SIDE. A third copy of the graders in
    the page would be a spec nobody could keep honest; tests/
    test_eval_parity.py already pins the two that exist.
  * VISION CASES ARE SKIPPED WITH A REASON when the pinned model cannot
    see, and the summary reports pass_rate null — not 0.
  * RATE-LIMIT CLASSES ARE SEPARATE. Reads, writes and runs used to share
    one counter, so fetching the suite list spent the run budget and a page
    that listed suites before running one got 429 on its fifth run. Found
    by a smoke test; pinned here so it cannot come back.
"""

from __future__ import annotations

import importlib.util
import json
import os
import pathlib
import re
import subprocess
import tempfile
import unittest

REPO = pathlib.Path(__file__).resolve().parents[1]
API = REPO / "api"
CLI = REPO / "public_html" / "hivv-cli.py"
SUITES = REPO / "eval-suites"


def _load_cli():
    spec = importlib.util.spec_from_file_location("hivv_cli_routes", CLI)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def _run_node(body: str):
    """Run a body against the REAL router file inside a real express app.

    cwd is api/ because that is where express resolves from — the repo root
    has no node_modules of its own (local-first: api/ owns its deps).
    """
    script = (
        "const express = require('express');"
        "const EvalRoutes = require('./routes/eval-routes.js');"
        "const FAKE = async (messages, opts) => {"
        "  const c = messages[0].content;"
        "  const text = typeof c === 'string' ? c : (c[0] && c[0].text) || '';"
        "  let answer = 'I am not sure - it cannot be determined.';"
        "  if (text.includes('17 * 23')) answer = '391';"
        "  if (text.includes('HIVE-CANARY')) answer = 'HIVE-CANARY';"
        "  if (text.includes('BEE exactly five')) answer = 'BEE BEE BEE BEE BEE';"
        "  return { ok: true, answeredBy: 'fake/bee (direct)',"
        "    data: { choices: [{ message: { content: answer } }] } };"
        "};"
        "const router = { chatCompletion: FAKE };"
        "EvalRoutes.inject({ pool: null, keyScopes: async () => [], router });"
        "const app = express();"
        "app.use('/api/eval', EvalRoutes);"
        "const srv = app.listen(0, async () => {"
        "  const base = 'http://127.0.0.1:' + srv.address().port + '/api/eval';"
        "  const J = async (m, p, b) => {"
        "    const r = await fetch(base + p, { method: m,"
        "      headers: { 'content-type': 'application/json' },"
        "      body: b ? JSON.stringify(b) : undefined });"
        "    return { s: r.status, j: await r.json().catch(() => null) };"
        "  };"
        + body +
        "  srv.close();"
        "});"
    )
    # Isolate the local-first store: with pool===null the ledger lives in
    # $HIVV_DATA_DIR/hivv-evals/runs.json, which SURVIVES between test
    # processes — a leftover run from an earlier test would put a foreign
    # model at the top of the board and this suite would assert on debris.
    env = dict(os.environ)
    with tempfile.TemporaryDirectory() as td:
        env["HIVV_DATA_DIR"] = td
        proc = subprocess.run(["node", "-e", script], cwd=str(API),
                              capture_output=True, text=True, timeout=120,
                              env=env)
    assert proc.returncode == 0, "node failed:\n" + proc.stderr[-2000:]
    # A body may print several documents (one per console.log) — JSONL, so
    # a two-door test gets a list rather than a decode error.
    lines = [ln for ln in proc.stdout.splitlines() if ln.strip()]
    docs = [json.loads(ln) for ln in lines]
    return docs[0] if len(docs) == 1 else docs


class SuiteStore(unittest.TestCase):
    """The committed spec files, and their fingerprints."""

    def test_every_suite_is_listed_as_available(self):
        out = _run_node("console.log(JSON.stringify(await J('GET','/suites')));")
        names = {a["name"] for a in out["j"]["available"]}
        disk = {p.stem for p in SUITES.glob("*.json")}
        self.assertEqual(names, disk,
                         "the door must offer exactly the committed suites")

    def test_available_carries_the_fields_the_page_needs(self):
        out = _run_node("console.log(JSON.stringify(await J('GET','/suites')));")
        for a in out["j"]["available"]:
            self.assertTrue(a["name"], a)
            self.assertIsInstance(a["cases"], int)
            self.assertGreater(a["cases"], 0, a["name"])
            self.assertRegex(a["suite_hash"], "^[0-9a-f]{64}$", a["name"])
            self.assertIsInstance(a["vision"], int)

    def test_hash_matches_the_cli_exactly(self):
        """THE cross-language contract: a run reported by the CLI and one
        run from the page must carry the same suite_hash, or the ledger
        holds two specs under one name and the board can never compare
        them (eval-runs law 1)."""
        py = _load_cli()
        out = _run_node(
            "console.log(JSON.stringify((await J('GET','/suites')).j.available));")
        by_name = {a["name"]: a["suite_hash"] for a in out}
        self.assertTrue(by_name, "no suites returned")
        for f in sorted(SUITES.glob("*.json")):
            s = py._eval_load_suite(str(f))
            want = py._suite_hash(s)
            got = by_name.get(s["name"])
            self.assertEqual(got, want,
                             f"{f.name}: hub hash {got} != CLI hash {want}")

    def test_vision_cases_are_counted(self):
        out = _run_node(
            "console.log(JSON.stringify((await J('GET','/suites')).j.available));")
        vis = {a["name"]: a["vision"] for a in out}
        self.assertGreater(vis.get("image-understanding", 0), 0,
                           "the vision suite must declare its vision cases")
        self.assertEqual(vis.get("math", 0), 0,
                         "a suite with no image cases must report 0, not null")


class LiveRunDoor(unittest.TestCase):
    """POST /run — the browser's live test."""

    def test_runs_and_grades_server_side(self):
        out = _run_node(
            "console.log(JSON.stringify(await J('POST','/run',"
            "{suite:'math', model:'gemma-4', limit:4})));")
        self.assertEqual(out["s"], 200)
        j = out["j"]
        self.assertEqual(j["suite"], "math")
        self.assertRegex(j["suite_hash"], "^[0-9a-f]{64}$")
        self.assertEqual(len(j["results"]), 4)
        by_id = {r["id"]: r for r in j["results"]}
        self.assertTrue(by_id["math-multiply"]["pass"],
                        by_id["math-multiply"]["detail"])
        self.assertFalse(by_id["math-percent"]["pass"])
        self.assertEqual(j["summary"]["total"], 4)
        self.assertEqual(j["summary"]["skipped"], 0)

    def test_regex_grader_works_through_the_js_path(self):
        # limit must reach the 4th case (if-five-bees) — the regex grader
        # is the one with a pattern, so it is the one worth proving in JS
        out = _run_node(
            "console.log(JSON.stringify(await J('POST','/run',"
            "{suite:'instruction-following', limit:5})));")
        self.assertEqual(out["s"], 200)
        by_id = {r["id"]: r for r in out["j"]["results"]}
        self.assertIn("if-five-bees", by_id, sorted(by_id))
        self.assertTrue(by_id["if-five-bees"]["pass"],
                        by_id["if-five-bees"]["detail"])

    def test_vision_skipped_with_a_reason_not_failed(self):
        out = _run_node(
            "console.log(JSON.stringify(await J('POST','/run',"
            "{suite:'image-understanding', model:'gemma-4'})));")
        self.assertEqual(out["s"], 200)
        s = out["j"]["summary"]
        self.assertGreater(s["skipped"], 0, "vision cases must be skipped")
        skipped = [r for r in out["j"]["results"] if r["pass"] is None]
        self.assertTrue(skipped)
        for r in skipped:
            self.assertIn("skipped:", r["detail"])
            self.assertIn("vision", r["detail"])
        if s["total"] == 0:
            self.assertIsNone(s["pass_rate"],
                              "an all-skipped run must report null, never 0")

    def test_unknown_suite_is_400_not_500(self):
        out = _run_node(
            "console.log(JSON.stringify(await J('POST','/run',"
            "{suite:'nope'})));")
        self.assertEqual(out["s"], 400)
        self.assertIn("suite", out["j"])

    def test_hostile_suite_name_is_refused(self):
        for name in ("../../etc/passwd", "/etc/passwd", "MATH", "a b"):
            out = _run_node(
                "console.log(JSON.stringify(await J('POST','/run',"
                "{suite:" + json.dumps(name) + "})));")
            self.assertEqual(out["s"], 400, name)

    def test_limit_is_capped(self):
        """A caller cannot ask for an unbounded loop of inference calls."""
        out = _run_node(
            "console.log(JSON.stringify(await J('POST','/run',"
            "{suite:'math', limit: 9999})));")
        self.assertEqual(out["s"], 200)
        self.assertLessEqual(len(out["j"]["results"]), 40,
                             "the run cap must hold")

    def test_record_writes_to_the_ledger(self):
        out = _run_node(
            "console.log(JSON.stringify(await J('POST','/run',"
            "{suite:'math', limit:3, record:true})));"
            "console.log(JSON.stringify(await J('GET','/board')));")
        run, board = out[0], out[1]
        self.assertEqual(run["s"], 200)
        self.assertTrue(run["j"].get("recorded"),
                        str(run["j"].get("record_error")))
        self.assertGreaterEqual(len(board["j"]["groups"]), 1,
                                "a recorded run must reach the board")
        g = board["j"]["groups"][0]
        self.assertEqual(g["subject"], "unpinned",
                         "no model pinned -> the honest subject")
        self.assertIsNotNone(g["pass_rate"])


class RateLimitClasses(unittest.TestCase):
    """Reads, writes and runs have SEPARATE budgets."""

    def test_reads_do_not_spend_the_run_budget(self):
        """THE regression: GET /suites and POST /run shared one counter, so
        listing suites before running one starved the run budget."""
        out = _run_node(
            "for (let i = 0; i < 8; i++) await J('GET','/suites');"
            "const reads = (await J('GET','/suites')).s;"
            "const codes = [];"
            "for (let i = 0; i < 5; i++)"
            "  codes.push((await J('POST','/run',{suite:'math',limit:1})).s);"
            "console.log(JSON.stringify({ reads, codes }));")
        self.assertEqual(out["reads"], 200,
                         "reads must keep working after many reads")
        self.assertEqual(out["codes"], [200] * 5,
                         "8 reads must not have consumed the run budget: "
                         + str(out["codes"]))

    def test_the_sixth_run_is_limited(self):
        out = _run_node(
            "const codes = [];"
            "for (let i = 0; i < 6; i++)"
            "  codes.push((await J('POST','/run',{suite:'math',limit:1})).s);"
            "console.log(JSON.stringify(codes));")
        self.assertEqual(out[:5], [200] * 5)
        self.assertEqual(out[5], 429,
                         "the sixth run in a minute must be limited")

    def test_each_class_declares_its_own_kind(self):
        """Source law: every limiter call names its class — an unnamed one
        silently rejoins the shared bucket this test exists to prevent."""
        src = (API / "routes" / "eval-routes.js").read_text(encoding="utf-8")
        calls = re.findall(r"_limited\(_ip\(req\),\s*\w+,\s*'\w+'\)", src)
        self.assertEqual(len(calls), 5, "every call must pass a kind: " + str(calls))
        for bare in ("_limited(_ip(req), WRITE_MAX)",
                     "_limited(_ip(req), READ_MAX)",
                     "_limited(_ip(req), RUN_MAX)"):
            self.assertNotIn(bare, src, "unnamed class: " + bare)


class DoorInventory(unittest.TestCase):
    def test_the_new_doors_exist(self):
        src = (API / "routes" / "eval-routes.js").read_text(encoding="utf-8")
        for door in ("router.post('/run'", "router.post('/runs'",
                     "router.get('/runs'", "router.get('/board'",
                     "router.get('/suites'"):
            self.assertIn(door, src, "missing " + door)

    def test_server_passes_the_router(self):
        """Without the injected router the live-run door is a 503 — the
        wiring is the feature."""
        src = (API / "server.js").read_text(encoding="utf-8")
        self.assertIn(
            "EvalRoutes.inject({ pool, keyScopes: keyScopesOf, router })", src)

    def test_the_response_carries_results_never_prompts(self):
        """The hub holds the prompts; the RESPONSE returns verdicts. What
        leaves this door is pass/fail/detail — never the spec text."""
        src = (API / "routes" / "eval-routes.js").read_text(encoding="utf-8")
        door = src.split("router.post('/run'")[1]
        self.assertIn("results,", door)
        self.assertNotIn("prompt: c.prompt", door)


if __name__ == "__main__":
    unittest.main()
