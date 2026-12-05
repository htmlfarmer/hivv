"""A7.9 + A8.17 - an upgrade must never silently change privacy settings.

The failure this guards against is quiet: an update rewrites hivv.env,
a strict company install becomes a permissive one, and nothing says so.
The CLI is the component that runs during an upgrade, so THIS is what
must not write.

Three pins, strongest first:
  1. the CLI has NO write path to hivv.env (static - the actual risk)
  2. it never ASSIGNS a privacy var (static - cannot change what it never sets)
  3. loading the env is READ-ONLY (behavioural - byte-identical after the
     real reader runs against a real company env)
"""

import importlib.util
import os
import re
from pathlib import Path

import pytest

REPO = Path(__file__).resolve().parents[1]
CLI = REPO / "public_html" / "hivv-cli.py"

# Every variable that defines the privacy posture. If the CLI ever SETS
# one of these, an upgrade could change what a company install is.
PRIVACY_VARS = (
    "HIVV_EDITION", "HIVV_PRIVACY_MODE", "HIVV_PRIVATE",
    "HIVV_HIVE_JOIN", "HIVV_CLOUD_MODE", "HIVV_TELEMETRY",
    "HIVV_EXTERNAL_TOOLS", "HIVV_MESH_MODE", "HIVV_ALLOWED_PEERS",
)


@pytest.fixture(scope="module")
def cli():
    spec = importlib.util.spec_from_file_location("upgrade_priv_cli", str(CLI))
    m = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(m)
    return m


def _src():
    return CLI.read_text(encoding="utf-8")


def _function_body(src, name):
    """Slice one top-level def out of a 30k-line file."""
    start = src.find("def " + name + "(")
    assert start >= 0, name + " not found - the update path moved"
    rest = src[start:]
    m = re.search(r"\ndef ", rest[1:])
    return rest[: m.start() + 1] if m else rest


# --- 1: no write path to the env file -------------------------------------


def test_the_cli_never_writes_hivv_env():
    src = _src()
    hits = re.findall(r"open\([^\n]*hivv\.env[^\n]*['\"]w", src)
    hits += re.findall(r"write_text\([^\n]*hivv\.env", src)
    assert not hits, "the CLI opens hivv.env for WRITE: " + repr(hits)


def test_cmd_update_only_writes_the_cli_itself():
    """cmd_update replaces the CLI file. It must not touch config."""
    body = _function_body(_src(), "cmd_update")
    for bad in ("hivv.env", "privacy.json", "gateway_config"):
        assert bad not in body, "cmd_update must not touch " + bad


# --- 2: it never ASSIGNS a privacy var -------------------------------------


def test_no_code_path_assigns_a_privacy_variable():
    """Cannot change what it never sets."""
    src = _src()
    for var in PRIVACY_VARS:
        pat = r"os\.environ\[['\"]" + var + r"['\"]\]\s*="
        hits = re.findall(pat, src)
        assert not hits, "the CLI ASSIGNS " + var + ": " + repr(hits)


# --- 3: loading the env is READ-ONLY (behavioural) -------------------------


def test_loading_the_private_env_leaves_the_file_byte_identical(cli, tmp_path):
    """Prove it: run the real reader against a real company env, then diff."""
    env = tmp_path / "hivv.env"
    posture = (
        "HIVV_EDITION=company\n"
        "HIVV_PRIVACY_MODE=strict\n"
        "HIVV_HIVE_JOIN=0\n"
        "HIVV_CLOUD_MODE=disabled\n"
        "HIVV_TELEMETRY=disabled\n"
        "HIVV_EXTERNAL_TOOLS=disabled\n"
    )
    env.write_text(posture, encoding="utf-8")
    before = env.read_bytes()

    prev = dict(os.environ)
    os.environ["HIVV_DATA_DIR"] = str(tmp_path)
    try:
        loaded = cli._load_private_install_env()
    finally:
        for k in [k for k in os.environ if k not in prev]:
            del os.environ[k]
        os.environ.update(prev)

    assert env.read_bytes() == before, "reading the env file CHANGED it"
    assert loaded.get("HIVV_EDITION") == "company"
    assert loaded.get("HIVV_PRIVACY_MODE") == "strict"
    assert loaded.get("HIVV_HIVE_JOIN") == "0"
