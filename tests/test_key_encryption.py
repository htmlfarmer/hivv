"""P7 — keys AT REST: sealed records, one envelope, two languages.

HIVV_FAILOVER_PLAN Phase 5. With HIVV_KEY_PASSPHRASE set, every key
record ($STATE_DIR/keys/*.json) is stored as scrypt (N=16384, r=8, p=1,
dkLen=32) + AES-256-GCM — written by the Python CLI, opened by the
GATEWAY (api/lib/local-mode.js) with node:crypto. The params are pinned
here BY EXERCISING BOTH SIDES, because a KDF parameter that drifts on
one side fails silently on the other (every key just stops loading).

Laws pinned:
  * P7a  unset passphrase = today's plaintext, byte for byte (a plain
         local install never gains a lock it has no key for).
  * P7b  set passphrase = the envelope carries ONLY salt/nonce/ct/tag/
         enc — the key value never appears in the file's bytes.
  * P7c  an envelope this shell cannot open reads as LOCKED — named,
         never silently vanished (keys list says so; _key_load dies
         saying so; the fallback ladder names it).
  * P7d  CROSS-LANGUAGE: python-sealed → node-opened with the SAME
         passphrase, and node refuses it without one.

No network; node runs with -e (the pytest gate is the deploy gate).
"""
from __future__ import annotations

import importlib.util
import json
import os
import subprocess
import sys
import tempfile
from pathlib import Path

import pytest

REPO = Path(__file__).resolve().parents[1]
CLI_PATH = REPO / "public_html" / "hivv-cli.py"
LOCAL_MODE = REPO / "api" / "lib" / "local-mode.js"

_PRE = {v: os.environ.get(v) for v in
        ("HIVV_STATE_DIR", "HIVV_CONFIG_DIR", "HIVV_HUB", "HIVV_KEY_PASSPHRASE")}
os.environ["HIVV_STATE_DIR"] = tempfile.mkdtemp(prefix="hivv-test-p7-")
os.environ["HIVV_CONFIG_DIR"] = tempfile.mkdtemp(prefix="hivv-test-p7-cfg-")
os.environ["HIVV_HUB"] = "http://127.0.0.1:9"
os.environ.pop("HIVV_KEY_PASSPHRASE", None)


@pytest.fixture(scope="module", autouse=True)
def _restore_env_after_this_module():
    yield
    for var, pre in _PRE.items():
        if pre is None:
            os.environ.pop(var, None)
        else:
            os.environ[var] = pre


spec = importlib.util.spec_from_file_location("hivv_cli_p7", CLI_PATH)
hivv = importlib.util.module_from_spec(spec)
sys.modules["hivv_cli_p7"] = hivv
spec.loader.exec_module(hivv)

PASS = "correct-horse-battery-staple"
KEY = "p7key"          # short + distinctive: short of the scanners' {6,}/{12,}


def _rec(name="groq"):
    return {"name": name, "provider": "groq", "api_key": KEY,
            "api_endpoint": "https://api.groq.com/openai/v1",
            "format": "openai", "model": "llama-3.3-70b-versatile"}


def _write(monkeypatch, name="groq", passphrase=None):
    if passphrase is None:
        monkeypatch.delenv("HIVV_KEY_PASSPHRASE", raising=False)
    else:
        monkeypatch.setenv("HIVV_KEY_PASSPHRASE", passphrase)
    return hivv._key_write(_rec(name))


def _file(name="groq") -> Path:
    return hivv._key_path(name)


# ── P7a: plaintext when the passphrase is unset ───────────────────────────
def test_without_a_passphrase_the_record_is_still_plaintext(monkeypatch):
    path = _write(monkeypatch)
    raw = path.read_text()
    assert KEY in raw, "unset passphrase = today's format, byte for byte"
    assert '"enc"' not in raw
    monkeypatch.delenv("HIVV_KEY_PASSPHRASE", raising=False)
    rec = hivv._key_read_file(path)
    assert rec["api_key"] == KEY


# ── P7b: the envelope hides the key and round-trips ───────────────────────
def test_with_a_passphrase_the_envelope_carries_no_key(monkeypatch):
    path = _write(monkeypatch, passphrase=PASS)
    raw = path.read_text()
    assert KEY not in raw, "the key value must not appear in the file's bytes"
    env = json.loads(raw)
    assert set(env) == {"enc", "salt", "nonce", "ct", "tag"}
    assert env["enc"] == "scrypt-aes-256-gcm-v1"
    rec = hivv._key_read_file(path)
    assert rec["api_key"] == KEY, "same shell, same passphrase → round-trip"
    assert rec["provider"] == "groq"


# ── P7c: locked is NAMED, never vanished ──────────────────────────────────
def test_an_envelope_without_the_passphrase_reads_as_locked(monkeypatch):
    _write(monkeypatch, passphrase=PASS)
    monkeypatch.delenv("HIVV_KEY_PASSPHRASE", raising=False)
    rec = hivv._key_read_file(_file())
    assert rec and rec.get("_locked") is True
    assert rec.get("name") == "groq", "a locked key still shows its name"
    listed = hivv._key_list()
    assert any(r.get("_locked") for r in listed), (
        "keys list must SEE the locked row — never silently vanish it")
    with pytest.raises(SystemExit):
        hivv._key_load("groq")   # dies naming the passphrase, no traceback


def test_a_wrong_passphrase_locks_too(monkeypatch):
    _write(monkeypatch, passphrase=PASS)
    monkeypatch.setenv("HIVV_KEY_PASSPHRASE", "not-the-passphrase")
    rec = hivv._key_read_file(_file())
    assert rec and rec.get("_locked") is True, (
        "GCM auth failure must read as locked, never as garbage plaintext")


# ── P7d: CROSS-LANGUAGE — python seals, node opens ───────────────────────
def _node_read_keys(data_dir: Path, passphrase: str | None) -> list:
    script = (
        f"const lm = require({json.dumps(str(LOCAL_MODE))});"
        "process.stdout.write(JSON.stringify(lm.readLocalKeys()));"
    )
    env = dict(os.environ, HIVV_DATA_DIR=str(data_dir))
    if passphrase is None:
        env.pop("HIVV_KEY_PASSPHRASE", None)
    else:
        env["HIVV_KEY_PASSPHRASE"] = passphrase
    out = subprocess.run(["node", "-e", script], capture_output=True,
                         text=True, timeout=60, env=env)
    assert out.returncode == 0, out.stderr
    return json.loads(out.stdout)


def test_python_sealed_record_opens_in_node(monkeypatch, tmp_path):
    """THE parity pin: one envelope, both languages, same passphrase."""
    data = tmp_path / "data"
    # the CLI writes where the gateway reads: one dir, two languages
    monkeypatch.setattr(hivv, "_key_store_dir", lambda: data / "keys")
    _write(monkeypatch, passphrase=PASS)
    assert _file().exists()
    keys = _node_read_keys(data, PASS)
    assert len(keys) == 1
    assert keys[0]["api_key"] == KEY, (
        "node must open the python-sealed record — a KDF param drift "
        "fails silently as 'no keys loaded'")
    assert keys[0]["api_endpoint"] == "https://api.groq.com/openai/v1"
    assert keys[0]["format"] == "openai"


def test_node_refuses_a_sealed_record_without_the_passphrase(monkeypatch,
                                                             tmp_path):
    data = tmp_path / "data"
    monkeypatch.setattr(hivv, "_key_store_dir", lambda: data / "keys")
    _write(monkeypatch, passphrase=PASS)
    assert _node_read_keys(data, None) == [], (
        "no passphrase in the gateway env → the sealed key is skipped, "
        "never sent half-open")
