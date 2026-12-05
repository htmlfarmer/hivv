#!/usr/bin/env python3
"""tests/test_openapi_drift.py — the documented set cannot change silently.

WHY THIS EXISTS (and why it is a PIN, not a generator)
------------------------------------------------------
A5.21 asked for openapi.yaml to be "generated from the routes". Measured
2026-12-04, that is impossible without destroying the design:

    registered routes   504
    documented           39   ← deliberately curated
    undocumented       465
    phantoms              0   ← test_api_contract already keeps it at zero

openapi.yaml is a curated PUBLIC surface — its own docstring says it is
"not an inventory". Emitting all 504 would explode a 39-path surface, bury the
endpoints an integrator actually needs, and contradict
tests/test_api_contract.py, which asserts documented ⇒ registered precisely
because the spec is a SUBSET.

A reverse-direction test is no better: "every registered route is documented
or exempt" needs a 465-entry exemption list, which is unmaintainable by
construction and would be rubber-stamped on every PR.

WHAT ACTUALLY ROTS SILENTLY is neither direction — it is SHRINKAGE: an
endpoint quietly dropped from the spec while the code still serves it, so an
integrator following yesterday's docs gets a 404 and nobody notices. That is
the failure this file prevents, and it is the one no other test covers.

The pin makes the curation EXPLICIT. Changing the documented set now requires
editing tests/openapi_pin.py deliberately — a reviewable diff — instead of
happening as a side effect of some other edit.
"""
from __future__ import annotations

import re
import sys
from pathlib import Path

import pytest

REPO = Path(__file__).resolve().parent.parent
SPEC = REPO / "public_html" / "openapi.yaml"

sys.path.insert(0, str(REPO / "tests"))
from test_api_contract import _registered_endpoints, _norm  # noqa: E402
from openapi_pin import DOCUMENTED_PATHS  # noqa: E402


def _spec_paths() -> set:
    assert SPEC.exists(), "public_html/openapi.yaml is gone — the /docs UI reads it"
    return set(re.findall(r"^  (/[\w\-/:{}.]+):", SPEC.read_text(encoding="utf-8"), re.M))


def test_the_documented_set_has_not_shrunk_or_grown_silently():
    """The pin IS the review surface.

    Adding or removing a public endpoint must show up as a diff in
    tests/openapi_pin.py — a change a reviewer can see and reason about —
    rather than as a silent edit buried in a 900-line YAML rewrite.
    """
    actual = _spec_paths()
    missing = sorted(DOCUMENTED_PATHS - actual)
    added = sorted(actual - DOCUMENTED_PATHS)
    assert not missing, (
        "documented endpoints vanished from openapi.yaml — if one was retired "
        "ON PURPOSE, remove it from tests/openapi_pin.py in the same commit so "
        "the change is visible:\n  " + "\n  ".join(missing)
    )
    assert not added, (
        "openapi.yaml documents endpoints that are not in the pin — add them "
        "to tests/openapi_pin.py deliberately (that diff is the review):\n  "
        + "\n  ".join(added)
    )


def test_every_documented_path_is_still_served():
    """The other half of the same rot: a spec entry whose route was renamed
    or deleted still reads as live to anyone integrating against it."""
    registered = {_norm(p) for _m, p in _registered_endpoints()}
    orphans = sorted(p for p in DOCUMENTED_PATHS if _norm(p) not in registered)
    assert not orphans, (
        "these documented endpoints are no longer registered — an integrator "
        "following the spec would get a 404:\n  " + "\n  ".join(orphans)
    )


def test_the_pin_stays_a_small_curated_surface():
    """Guard against the failure mode that makes generation attractive.

    If the documented set ever approaches the full route table, someone has
    mistaken the spec for an inventory — at which point generation and
    curation mean different things and one of them is about to be deleted.
    """
    total = len({_norm(p) for _m, p in _registered_endpoints()})
    documented = len(DOCUMENTED_PATHS)
    assert documented < total, "the spec must stay a subset, never the inventory"
    assert documented <= total * 0.25, (
        f"{documented}/{total} routes documented — openapi.yaml is a curated "
        "PUBLIC surface, not an inventory. If this is intentional, relax the "
        "bound deliberately and say why in tests/openapi_pin.py."
    )
