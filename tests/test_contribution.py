"""HIVV AI CONTRIBUTION SCORE — honey read by KIND, not as one number.

The ask: community members recognised for Compute · Models · API access ·
Benchmarks · Research · Documentation · Improvements. honey already counted
COMPUTE (minutes, jobs, tokens) and IMPROVEMENTS (merged proposals); what it
could not do was say WHAT a bee contributed — two bees with the same total
looked identical whether one served eight models or none.

What these pin:

  * THE VOCABULARY exists and lives in ONE place (honey.js HONEY_PER).
    hivv_honey_events.kind has no CHECK on purpose — adding a kind must
    never need a migration carrying a vocabulary forward (017/031/037).
  * TWO SHAPES, kept apart. Events (benchmark, key_donated, knowledge) are
    counted when they happen. States (model_shared, tool_shared) are
    nothing happening at all — a bee continuously serves N models — so the
    sweep DIFFS the announced count against a cursor, exactly as it already
    diffs tasks_completed against seen_jobs. A restart must not re-award
    and a shrinking count must never award (it would read as punishment
    for a heartbeat that dropped a field).
  * A KIND WITH NO EVENTS IS ABSENT, never a row of zeros. Never having run
    a benchmark is not a measurement of zero benchmarks.
  * CREDIT GOES TO A VERIFIED BEE. honey is node-keyed; inventing an
    account for a browser principal would put a phantom bee on the
    leaderboard, so browser runs are recorded but earn nothing.
  * A REWARD NEVER FAILS THE ACTION THAT EARNED IT.
"""

from __future__ import annotations

import json
import pathlib
import re
import subprocess
import unittest

REPO = pathlib.Path(__file__).resolve().parents[1]
API = REPO / "api"


def _src(rel: str) -> str:
    return (REPO / rel).read_text(encoding="utf-8")


def _node(script: str):
    proc = subprocess.run(["node", "-e", script], cwd=str(API),
                          capture_output=True, text=True, timeout=60)
    assert proc.returncode == 0, f"node failed: {proc.stderr[-2000:]}"
    return json.loads(proc.stdout)


class Vocabulary(unittest.TestCase):
    """The kinds exist, in one place, with the shapes they claim."""

    def test_every_asked_kind_is_present(self):
        honey = _src("api/lib/honey.js")
        for kind in ("minute", "job", "tokens_per_honey", "proposal_merged",
                     "model_shared", "tool_shared", "benchmark",
                     "key_donated", "knowledge"):
            self.assertRegex(
                honey, rf"\b{re.escape(kind)}\s*:",
                f"HONEY_PER is missing the {kind!r} contribution kind")

    def test_the_vocabulary_lives_in_honey_only(self):
        """hivv_honey_events.kind is TEXT with no CHECK — the vocabulary must
        not be duplicated into a migration that then needs carrying forward.

        Scoped to the honey EVENTS table: 039 and 042 do carry CHECKs on
        their own kind columns (card kinds, link kinds) and those are
        correct — they are different tables with different vocabularies."""
        for mig in (REPO / "api" / "migrations").glob("*.sql"):
            sql = mig.read_text(encoding="utf-8")
            if "hivv_honey_events" not in sql:
                continue
            self.assertNotIn(
                "CHECK (kind IN", sql,
                f"{mig.name} hardcodes a honey kind vocabulary — honey.js "
                "HONEY_PER is the one source")

    def test_states_and_events_are_documented_apart(self):
        """The two shapes must be distinguished in the source: confusing
        them is how a restart ends up re-awarding a model it already paid for."""
        honey = _src("api/lib/honey.js")
        self.assertIn("EVENTS", honey)
        self.assertIn("STATES", honey)
        self.assertIn("seen_models", honey)
        self.assertIn("seen_tools", honey)


class SweepStates(unittest.TestCase):
    """The two state kinds are earned as deltas against a cursor."""

    def test_deltas_are_clamped_to_zero(self):
        """A shrinking count must award NOTHING — Math.max(0, ...) — or a
        heartbeat that drops a field would claw back earned honey."""
        honey = _src("api/lib/honey.js")
        self.assertIn("Math.max(0, modelsNow - (row.seen_models ?? 0))", honey)
        self.assertIn("Math.max(0, toolsNow - (row.seen_tools ?? 0))", honey)

    def test_awards_happen_before_the_nothing_to_say_continue(self):
        """A bee whose ONLY news this sweep is a newly shared model must
        still be credited — the awards sit above the early-exit."""
        honey = _src("api/lib/honey.js")
        award_at = honey.index("HONEY_PER.model_shared, 'model_shared'")
        # the STATEMENT, not the comment that quotes its label
        continue_at = honey.index("continue; // nothing to say")
        self.assertLess(award_at, continue_at,
                        "the model_shared award is below the early-exit and "
                        "would be skipped for an offline bee with no job or "
                        "token delta")

    def test_the_cursor_moves_with_the_award(self):
        honey = _src("api/lib/honey.js")
        self.assertIn("SET seen_models = $2, seen_tools = $3", honey)

    def test_migration_adds_both_cursors_and_the_index(self):
        sql = _src("api/migrations/051_hivv_contribution_kinds.sql")
        self.assertIn("ADD COLUMN IF NOT EXISTS seen_models", sql)
        self.assertIn("ADD COLUMN IF NOT EXISTS seen_tools", sql)
        self.assertIn("hivv_honey_events_node_kind", sql)
        self.assertIn("IF NOT EXISTS", sql)


class Breakdown(unittest.TestCase):
    """honey.breakdown — the score as a composition."""

    def test_it_is_exported(self):
        out = _node("const h=require('./lib/honey');"
                    "console.log(JSON.stringify(Object.keys(h)));")
        self.assertIn("breakdown", out)

    def test_no_database_is_reported_not_raised(self):
        out = _node(
            "const h=require('./lib/honey');"
            "h.breakdown('anything').then(r=>console.log(JSON.stringify(r)));")
        self.assertFalse(out["ok"])
        self.assertTrue(out["reason"])

    def test_the_door_exists_and_is_public(self):
        src = _src("api/routes/honey-routes.js")
        self.assertIn("router.get('/contribution/:node_id'", src)
        # public reads: no gate call on this door
        door = src[src.index("router.get('/contribution/:node_id'"):]
        door = door[:door.index("router.get(") if "router.get(" in door[10:] else len(door)]
        self.assertNotIn("policy.gate", door)

    def test_unknown_node_is_404_not_a_zero(self):
        """null means no such bee — the route answers 404, it does not
        invent a score of 0 for a node that does not exist."""
        src = _src("api/routes/honey-routes.js")
        self.assertIn("return res.status(404).json({ error: 'no stats yet for that node' })",
                      src)


class AwardSites(unittest.TestCase):
    """Each event kind is awarded where the event is observed."""

    def test_benchmark_awarded_on_record(self):
        src = _src("api/routes/eval-routes.js")
        self.assertIn("HONEY_PER.benchmark, 'benchmark'", src)
        # only a VERIFIED bee — the node pair, never the body
        self.assertIn("if (who.node_id && !req.get('x-node-secret')) who.node_id = null;",
                      src)
        # and the award is gated on the record having succeeded
        self.assertIn("if (payload.recorded && who.node_id)", src)

    def test_who_is_defined_before_it_is_used(self):
        """A stray reference inside the outer try would surface as a 500 on
        every recording run — the scope has to exist."""
        src = _src("api/routes/eval-routes.js")
        door = src[src.index("router.post('/run'"):]
        self.assertGreater(door.count("const who = {"), 0)

    def test_key_donated_awarded_only_to_a_bee(self):
        src = _src("api/server.js")
        self.assertIn("HONEY_PER.key_donated, 'key_donated'", src)
        self.assertIn("boundPrincipal.startsWith('node:')", src)

    def test_knowledge_awarded_only_to_a_bee(self):
        src = _src("api/routes/mind-routes.js")
        self.assertIn("HONEY_PER.knowledge, 'knowledge'", src)
        self.assertIn("_nodeIdOf(g.scopes)", src)

    def test_no_award_can_fail_the_action_that_earned_it(self):
        """Every site wraps the award — a honey outage must not break a
        donation, a publish or a benchmark run."""
        for rel, needle in [
            ("api/routes/eval-routes.js", "HONEY_PER.benchmark"),
            ("api/server.js", "HONEY_PER.key_donated"),
            ("api/routes/mind-routes.js", "HONEY_PER.knowledge"),
        ]:
            src = _src(rel)
            i = src.index(needle)
            window = src[max(0, i - 700):i + 300]
            self.assertIn("try", window, f"{rel}: award at {needle} is unguarded")
            self.assertIn("catch", window, f"{rel}: award at {needle} has no catch")


class KindIsNotZero(unittest.TestCase):
    """The law that makes the score honest."""

    def test_breakdown_reports_earned_and_known_kinds(self):
        """A bee that earned 3 of 9 kinds says so — the reader sees the
        absence rather than nine rows of which six are zero."""
        honey = _src("api/lib/honey.js")
        self.assertIn("earned_kinds", honey)
        self.assertIn("known_kinds", honey)

    def test_share_is_null_when_total_is_zero(self):
        honey = _src("api/lib/honey.js")
        self.assertIn("share: total > 0 ? Math.round((amount / total) * 1000) / 1000 : null",
                      honey)


class CliSurfaces(unittest.TestCase):
    """The score reaches the CLI — a contribution nobody can see is not
    recognition."""

    def test_honey_card_fetches_the_contribution_door(self):
        src = _src("public_html/hivv-cli.py")
        self.assertIn("/api/hive/contribution/", src)

    def test_the_mix_line_renders_amounts_and_shares(self):
        """The card shows WHAT the honey was made of, not only how much."""
        src = _src("public_html/hivv-cli.py")
        self.assertIn("kinds earned", src)
        # a share renders as a percentage, an absent one as an em dash
        self.assertIn("kinds:", src.replace("mix:\033[0m     ", "kinds:"))

    def test_a_missing_breakdown_never_breaks_the_card(self):
        """The bee card must still print when the door 404s, 503s or the hub
        is mid-restart — a cosmetic addition must not take the card down."""
        src = _src("public_html/hivv-cli.py")
        i = src.index("THE CONTRIBUTION SCORE, on the card")
        # wide enough to reach the handler that guards the whole block
        window = src[i:i + 1600]
        self.assertIn("except Exception", window)
        self.assertIn('mix_line = ""', window)


if __name__ == "__main__":
    unittest.main()
