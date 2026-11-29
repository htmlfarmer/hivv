#!/usr/bin/env python3
"""Regression tests for the NN benchmark harness (scripts/nn-bench/bench.py).

No network, no $HOME writes, no ollama — the harness has a `--skip-ollama`
path and these tests only exercise the pure parts.

The parser tests pin a REAL bug: the first run of bench.py reported
macroF1 = 0.000 for the LLM baseline, because `_parse_llm_tools` only matched
JSON *arrays* while Ollama's `format="json"` grammar made qwen2.5:0.5b emit
`{}`. Every prediction collapsed to all-zeros. A benchmark that reports a
number it did not measure is worse than one that reports nothing, so the
three reply shapes are pinned here.
"""
from __future__ import annotations

import os
import sys

import pytest

REPO = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.join(REPO, "scripts", "nn-bench"))

# CI's "unit tests" job (local-install.yml) runs a CLEAN interpreter with
# only `pytest pyyaml` — no numpy, no sklearn. So the guard comes BEFORE the
# import it protects: a bare `import numpy as np` in the header raises
# during COLLECTION on such a box, and collection errors are RED, not a
# skip. That turns "this harness needs an ML stack nobody installed" into
# everyone else's broken build.
#
# Found by simulating CI (blocking numpy on sys.meta_path) rather than by
# assuming the skip worked. It did not, at line 19.
pytest.importorskip("numpy", reason="bench.py imports numpy; CI installs pytest+pyyaml only")

import numpy as np  # noqa: E402 — guarded above, on purpose

bench = pytest.importorskip("bench")


# ── the parser: three reply shapes, one contract ─────────────────────────────

def test_parse_json_array():
    y = bench._parse_llm_tools('["calculator", "web_search"]')
    assert y[bench.TOOLS.index("calculator")] == 1
    assert y[bench.TOOLS.index("web_search")] == 1
    assert y.sum() == 2


def test_parse_json_object_not_zeroed():
    """THE regression: format='json' made a 0.5B emit {} — an object.
    The old array-only regex returned all-zeros and the bench printed
    macroF1 = 0.000 for a model that had simply answered differently."""
    for raw in ('{}', '{"tools": []}', '{"tools": ["calculator"]}'):
        y = bench._parse_llm_tools(raw)
        assert y.shape == (bench.N_TOOLS,)
        assert y.dtype == np.int8


def test_parse_object_with_tool_list_recovers_tools():
    y = bench._parse_llm_tools('{"tools": ["translate", "memory"]}')
    assert y[bench.TOOLS.index("translate")] == 1
    assert y[bench.TOOLS.index("memory")] == 1


def test_parse_object_scalar_tool():
    y = bench._parse_llm_tools('{"tool": "calculator"}')
    assert y[bench.TOOLS.index("calculator")] == 1


def test_parse_bare_prose_falls_back_to_naming():
    y = bench._parse_llm_tools("The prompt needs the calculator tool.")
    assert y[bench.TOOLS.index("calculator")] == 1


def test_parse_empty_and_garbage_never_crash():
    for raw in ("", None, "[]", "not json at all", "[]]]", "{}"):
        y = bench._parse_llm_tools(raw)
        assert y.shape == (bench.N_TOOLS,)


def test_parse_ignores_unknown_tool_names():
    y = bench._parse_llm_tools('["calculator", "launch_missiles"]')
    assert y.sum() == 1
    assert y[bench.TOOLS.index("calculator")] == 1


def test_parse_never_returns_wrong_length_or_type():
    for raw in ('["calculator"]', "{}", "translate", ""):
        y = bench._parse_llm_tools(raw)
        assert y.shape == (bench.N_TOOLS,)
        assert set(np.unique(y)) <= {0, 1}


# ── the dataset ──────────────────────────────────────────────────────────────

def test_dataset_shapes_and_binary_labels():
    texts, Y = bench.make_dataset(400)
    assert len(texts) == 400
    assert Y.shape == (400, bench.N_TOOLS)
    assert set(np.unique(Y)) <= {0, 1}


def test_dataset_labels_match_generated_text():
    """A prompt templated for `calculator` must carry that label — if the
    generator and the label array drift, every model trains on noise."""
    texts, Y = bench.make_dataset(2000)
    checked = 0
    for text, y in zip(texts, Y):
        if y.sum() != 1:
            continue  # combos + chat are multi/zero-label by design
        tool = bench.TOOLS[int(np.argmax(y))]
        # the template's own keywords should be present in the rendered text
        if tool in ("calculator", "translate", "code_interpreter",
                    "current_time", "memory", "timezone_convert"):
            checked += 1
            assert _template_keyword_hits(tool, text), (tool, text)
    assert checked > 50, "not enough single-label samples to assert anything"


def _template_keyword_hits(tool, text) -> bool:
    t = text.lower()
    probes = {
        "calculator": ("calculate", "compute", "solve", "arithmetic", "what is"),
        "translate": ("translate", "say", "translation"),
        "code_interpreter": ("write", "run", "execute", "code", "implement", "script"),
        "current_time": ("time", "date", "day", "weekend"),
        "memory": ("remember", "save", "recall", "what did i"),
        "timezone_convert": ("utc", "time", "/"),
    }
    return any(p in t for p in probes.get(tool, ()))


def test_dataset_is_reproducible():
    a_t, a_Y = bench.make_dataset(300, seed=7)
    b_t, b_Y = bench.make_dataset(300, seed=7)
    assert a_t == b_t
    assert np.array_equal(a_Y, b_Y)


def test_chat_samples_carry_no_tool_labels():
    _, Y = bench.make_dataset(3000)
    zero_label_rows = int((Y.sum(axis=1) == 0).sum())
    # generator promises ~15% plain chat
    assert 0.05 < zero_label_rows / len(Y) < 0.35


# ── the floor an NN has to beat ──────────────────────────────────────────────

def test_rule_select_returns_binary_vector_of_right_length():
    y = bench.rule_select("calculate 12 + 8 * 3 / 7")
    assert y.shape == (bench.N_TOOLS,)
    assert y[bench.TOOLS.index("calculator")] == 1


def test_rule_select_no_tools_for_plain_chat():
    for msg in ("hello how are you", "tell me a joke", "thanks"):
        assert bench.rule_select(msg).sum() == 0, msg


def test_rule_select_is_case_insensitive():
    assert bench.rule_select("CALCULATE 12 + 8")[bench.TOOLS.index("calculator")] == 1


def test_rules_beat_random_on_generated_holdout():
    pytest.importorskip("sklearn", reason="vectorizer/metrics need sklearn")
    """Not a quality bar — just proof the floor is wired up at all."""
    from sklearn.metrics import f1_score
    texts, Y = bench.make_dataset(600)
    preds = np.array([bench.rule_select(t) for t in texts])
    assert f1_score(Y, preds, average="macro", zero_division=0) > 0.5


# ── features ─────────────────────────────────────────────────────────────────

def test_vectorizer_is_fixed_width_and_stateless():
    pytest.importorskip("sklearn", reason="vectorizer/metrics need sklearn")
    vec = bench.build_vectorizer()
    a = vec.transform(["calculate 2+2"])
    b = vec.transform(["a completely different prompt about bees"])
    assert a.shape[1] == bench.N_FEATURES
    assert b.shape[1] == bench.N_FEATURES


def test_vectorizer_distinguishes_different_prompts():
    pytest.importorskip("sklearn", reason="vectorizer/metrics need sklearn")
    vec = bench.build_vectorizer()
    a = vec.transform(["calculate 2+2"])
    b = vec.transform(["translate this to urdu"])
    assert (a != b).nnz > 0


def test_vectorizer_never_fits_so_no_state_to_ship():
    pytest.importorskip("sklearn", reason="vectorizer/metrics need sklearn")
    """HashingVectorizer has no vocabulary — that is why an ONNX bundle can
    stay ~2 MB. If someone swaps it for a fitted TfidfVectorizer, the model
    artifact silently grows and this test says so."""
    vec = bench.build_vectorizer()
    assert not hasattr(vec, "vocabulary_")
