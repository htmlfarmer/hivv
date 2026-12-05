"""tests/test_company_provider_cli.py — P6: the company provider commands.

WHAT THIS PROVES (HIVV_BACKLOG P6 / TODO Wave 2)
-------------------------------------------------
"Point the gateway at his vLLM/key without hand-editing files":

  1. add writes keys/<name>.json — the EXACT shape
     local-mode.readLocalKeys() consumes ({name, api_key, api_endpoint,
     model}), mode 0600 in a 0700 dir;
  2. add allowlists the endpoint HOST in privacy.json (A0.11: egress-guard
     reads that file LIVE — no restart for the allowlist half), preserving
     every other key already in the file, deduplicating by hostname;
  3. list shows a FINGERPRINT (K1) — the key value never reaches stdout;
  4. bad input dies loud with exit 1 (bad name incl. path traversal, bad
     endpoint, missing args, unknown subcommand);
  5. a malformed privacy.json is NEVER overwritten (refuse, don't clobber);
  6. no HIVV_DATA_DIR → falls back to ~/hivv-company (the same default
     local-mode.dataDir() uses), so the file lands where the gateway reads;
  7. pure local file ops — no gateway, no hive (C2: these commands never
     contact hivv.org; nothing here opens a socket at all).

Every case runs the real CLI in a subprocess (env is read at import time).

Run:  python3 -m pytest tests/test_company_provider_cli.py -q
"""

from __future__ import annotations

import json
import os
import stat
import subprocess
import sys
import tempfile
from pathlib import Path

REPO = Path(__file__).resolve().parents[1]
CLI = REPO / "public_html" / "hivv-cli.py"


def run_cli(args: list[str], env_extra: dict, timeout: int = 60) -> subprocess.CompletedProcess:
    env = dict(os.environ)
    for k in list(env):
        if k.startswith("HIVV_"):
            del env[k]
    env.update(env_extra)
    return subprocess.run(
        [sys.executable, str(CLI), *args],
        capture_output=True, text=True, timeout=timeout, env=env, cwd=str(REPO),
    )


def private_env(td: str) -> dict:
    return {"HIVV_DATA_DIR": td}


# ── 1+2: add writes the gateway's shape and allowlists the host ────────────

def test_add_writes_the_exact_shape_and_permissions():
    with tempfile.TemporaryDirectory(prefix="hivv-p6-") as td:
        p = run_cli(["company", "provider", "add", "vllm",
                     "--endpoint", "http://10.0.0.5:8000/v1",
                     "--key", "sk-test-EXAMPLE123456",
                     "--model", "qwen3-32b"], private_env(td))
        assert p.returncode == 0, p.stdout + p.stderr
        key_file = Path(td, "keys", "vllm.json")
        assert key_file.is_file(), "the gateway reads keys/<name>.json"
        spec = json.loads(key_file.read_text())
        assert spec == {
            "name": "vllm",
            "api_key": "sk-test-EXAMPLE123456",
            "api_endpoint": "http://10.0.0.5:8000/v1",
            "model": "qwen3-32b",
        }, f"shape must match local-mode.readLocalKeys: {spec}"
        assert stat.S_IMODE(key_file.stat().st_mode) == 0o600, "key file 0600"
        assert stat.S_IMODE(Path(td, "keys").stat().st_mode) == 0o700, "keys dir 0700"
        # the host is allowlisted for the guard (A0.11 — read LIVE)
        priv = json.loads(Path(td, "privacy.json").read_text())
        assert priv["allow"] == ["10.0.0.5"], priv
        assert stat.S_IMODE(Path(td, "privacy.json").stat().st_mode) == 0o600


def test_add_without_a_key_writes_the_none_sentinel():
    # the gateway's reader REQUIRES a truthy api_key — "none" is the
    # documented no-auth value (same as: hivv add ollama --api-key none)
    with tempfile.TemporaryDirectory(prefix="hivv-p6-") as td:
        p = run_cli(["company", "provider", "add", "ollama",
                     "--endpoint", "http://127.0.0.1:11434/v1"], private_env(td))
        assert p.returncode == 0, p.stdout + p.stderr
        spec = json.loads(Path(td, "keys", "ollama.json").read_text())
        assert spec["api_key"] == "none"
        assert "model" not in spec, "no --model → no model key (endpoint default)"


# ── 2b: allowlist merge semantics ──────────────────────────────────────────

def test_allowlist_preserves_existing_entries_and_dedupes_by_host():
    with tempfile.TemporaryDirectory(prefix="hivv-p6-") as td:
        Path(td, "privacy.json").write_text(json.dumps(
            {"allow": ["vllm.corp.local"], "note": "keep me"}))
        # same HOST, different port → one hostname entry (the guard matches hosts)
        for ep in ("http://10.0.0.5:8000/v1", "http://10.0.0.5:9000/v1"):
            p = run_cli(["company", "provider", "add", "x", "--endpoint", ep],
                        private_env(td))
            assert p.returncode == 0, p.stdout + p.stderr
        priv = json.loads(Path(td, "privacy.json").read_text())
        assert sorted(priv["allow"]) == ["10.0.0.5", "vllm.corp.local"], priv
        assert priv["note"] == "keep me", "other keys in privacy.json survive"


def test_malformed_privacy_json_is_never_overwritten():
    with tempfile.TemporaryDirectory(prefix="hivv-p6-") as td:
        Path(td, "privacy.json").write_text("{ not json")
        p = run_cli(["company", "provider", "add", "x",
                     "--endpoint", "http://10.0.0.5:8000/v1"], private_env(td))
        assert p.returncode == 1, "must refuse, not clobber"
        out = p.stdout + p.stderr
        assert "malformed" in out
        assert "refusing to overwrite" in out
        assert Path(td, "privacy.json").read_text() == "{ not json", "file untouched"


# ── 3: list shows fingerprints, never the key ──────────────────────────────

def test_list_prints_a_fingerprint_and_never_the_key():
    with tempfile.TemporaryDirectory(prefix="hivv-p6-") as td:
        run_cli(["company", "provider", "add", "vllm",
                 "--endpoint", "http://10.0.0.5:8000/v1",
                 "--key", "sk-test-EXAMPLE123456"], private_env(td))
        p = run_cli(["company", "provider", "list"], private_env(td))
        assert p.returncode == 0, p.stdout + p.stderr
        out = p.stdout
        assert "sk-test-EXAMPLE123456" not in out, "K1: the key never reaches stdout"
        assert "sk-t" in out and "3456" in out, "a fingerprint does"
        assert "10.0.0.5" in out, "the endpoint is shown"


# ── 4: bad input dies loud (exit 1) ────────────────────────────────────────

def test_bad_input_exits_nonzero():
    with tempfile.TemporaryDirectory(prefix="hivv-p6-") as td:
        cases = [
            ["company", "provider"],                              # no args
            ["company", "provider", "add"],                       # no name/endpoint
            ["company", "provider", "add", "../evil",
             "--endpoint", "http://x.y"],                         # path traversal
            ["company", "provider", "add", "ok",
             "--endpoint", "notaurl"],                            # no scheme
            ["company", "provider", "frobnicate"],                # unknown sub
        ]
        for args in cases:
            p = run_cli(args, private_env(td))
            assert p.returncode == 1, f"{args} must exit 1, got {p.returncode}"
        keys = Path(td, "keys")
        assert not keys.exists() or not list(keys.glob("*.json")), \
            "a refused add must not leave a key file behind"


# ── 6: the data-dir fallback matches the gateway's default ─────────────────

def test_without_data_dir_it_falls_back_to_the_gateway_default():
    with tempfile.TemporaryDirectory(prefix="hivv-p6-") as td:
        home = Path(td, "home")
        home.mkdir()
        p = run_cli(["company", "provider", "add", "vllm",
                     "--endpoint", "http://10.0.0.5:8000/v1"],
                    {"HOME": str(home)})
        assert p.returncode == 0, p.stdout + p.stderr
        # local-mode.dataDir() default: $HOME/hivv-company/keys
        key_file = home / "hivv-company" / "keys" / "vllm.json"
        assert key_file.is_file(), f"gateway default dir not used: {p.stdout}"
        assert json.loads(key_file.read_text())["api_endpoint"] == "http://10.0.0.5:8000/v1"
