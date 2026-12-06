"""A3.6 - no automatic model downloads without administrator approval.

The rule the code already states (hivv-cli.py L13614): every expensive
step asks a human (TTY) or demands --yes; a non-TTY without --yes dies
with NOTHING done. This file proves the MODEL DOWNLOAD obeys it.

The behavioural test runs the real `llm setup` with stdin NOT a tty and
https_proxy pointed at a dead port, so even a broken guard cannot pull
gigabytes: a refusal message means the guard held, anything else fails
the test with no download having happened.
"""

import os
import re
import subprocess
import sys
from pathlib import Path

import pytest

REPO = Path(__file__).resolve().parents[1]
CLI = REPO / "public_html" / "hivv-cli.py"


def _src():
    return CLI.read_text(encoding="utf-8")


def _llm_setup_body():
    src = _src()
    start = src.find("def cmd_llm_setup(")
    if start < 0:
        # the handler may be inlined in dispatch; fall back to the doc line
        start = src.find("build llama.cpp (if missing) -> download the GGUF")
    assert start >= 0, "llm setup handler not found - the download path moved"
    rest = src[start:]
    m = re.search(r"\ndef ", rest[1:])
    return rest[: m.start() + 1] if m else rest


# --- 1: the guard exists and sits BEFORE the download (static) ------------


def test_the_download_is_behind_a_confirm_guard():
    body = _llm_setup_body()
    confirm_at = body.find("_confirm(f\"download")
    if confirm_at < 0:
        confirm_at = body.find("_confirm('download")
    assert confirm_at >= 0, "no _confirm guard on the model download"
    # the guard must precede the actual fetch, not follow it
    fetch = body.find("download failed")
    assert fetch > confirm_at, "the download runs before it is confirmed"


def test_confirm_refuses_a_non_tty_without_yes():
    body = _llm_setup_body()
    assert "not a TTY" in body, "_confirm must refuse when there is no human to ask"
    assert "re-run with --yes" in body, "the refusal must say exactly how to proceed"


# --- 2: setup.sh's default path never downloads (static) -------------------


def test_setup_sh_default_never_reaches_a_model_download():
    src = (REPO / "setup.sh").read_text(encoding="utf-8")
    # the only llama.cpp install lives inside the interactive Yes branch,
    # and WITH_LLM defaults to 0 (the flag only flips the prompt default)
    assert re.search(r"^WITH_LLM=0", src, re.M), "WITH_LLM must default to 0"
    assert "ollama pull" not in src or "print_hint" in src, "setup.sh may only HINT at a pull"


# --- 3: behavioural - the real command, no tty, network cut ----------------


def test_llm_setup_without_yes_and_without_a_tty_refuses_to_download():
    env = dict(os.environ)
    # safety net: if the guard were broken, the fetch dies instantly
    # against this dead proxy instead of pulling gigabytes.
    env["https_proxy"] = "http://127.0.0.1:1"
    env["http_proxy"] = "http://127.0.0.1:1"
    env["HTTPS_PROXY"] = "http://127.0.0.1:1"
    env["HIVV_LLM_DIR"] = "/tmp/hivv-nodl-test-" + str(os.getpid())
    try:
        p = subprocess.run(
            [sys.executable, str(CLI), "llm", "setup"],
            capture_output=True, text=True, timeout=90,
            env=env, stdin=subprocess.DEVNULL,
            cwd=str(REPO),
        )
    finally:
        import shutil
        shutil.rmtree(env["HIVV_LLM_DIR"], ignore_errors=True)
    out = (p.stdout or "") + (p.stderr or "")
    assert "not a TTY" in out, "llm setup must REFUSE without tty/yes; got: " + out[-600:]
    assert "re-run with --yes" in out
    # the step HEADER prints before the ask (it says what WOULD happen), so
    # '[2/3]' alone proves nothing — what proves the guard held is that the
    # download did not happen and no fetch was attempted.
    assert "model not downloaded" in out, "it must report the model as not downloaded"
    assert "download failed" not in out, "it attempted a fetch without approval"
