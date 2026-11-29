#!/usr/bin/env python3
"""Regression tests for HIVV-PULSE (scripts/pulse/pulse.py).

No database, no network, no numpy, no sklearn — pulse.py is stdlib-only at
import time, so this file runs on CI's clean interpreter.

Each block below pins a bug that was actually found while building v0, not
a bug somebody imagined:

1. RAGGED ROWS   — node one-hot was built while the node list was still
                   growing, so each home's earliest rows were shorter than
                   its later ones. sklearn cannot align that.
2. THE0.991 BUG  — the SQL is a GROUP BY hour, so an hour a home was
                   OFFLINE produced no row at all. Iterating present hours
                   made the dataset 99.1% positive, every predictor tied at
                   F1 0.982, and the question PULSE exists to answer was
                   never asked.
3. THE BROKEN FLOOR — persistence read the LAST column for "online now",
                   and once node x hour interactions were appended the last
                   column was no longer online_now. Its F1 fell 0.657 ->
                   0.306, which would have made every comparison above it
                   meaningless.
4. FEATURE/NAME DRIFT — feat_names() and the row builder must agree on
                   length, or "what it learned" reports the wrong weights.
"""
from __future__ import annotations

import math
import os
import sys

import pytest

REPO = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.join(REPO, "scripts", "pulse"))

# NOT importorskip: pulse.py is stdlib-only, so there is no optional
# dependency to defer to. importorskip would turn a SyntaxError or an
# ImportError in the module under test into a green SKIP — the exact
# failure mode tests/test_nn_bench.py had to be rescued from. Import it
# directly and let a broken module go red.
import pulse  # noqa: E402


HOUR = pulse.HOUR


# Hours are INDICES here; epochs are index * HOUR.
GAP_START, GAP_END = 31, 40      # down for these hours inclusive
LAST_HOUR = 50


def _rows_with_gap():
    """A home UP for hours 0-30, DOWN 31-40, UP 41-50 — exactly as the SQL
    returns it: rows exist only for hours with >= 1 presence event.

    Two constraints had to be satisfied simultaneously, and the fixture got
    both wrong on its first two attempts:

    * >= min_hours(24) PRESENT hours, or build_examples drops the home
      entirely and the tests fail on an empty result;
    * the gap must start AFTER the 24-hour lookback warm-up, or every gap
      hour is skipped as "not enough history" and the label distribution
      comes back 1.000 — the very degenerate distribution the test is
      supposed to detect.
    """
    out = []
    for hr in list(range(0, GAP_START)) + list(range(GAP_END + 1,
                                                      LAST_HOUR + 1)):
        out.append(("home", hr * HOUR, 60))
    return out


# ── 1. ragged rows ───────────────────────────────────────────────────────────

def test_every_row_has_the_same_width():
    rows = pulse.synthetic(rows=600, seed=3)
    X, y, meta, nidx, nodes = pulse.build_examples(rows)
    widths = {len(r) for r in X}
    assert len(widths) == 1, f"ragged rows: widths {sorted(widths)}"


def test_multiple_homes_produce_uniform_onehots():
    """The v0 bug showed up exactly here: two homes, one shared vector."""
    X, y, meta, nidx, nodes = pulse.build_examples(pulse.synthetic(800, seed=5))
    assert len(nodes) >= 2, "need both homes to test one-hot width"
    w = len(pulse.feat_names(nodes))
    assert all(len(r) == w for r in X), "one-hot width disagrees with rows"


# ── 2. offline hours must exist as negatives ────────────────────────────────

def test_offline_hours_become_examples():
    X, y, meta, nidx, nodes = pulse.build_examples(_rows_with_gap())
    offline_hours = [m[1] for m, lab in zip(meta, y) if lab == 0]
    assert offline_hours, ("no negative examples — the 0.991 bug is back: "
                           "offline hours are being skipped instead of "
                           "labelled 0")


def test_the_hour_before_a_gap_predicts_down():
    X, y, meta, nidx, nodes = pulse.build_examples(_rows_with_gap())
    labels = {(m[0], m[1]): lab for m, lab in zip(meta, y)}
    key = ("home", (GAP_START - 1) * HOUR)   # hour index -> epoch
    assert key in labels, "the boundary hour must produce an example"
    assert labels[key] == 0, "next hour is the start of a gap -> must be 0"


def test_positive_rate_is_not_degenerate():
    """0.991 positive meant the label was nearly constant."""
    X, y, meta, nidx, nodes = pulse.build_examples(_rows_with_gap())
    rate = sum(y) / len(y)
    assert 0.0 < rate < 1.0, f"degenerate label distribution: {rate:.3f}"


# ── 3. the floor indexes by name ─────────────────────────────────────────────

def test_persistence_reads_online_now_not_the_last_column():
    rows = pulse.synthetic(rows=400, seed=11)
    X, y, meta, nidx, nodes = pulse.build_examples(rows)
    idx = pulse.BASE_FEAT_NAMES.index("online_now")
    assert idx != len(X[0]) - 1, (
        "online_now is the last column — the -1 bug would be invisible")
    by_name = pulse.persistence_pred(X, y)
    naive = [int(round(r[-1])) for r in X]
    assert by_name == [int(round(r[idx])) for r in X]
    if naive != by_name:
        # the exact situation that broke the floor: last column is an
        # interaction term, so naive and correct disagree
        assert len(naive) == len(by_name)


def test_online_now_index_is_where_the_builder_puts_it():
    """feat_names and build_examples must agree on position."""
    X, y, meta, nidx, nodes = pulse.build_examples(pulse.synthetic(400, 11))
    names = pulse.feat_names(nodes)
    assert names[pulse.ONLINE_NOW_IDX] == "online_now"
    assert len(names) == len(X[0]), "name list and row length diverged"


# ── 4. feature/name agreement ────────────────────────────────────────────────

def test_feat_names_matches_row_length():
    X, y, meta, nidx, nodes = pulse.build_examples(pulse.synthetic(500, 2))
    names = pulse.feat_names(nodes)
    assert len(names) == len(X[0]), (
        f"{len(names)} names vs {len(X[0])} features — "
        '"what it learned" would print the wrong weights')


def test_node_and_interaction_features_exist():
    X, y, meta, nidx, nodes = pulse.build_examples(pulse.synthetic(500, 2))
    names = pulse.feat_names(nodes)
    for n in nodes:
        assert f"node:{n}" in names, "node one-hot missing"
        assert f"node:{n}*sin_hour" in names, "node x hour interaction missing"


# ── the generator itself ─────────────────────────────────────────────────────

def test_synthetic_has_two_opposite_rhythms():
    rows = pulse.synthetic(rows=600, seed=7)
    nodes = {r[0] for r in rows}
    assert nodes == {"alpha", "beta"}


def test_synthetic_is_reproducible():
    a = pulse.synthetic(rows=200, seed=42)
    b = pulse.synthetic(rows=200, seed=42)
    assert a == b


def test_build_examples_respects_min_history():
    X, y, meta, nidx, nodes = pulse.build_examples([("tiny", 0, 60)])
    assert X == [], "a home with one hour must not become training data"


# ── metrics: a floor must be able to fail ────────────────────────────────────

def test_score_perfect_and_terrible():
    assert pulse.score([1, 1, 0, 0], [1, 1, 0, 0])["acc"] == 1.0
    assert pulse.score([1, 1, 0, 0], [0, 0, 1, 1])["acc"] == 0.0


def test_score_all_negative_is_not_a_free_lunch():
    s = pulse.score([1, 1, 1, 0], [0, 0, 0, 0])
    assert s["f1"] == 0.0
    assert s["recall"] == 0.0


def test_auc_prefers_correct_ranking():
    y = [1, 1, 0, 0]
    assert pulse.auc(y, [0.9, 0.8, 0.2, 0.1]) == 1.0
    assert pulse.auc(y, [0.1, 0.2, 0.8, 0.9]) == 0.0


def test_auc_needs_both_classes():
    assert pulse.auc([1, 1], [0.5, 0.5]) is None


# ── features are in range ────────────────────────────────────────────────────

def test_cyclic_features_stay_bounded():
    X, y, meta, nidx, nodes = pulse.build_examples(pulse.synthetic(500, 9))
    for row in X:
        assert -1.001 <= row[0] <= 1.001 and -1.001 <= row[1] <= 1.001


def test_fractional_features_stay_in_unit_range():
    X, y, meta, nidx, nodes = pulse.build_examples(pulse.synthetic(500, 9))
    names = pulse.feat_names(nodes)
    for row in X:
        for i, name in enumerate(names):
            if name.startswith("online_frac") or name in (
                    "streak_hours", "hours_since_off", "online_now"):
                assert -0.001 <= row[i] <= 1.001, f"{name} out of range"
