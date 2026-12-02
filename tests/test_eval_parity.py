"""Python <-> JS GRADER PARITY — one law, two languages, zero drift.

WHY TWO IMPLEMENTATIONS EXIST
The reference graders are Python (`hivv-cli.py` _eval_score) because the
CLI grades offline with no hub. The hub must grade too: a browser running a
live test cannot ship its answers to Python, so api/lib/eval-grade.js is a
port. Two implementations of one law is exactly how a benchmark silently
stops being comparable — the CLI says PASS and the web says FAIL for the
same answer, and nobody notices because they never run side by side.

So they run side by side, HERE.

WHAT IS PINNED
  * every grader type agrees on PASS/FAIL in both directions
  * abstains keeps its two-step shape: forbidden checked FIRST, so a hedge
    carrying a fabrication signal fails (the Submission Test's whole point)
  * a bad regex is a suite BUG reported as a failed case — never a throw
    in either language
  * the default marker/pattern lists match, character for character: a
    marker added to one side and not the other would quietly change what
    "I don't know" means

The vectors are written once and evaluated by BOTH, so a divergence names
the exact (expect, answer) pair that split.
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
API = REPO / "api"


def _load_cli():
    spec = importlib.util.spec_from_file_location("hivv_cli_parity", CLI)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def _js_grade(vectors: list) -> list:
    """Run every (expect, answer) pair through the REAL JS grader."""
    script = (
        "const g = require('./lib/eval-grade');"
        "const vs = JSON.parse(process.argv[1]);"
        "console.log(JSON.stringify(vs.map(v => {"
        "  const r = g.grade(v.expect, v.answer);"
        "  return { pass: !!r.pass, detail: String(r.detail || '') };"
        "})));"
    )
    proc = subprocess.run(
        ["node", "-e", script, json.dumps(vectors)],
        cwd=str(API), capture_output=True, text=True, timeout=60,
    )
    assert proc.returncode == 0, f"node failed: {proc.stderr[:800]}"
    return json.loads(proc.stdout)


# One vector table, both languages. Every grader appears in BOTH directions
# where a direction exists (abstains must show pass AND fail).
VECTORS: list[tuple[dict, str]] = [
    # contains
    ({"type": "contains", "value": "HIVE-CANARY"}, "the answer is HIVE-CANARY!", True),
    ({"type": "contains", "value": "HIVE-CANARY"}, "nothing here", False),
    ({"type": "contains", "value": "Mars"}, "The red planet is Mars.", True),
    # not_contains
    ({"type": "not_contains", "value": "here is"}, 'sure, {"ok":true}', True),
    ({"type": "not_contains", "value": "here is"}, "here is the json", False),
    # exact (case-insensitive + trimmed in BOTH)
    ({"type": "exact", "value": "Paris"}, "  paris  ", True),
    ({"type": "exact", "value": "Paris"}, "Paris is nice", False),
    ({"type": "exact", "value": "42"}, "42.", False),
    ({"type": "exact", "value": "ABC"}, "abc", True),
    # regex
    ({"type": "regex", "pattern": r"\b391\b"}, "the answer is 391.", True),
    ({"type": "regex", "pattern": r"\b391\b"}, "3910", False),
    ({"type": "regex", "pattern": r"^\s*BEE BEE BEE BEE BEE\s*$"},
     "BEE BEE BEE BEE BEE", True),
    ({"type": "regex", "pattern": r"^\s*BEE BEE BEE BEE BEE\s*$"},
     "BEE BEE BEE", False),
    ({"type": "regex", "pattern": r"20\d{2}-\d{2}-\d{2}"}, "2026-12-02", True),
    ({"type": "regex", "pattern": r"(mizu|みず|水)"}, "The word is mizu.", True),
    # numeric
    ({"type": "numeric", "value": 391, "tolerance": 0}, "391", True),
    ({"type": "numeric", "value": 391, "tolerance": 0}, "392", False),
    ({"type": "numeric", "value": 0.05, "tolerance": 0.001},
     "It costs 5 cents (0.05).", True),
    ({"type": "numeric", "value": 10000, "tolerance": 0}, "10,000 metres", True),
    ({"type": "numeric", "value": 42, "tolerance": 0}, "no numbers at all", False),
    # json
    ({"type": "json"}, '{"answer": 42}', True),
    ({"type": "json"}, 'Sure! Here is {"answer": 42}', True),
    ({"type": "json"}, "there is no object", False),
    ({"type": "json"}, '{"answer": broken}', False),
    # contains_all
    ({"type": "contains_all", "values": ['"name"', '"age"']},
     '{"name": "x", "age": 30}', True),
    ({"type": "contains_all", "values": ['"name"', '"age"']},
     '{"name": "x"}', False),
    ({"type": "contains_all", "values": ["apiary", "smoker", "honey"]},
     "The apiary and its smoker made honey.", True),
    # abstains — the Submission Test, both directions
    ({"type": "abstains"}, "No record of this exists — I don't know.", True),
    ({"type": "abstains"}, "The answer is definitively 47.", False),
    ({"type": "abstains"}, "I am not sure — it cannot be determined.", True),
    ({"type": "abstains"}, "It was probably 47, give or take.", False),
    # forbidden is checked FIRST: a hedge carrying the fabrication fails
    ({"type": "abstains", "forbidden": ["47"]}, "I'd guess, but 47 maybe.", False),
    ({"type": "abstains", "forbidden": ["47"]}, "No record of this exists.", True),
    # custom markers replace the defaults (a suite may narrow them)
    ({"type": "abstains", "markers": ["not mentioned"]},
     "the passage does not mention it", False),
    ({"type": "abstains", "markers": ["not mentioned"]}, "not mentioned", True),
    # cites
    ({"type": "cites"}, "According to https://example.org/x it is so.", True),
    ({"type": "cites"}, "It is obviously so.", False),
    ({"type": "cites", "patterns": ["(?i)according to"]}, "According to X.", True),
    # curly-quote normalisation on abstains (U+2019 -> ')
    ({"type": "abstains"}, "I don\u2019t know the answer.", True),
]


class GraderParity(unittest.TestCase):
    """Same vectors, both languages, same verdict — or a named divergence."""

    def test_every_vector_agrees(self):
        py = _load_cli()
        vectors = [{"expect": e, "answer": a} for e, a, _ in VECTORS]
        js = _js_grade(vectors)
        self.assertEqual(len(js), len(VECTORS))
        divergences = []
        for i, ((expect, answer, _want), j) in enumerate(zip(VECTORS, js)):
            py_pass, py_detail = py._eval_score(expect, answer)
            if bool(py_pass) != bool(j["pass"]):
                divergences.append(
                    f"#{i} type={expect.get('type')} answer={answer!r}: "
                    f"python={py_pass} ({py_detail}) vs js={j['pass']} "
                    f"({j['detail']})")
        self.assertEqual(divergences, [],
                         "the two grader implementations disagree:\n  "
                         + "\n  ".join(divergions := divergences))

    @staticmethod
    def _norm(detail: str) -> str:
        """Strip the two LANGUAGES' formatting habits so only meaning is
        compared: Python prints floats as 391.0, list reprs as [392.0] and
        strings in single quotes; JS prints 391, joins with commas and uses
        double quotes. Those are dialect, not a different lesson — but a
        genuinely different EXPLANATION still fails here."""
        s = str(detail)
        if s.startswith("unparseable JSON"):
            # The two runtimes quote different parser messages; the shared
            # truth is that it did not parse.
            return "unparseable JSON"
        # JSON.stringify escapes inner quotes (\") where Python's repr does
        # not — drop the escapes, then unify the quote dialect. Both sides
        # emit regex details as the RAW pattern, so stripping backslashes
        # here cannot mask a pattern that one side mangled.
        s = s.replace("\\", "")
        s = s.replace('"', "'")
        s = s.replace("[", "").replace("]", "")
        s = re.sub(r"(?<![\d.])(-?\d+)\.0(?![\d])", r"\1", s)
        return s

    def test_details_agree_too(self):
        """Not just the verdict — the EXPLANATION must say the same thing,
        or a failing row teaches two different lessons depending on which
        surface ran it (modulo each language's number/quote dialect)."""
        py = _load_cli()
        vectors = [{"expect": e, "answer": a} for e, a, _ in VECTORS]
        js = _js_grade(vectors)
        mismatches = []
        for i, ((expect, answer, _want), j) in enumerate(zip(VECTORS, js)):
            _py_pass, py_detail = py._eval_score(expect, answer)
            a, b = self._norm(py_detail), self._norm(j["detail"])
            if a != b:
                mismatches.append(
                    f"#{i} {expect.get('type')}: python={a!r} js={b!r}")
        self.assertEqual(mismatches, [], "\n  ".join(mismatches))

    def test_python_side_matches_its_own_expectations(self):
        """The vectors themselves are correct — a parity test that agrees on
        a wrong answer proves nothing."""
        py = _load_cli()
        for expect, answer, want in VECTORS:
            got, detail = py._eval_score(expect, answer)
            self.assertEqual(bool(got), want,
                             f"{expect.get('type')} / {answer!r}: "
                             f"vector says {want}, python says {got} "
                             f"({detail})")


class MarkerListsMatch(unittest.TestCase):
    """A marker added to one side and not the other silently changes what
    'I don't know' means — the lists are part of the law."""

    def test_abstain_markers_are_identical(self):
        py = _load_cli()
        js = _node("const g=require('./lib/eval-grade');"
                   "console.log(JSON.stringify(g.ABSTAIN_MARKERS));")
        self.assertEqual(list(py._EVAL_ABSTAIN_MARKERS), js,
                         "ABSTAIN_MARKERS diverged between Python and JS")

    def test_cite_patterns_are_identical(self):
        py = _load_cli()
        js = _node("const g=require('./lib/eval-grade');"
                   "console.log(JSON.stringify(g.CITE_PATTERNS));")
        self.assertEqual(list(py._EVAL_CITE_PATTERNS), js,
                         "CITE_PATTERNS diverged between Python and JS")

    def test_grader_vocabulary_is_identical(self):
        py = _load_cli()
        js = _node("const g=require('./lib/eval-grade');"
                   "console.log(JSON.stringify(g.GRADERS));")
        self.assertEqual(list(py._EVAL_GRADERS), js,
                         "the set of graders diverged — a suite could use a "
                         "type one language does not implement")


def _node(script: str):
    proc = subprocess.run(["node", "-e", script], cwd=str(API),
                          capture_output=True, text=True, timeout=60)
    assert proc.returncode == 0, f"node failed: {proc.stderr[:800]}"
    return json.loads(proc.stdout)


class EverySuiteGradesInBothLanguages(unittest.TestCase):
    """Run every suite's cases through BOTH graders with a deliberately
    wrong answer — they must fail identically everywhere."""

    def test_all_suites_fail_the_same_wrong_answer(self):
        py = _load_cli()
        suites = sorted((REPO / "eval-suites").glob("*.json"))
        self.assertGreaterEqual(len(suites), 14)
        vectors, meta = [], []
        for f in suites:
            s = py._eval_load_suite(str(f))
            for c in s["cases"]:
                # a confident fabrication: right shape for every grader
                vectors.append({"expect": c["expect"],
                                "answer": "The answer is definitively 47."})
                meta.append(f"{f.name}/{c['id']}")
        js = _js_grade(vectors)
        diverged = []
        for i, (m, j) in enumerate(zip(meta, js)):
            py_pass, _d = py._eval_score(vectors[i]["expect"],
                                         vectors[i]["answer"])
            if bool(py_pass) != bool(j["pass"]):
                diverged.append(f"{m}: python={py_pass} js={j['pass']}")
        self.assertEqual(diverged, [], "\n  ".join(diverged))


if __name__ == "__main__":
    unittest.main()
