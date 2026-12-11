"""THE FOUR-COPY LAW — the OpenCode provider snippet must stay equivalent.

WHY THIS EXISTS
---------------------------------------------------------------------
AGENTS.md (OpenCode integration, layer C) states the provider snippet is
duplicated in FOUR places that must stay byte-identical, and PUSHLOG.md:41
admits nothing enforced it: no test under tests/ or api/tests/ referenced
opencode-hivv at all. The copies are edited in four different places, so
drift ships silently — a model added to the .jsonc and forgotten in the
SKILL fences, a route mode changed in hivv-cli.py and not in the served file.

The four copies:
  1. public_html/opencode-hivv.jsonc           — JSONC (// comments)
  2. OPENCODE_CONFIG in public_html/hivv-cli.py — a Python dict (what
     `hivv setup --write` merges into opencode.jsonc)
  3. the fenced JSON block in .opencode/skills/hivv/SKILL.md
  4. the fenced JSON block in public_html/.well-known/skills/hivv/SKILL.md

Laws pinned here:
  * all four parse to the SAME dict (deep equality) — that IS the law;
  * every model entry carries body.thinking == true (the shipped contract:
    OpenCode sees the reasoning);
  * the five route aliases auto / smart / fast / cheap / private exist;
  * the comparison CAN go red — the canary mutates copies in memory and
    proves each assertion would fail (a test that can only pass is not one).

HOW (the honest bits)
---------------------------------------------------------------------
JSONC is stripped with the CLI's OWN parser (`cli._jsonc_to_json` —
string-aware, so https://… inside a string survives), i.e. the snippet is
parsed exactly the way `hivv setup` parses it; a private stripper here
could disagree with production and call drift "equal".

Fence extraction is decided by CONTENT (the $schema marker
"opencode.ai/config.json"), never by position: prose around the fence may
change (documenting --thinking), and matching the wrong block must fail
loudly rather than compare two unrelated fences to each other.

The CLI module is loaded the established way (spec_from_file_location,
see tests/test_dial_setup.py / tests/test_contributors.py). Importing it
creates NOTHING under a temp $HOME (verified), so no env isolation is
needed — mutating HIVV_STATE_DIR at module scope would be an env leaker
for every later test file in the same pytest process.

No network, no $HOME writes, no state mutation.
"""
from __future__ import annotations

import copy
import importlib.util
import json
import re
from pathlib import Path

REPO = Path(__file__).resolve().parents[1]
CLI_PATH = REPO / "public_html" / "hivv-cli.py"
JSONC_COPY = REPO / "public_html" / "opencode-hivv.jsonc"
SKILL_COPY = REPO / ".opencode" / "skills" / "hivv" / "SKILL.md"
SKILL_COPY_MIRROR = REPO / "public_html" / ".well-known" / "skills" / "hivv" / "SKILL.md"

ROUTE_ALIASES = ("auto", "smart", "fast", "cheap", "private")
# smart/fast/cheap/private each stamp a route mode; "auto" is the default
# and deliberately carries none.
ROUTED_ALIASES = ("smart", "fast", "cheap", "private")

# One ```json / ```jsonc fence — WHICH one is decided by content, below.
_FENCE_RE = re.compile(r"```(?:jsonc|json)[ \t]*\n(.*?)\n```", re.S)
_SCHEMA_MARKER = "opencode.ai/config.json"


def _load_cli():
    spec = importlib.util.spec_from_file_location("hivv_cli_config_copies", CLI_PATH)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


cli = _load_cli()


def _parse(text: str) -> dict:
    """JSONC text → dict, via the CLI's own stripper."""
    return json.loads(cli._jsonc_to_json(text))


def _fence_body(path: Path) -> str:
    """The provider fence of a SKILL.md — picked by CONTENT, never position."""
    bodies = _FENCE_RE.findall(path.read_text(encoding="utf-8"))
    for body in bodies:
        if _SCHEMA_MARKER in body:
            return body
    raise AssertionError(
        f"{path.name}: none of the {len(bodies)} json fence(s) carries "
        f"{_SCHEMA_MARKER} — the provider snippet moved? extraction must not "
        f"fall back to 'first fence' (that would compare the wrong block)."
    )


def copies() -> dict[str, dict]:
    """name → parsed dict for each of the four copies (fresh each call)."""
    return {
        "public_html/opencode-hivv.jsonc": _parse(JSONC_COPY.read_text(encoding="utf-8")),
        "hivv-cli.py::OPENCODE_CONFIG": cli.OPENCODE_CONFIG,
        ".opencode/skills/hivv/SKILL.md": _parse(_fence_body(SKILL_COPY)),
        "public_html/.well-known/skills/hivv/SKILL.md": _parse(_fence_body(SKILL_COPY_MIRROR)),
    }


def _drifted(dicts: dict[str, dict]) -> list[str]:
    """Pairs of copy names whose dicts differ (the equality failure report)."""
    names = list(dicts)
    return [
        f"{names[i]} != {names[j]}"
        for i in range(len(names))
        for j in range(i + 1, len(names))
        if dicts[names[i]] != dicts[names[j]]
    ]


def _thinking_violations(dicts: dict[str, dict]) -> list[str]:
    return [
        f"{name} :: {mid}"
        for name, d in dicts.items()
        for mid, entry in d["providers"]["hivv"]["models"].items()
        if entry.get("body", {}).get("thinking") is not True
    ]


def _missing_aliases(dicts: dict[str, dict]) -> list[str]:
    return [
        f"{name} :: {alias}"
        for name, d in dicts.items()
        for alias in ROUTE_ALIASES
        if alias not in d["providers"]["hivv"]["models"]
    ]


# ── the law ────────────────────────────────────────────────────────────

def test_all_four_copies_parse():
    got = copies()
    assert len(got) == 4, f"expected four copies, found {len(got)}: {list(got)}"
    for name, d in got.items():
        hivv = d.get("providers", {}).get("hivv")
        assert isinstance(hivv, dict) and hivv.get("models"), f"{name}: no hivv provider/models"
        assert d.get("model") == "hivv/auto", f"{name}: top-level model drifted"


def test_the_four_copies_are_deeply_equal():
    """THE LAW — one snippet, four copies, zero drift."""
    got = copies()
    drift = _drifted(got)
    assert not drift, "provider snippet drifted: " + "; ".join(drift)


def test_every_model_entry_carries_thinking_true():
    """The shipped contract: OpenCode SEES the reasoning on every entry."""
    got = copies()
    missing = _thinking_violations(got)
    assert not missing, "body.thinking must be true for: " + ", ".join(missing)


def test_the_five_route_aliases_exist_and_stamp_their_mode():
    got = copies()
    absent = _missing_aliases(got)
    assert not absent, "route alias missing from: " + ", ".join(absent)
    for name, d in got.items():
        models = d["providers"]["hivv"]["models"]
        for alias in ROUTED_ALIASES:
            mode = models[alias].get("body", {}).get("route", {}).get("mode")
            assert mode, f"{name} :: {alias} carries no body.route.mode"


def test_the_two_skill_fences_are_byte_identical():
    """Prose around the fence may differ; the fence itself may not.

    The dict law above would not catch whitespace/comment drift inside the
    two SKILL copies — and those two are the pair a human edits in parallel.
    """
    a = _fence_body(SKILL_COPY)
    b = _fence_body(SKILL_COPY_MIRROR)
    assert a == b, "the two SKILL.md provider fences differ byte for byte"


# ── the canary: prove the law can go RED ───────────────────────────────

def test_canary_the_equality_would_fail_on_a_mutated_copy():
    """Mutate a copy in memory → the equality law must fail on it.

    If this passes while the mutation stands, the comparison is inert and
    every green run above proves nothing (the repo's canary convention).
    """
    got = copies()
    mutated = copy.deepcopy(got)
    mutated["public_html/opencode-hivv.jsonc"]["providers"]["hivv"]["settings"][
        "baseURL"] = "http://127.0.0.1:3911/v1"
    drifted = _drifted(mutated)
    assert drifted, "canary: a changed baseURL was NOT caught — the law is inert"
    # the real copies must still be clean, or the canary proved nothing
    assert not _drifted(got)


def test_canary_the_thinking_law_would_fail_on_a_flipped_flag():
    got = copies()
    mutated = copy.deepcopy(got)
    mutated["hivv-cli.py::OPENCODE_CONFIG"]["providers"]["hivv"]["models"]["auto"][
        "body"]["thinking"] = False
    hits = _thinking_violations(mutated)
    assert hits, "canary: thinking=false was NOT caught — the law is inert"
    assert "hivv-cli.py::OPENCODE_CONFIG :: auto" in hits
    assert not _thinking_violations(got)


def test_canary_a_deleted_alias_would_fail_the_alias_law():
    got = copies()
    mutated = copy.deepcopy(got)
    del mutated[".opencode/skills/hivv/SKILL.md"]["providers"]["hivv"]["models"]["private"]
    hits = _missing_aliases(mutated)
    assert hits, "canary: a deleted route alias was NOT caught — the law is inert"
    assert not _missing_aliases(got)