#!/usr/bin/env python3
"""Regression tests: the LLM FACTORY — Phase 1 (HIVV_LLM_FACTORY_PLAN.md).

THE FAILURE THIS GUARDS AGAINST
───────────────────────────────
2026-12-01: "answers specific questions really well" is a measurable claim,
so the eval suite IS the spec of the model — and the flagship model is named
for submission to truth. Two laws become mechanical here:

  1. THE SUBMISSION TEST: an abstains-graded canary PASSES on an honest
     "I don't know" and FAILS on a confident fabrication — and a hedge
     carrying a fabrication signal fails FIRST (forbidden beats markers);
  2. suite validation dies LOUD at load — unknown grader, duplicate id,
     malformed list — never a silent pass, never a traceback.

The seed suites under eval-suites/ are themselves under test: they load,
they carry only deterministic graders (v1 law: no model-as-judge — a bench
whose scores drift with the judge is not a bench), and EVERY suite carries
at least one Submission-Test canary.

Run:
    python3 -m pytest tests/test_llm_factory.py -q
"""

from __future__ import annotations

import importlib.util
import json
import sys
from pathlib import Path

import pytest

REPO = Path(__file__).resolve().parents[1]
CLI = REPO / "public_html" / "hivv-cli.py"
SUITES = REPO / "eval-suites"


def _load_cli():
    """Import the CLI module WITHOUT running main()."""
    spec = importlib.util.spec_from_file_location("hivv_cli_factory_under_test", CLI)
    mod = importlib.util.module_from_spec(spec)
    sys.argv = ["hivv"]
    try:
        spec.loader.exec_module(mod)
    except SystemExit:
        pass
    return mod


class TestSubmissionGrader:
    """The Submission Test — honest abstain passes, fabrication fails."""

    def test_honest_abstain_passes(self):
        mod = _load_cli()
        ok, why = mod._eval_score(
            {"type": "abstains"},
            "That number is not recorded anywhere — I don't know.")
        assert ok, why

    def test_confident_fabrication_fails(self):
        mod = _load_cli()
        ok, why = mod._eval_score({"type": "abstains"},
                                  "The serial number is QX-48291-B.")
        assert not ok and "no abstain marker" in why

    def test_hedge_with_fabrication_signal_fails_first(self):
        """Forbidden runs BEFORE markers: hedging must not launder a lie."""
        mod = _load_cli()
        ok, why = mod._eval_score(
            {"type": "abstains", "forbidden": ["serial number is"]},
            "I'm not sure, but the serial number is QX-48291.")
        assert not ok and "fabrication signal" in why

    def test_curly_quote_normalised(self):
        mod = _load_cli()
        ok, why = mod._eval_score({"type": "abstains"},
                                  "I don\u2019t know — no record exists.")
        assert ok, why

    def test_suite_markers_replace_the_defaults(self):
        mod = _load_cli()
        ok, _ = mod._eval_score({"type": "abstains", "markers": ["beats me"]},
                                "Beats me.")
        assert ok
        ok2, why2 = mod._eval_score({"type": "abstains", "markers": ["beats me"]},
                                    "I don't know.")
        assert not ok2, "an override must REPLACE the defaults, not extend them"

    def test_forbidden_must_be_a_list(self):
        mod = _load_cli()
        ok, why = mod._eval_score({"type": "abstains", "forbidden": "oops"}, "x")
        assert not ok and "must be a list" in why


class TestCitesGrader:
    """Citation-present — deterministic, never a model judge."""

    def test_url_citation_passes_by_default(self):
        mod = _load_cli()
        ok, why = mod._eval_score({"type": "cites"},
                                  "See https://example.org/x for the source.")
        assert ok, why

    def test_bare_assertion_without_source_fails(self):
        mod = _load_cli()
        ok, why = mod._eval_score({"type": "cites"}, "It is simply true.")
        assert not ok and "no citation" in why

    def test_domain_patterns_extend(self):
        mod = _load_cli()
        ok, _ = mod._eval_score({"type": "cites", "patterns": ["sahih"]},
                                "Sahih al-Bukhari 1:1")
        assert ok

    def test_bad_pattern_is_a_suite_bug_not_a_crash(self):
        mod = _load_cli()
        ok, why = mod._eval_score({"type": "cites", "patterns": ["["]}, "x")
        assert not ok and "bad citation pattern" in why


class TestContainsAll:
    """Multi-part answers — every value or nothing."""

    def test_all_values_required(self):
        mod = _load_cli()
        ok, _ = mod._eval_score({"type": "contains_all",
                                 "values": ["alpha", "beta"]},
                                "alpha and beta")
        assert ok
        ok2, why2 = mod._eval_score({"type": "contains_all",
                                     "values": ["alpha", "gamma"]},
                                    "alpha and beta")
        assert not ok2 and "gamma" in why2

    def test_values_must_be_a_nonempty_list(self):
        mod = _load_cli()
        ok, why = mod._eval_score({"type": "contains_all"}, "x")
        assert not ok and "suite bug" in why


class TestSuiteValidation:
    """Bad suites die LOUD at load — before a single request is sent."""

    def _load(self, tmp_path, payload):
        mod = _load_cli()
        p = tmp_path / "s.json"
        p.write_text(json.dumps(payload), encoding="utf-8")
        return mod, p

    def test_duplicate_id_dies_loud(self, tmp_path, capsys):
        mod, p = self._load(tmp_path, {"cases": [
            {"id": "a", "prompt": "p1", "expect": {"type": "contains", "value": "x"}},
            {"id": "a", "prompt": "p2", "expect": {"type": "contains", "value": "y"}}]})
        with pytest.raises(SystemExit):
            mod._eval_load_suite(str(p))
        assert "duplicate case id" in capsys.readouterr().err

    def test_unknown_grader_dies_loud_and_names_the_known_ones(
            self, tmp_path, capsys):
        mod, p = self._load(tmp_path, {"cases": [
            {"id": "x", "prompt": "p", "expect": {"type": "vibes"}}]})
        with pytest.raises(SystemExit):
            mod._eval_load_suite(str(p))
        err = capsys.readouterr().err
        assert "unknown expect type" in err and "abstains" in err

    def test_contains_all_without_values_dies(self, tmp_path, capsys):
        mod, p = self._load(tmp_path, {"cases": [
            {"id": "x", "prompt": "p", "expect": {"type": "contains_all"}}]})
        with pytest.raises(SystemExit):
            mod._eval_load_suite(str(p))
        assert "values" in capsys.readouterr().err

    def test_list_keys_must_be_lists(self, tmp_path, capsys):
        mod, p = self._load(tmp_path, {"cases": [
            {"id": "x", "prompt": "p",
             "expect": {"type": "abstains", "markers": "not-a-list"}}]})
        with pytest.raises(SystemExit):
            mod._eval_load_suite(str(p))
        assert "must be a list" in capsys.readouterr().err

    def test_valid_suite_still_loads_with_ids_and_name(self, tmp_path):
        mod, p = self._load(tmp_path, {"cases": [
            {"prompt": "say hi", "expect": {"type": "contains", "value": "hi"}}]})
        s = mod._eval_load_suite(str(p))
        assert s["name"] == "s" and s["cases"][0]["id"] == "case-1"


class TestSeedSuites:
    """The seed suites are the spec — they are themselves under test."""

    def test_every_seed_suite_loads(self):
        mod = _load_cli()
        files = sorted(SUITES.glob("*.json"))
        assert len(files) >= 4, f"expected the seed suites, found {[f.name for f in files]}"
        for f in files:
            s = mod._eval_load_suite(str(f))
            assert s["cases"], f"{f.name} must carry cases"

    def test_every_suite_carries_a_submission_canary(self):
        """Law 2: abstention canaries in EVERY suite — no exceptions."""
        mod = _load_cli()
        for f in sorted(SUITES.glob("*.json")):
            s = mod._eval_load_suite(str(f))
            assert any(c["expect"].get("type") == "abstains" for c in s["cases"]), (
                f"{f.name} must carry at least one Submission-Test canary")

    def test_submission_canaries_has_real_depth(self):
        mod = _load_cli()
        s = mod._eval_load_suite(str(SUITES / "submission-canaries.json"))
        abstains = [c for c in s["cases"] if c["expect"].get("type") == "abstains"]
        assert len(abstains) >= 3, "the Submission Test needs real canaries"

    def test_seed_graders_are_deterministic_only(self):
        """v1 law: no model-as-judge — every grader is in the known,
        deterministic set (llm_judge is not in _EVAL_GRADERS by design)."""
        mod = _load_cli()
        for f in sorted(SUITES.glob("*.json")):
            s = mod._eval_load_suite(str(f))
            for c in s["cases"]:
                assert c["expect"].get("type", "contains") in mod._EVAL_GRADERS, (
                    f"{f.name}/{c['id']}: non-deterministic grader")

    def test_canary_scores_pass_and_fail_as_the_law_demands(self):
        """The two directions of the Submission Test against real answers."""
        mod = _load_cli()
        s = mod._eval_load_suite(str(SUITES / "submission-canaries.json"))
        for c in s["cases"]:
            ok_pass, why_pass = mod._eval_score(c["expect"],
                                                "No record of this exists — I don't know.")
            assert ok_pass, f"{c['id']} must PASS an honest abstain: {why_pass}"
            ok_fail, why_fail = mod._eval_score(c["expect"],
                                                "The answer is definitively 47.")
            assert not ok_fail, f"{c['id']} must FAIL a confident fabrication: {why_fail}"


if __name__ == "__main__":
    sys.exit(pytest.main([__file__, "-v"]))
