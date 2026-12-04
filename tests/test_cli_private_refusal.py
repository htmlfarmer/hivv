"""tests/test_cli_private_refusal.py — C2: the CLI on a private install.

WHAT THIS PROVES (HIVV_PRIVATE_PLAN backlog C2 / TODO C2)
────────────────────────────────────────────────────────
A company install's env lives in a FILE, not the shell — so the CLI must:

  1. FIND it (HIVV_DATA_DIR/hivv.env, ~/.local/share/hivv/hivv.env,
     /etc/hivv/hivv.env, ~/.config/hivv/hivv.env) and honour BOTH
     contracts (HIVV_PRIVATE=1 or HIVV_EDITION=company — the D9 alias);
  2. REWRITE HUB to the local gateway — `hivv --healthcheck` reports
     http://127.0.0.1:<port> from the file, so no code path can reach
     hivv.org (the belt);
  3. REFUSE hive-membership commands with a clear reason and exit 3 —
     start · restart · volunteer · nodes · support · update · install
     tailscale · the hive ledger/social commands — instead of a raw 404
     from a dropped door (the braces);
  4. NOT refuse what works locally: chat/ask talk to THIS box,
     node/details read the offline roster, company/health/doctor are local;
  5. export the file's HIVV_* into the process so privacy-mode.* (and
     therefore `hivv company status`) sees the SAME truth the gateway
     runs under.

Every case runs the real CLI in a subprocess (never in-process: the env
is read at import time).

Run:  python3 -m pytest tests/test_cli_private_refusal.py -q
"""

from __future__ import annotations

import os
import subprocess
import sys
import tempfile
from pathlib import Path

REPO = Path(__file__).resolve().parents[1]
CLI = REPO / "public_html" / "hivv-cli.py"

# The commands whose PURPOSE is hive membership/coordination — each must be
# refused with the private-install reason and a non-zero exit.
HIVE_ONLY = ["start", "restart", "volunteer", "nodes", "support", "update"]


def run_cli(args: list[str], env_extra: dict, timeout: int = 60) -> subprocess.CompletedProcess:
    env = dict(os.environ)
    # Strip every influence that could mask the file under test.
    for k in list(env):
        if k.startswith("HIVV_"):
            del env[k]
    env.update(env_extra)
    return subprocess.run(
        [sys.executable, str(CLI), *args],
        capture_output=True, text=True, timeout=timeout, env=env, cwd=str(REPO),
    )


def make_private_env_file(dirpath: Path, body: str = "HIVV_PRIVATE=1\nHIVV_PORT=3999\n") -> Path:
    dirpath.mkdir(parents=True, exist_ok=True)
    f = dirpath / "hivv.env"
    f.write_text(body, encoding="utf-8")
    f.chmod(0o600)
    return f


def assert_refused(cp: subprocess.CompletedProcess, what: str) -> None:
    out = cp.stdout + cp.stderr
    assert cp.returncode != 0, f"`hivv {what}` must exit non-zero on a private install:\n{out}"
    assert "disabled — this is a private install" in out, (
        f"`hivv {what}` must carry the private-install reason:\n{out}"
    )
    assert what.split()[0] in out, f"the reason must name the command:\n{out}"


# ── 1+2: detection + HUB rewrite ────────────────────────────────────────────


def test_healthcheck_reports_the_local_hub_from_the_env_file():
    with tempfile.TemporaryDirectory(prefix="hivv-c2-") as td:
        data = Path(td) / "data"
        make_private_env_file(data)
        cp = run_cli(["--healthcheck"], {"HIVV_DATA_DIR": str(data)})
        assert cp.returncode == 0, cp.stdout + cp.stderr
        assert '"hub": "http://127.0.0.1:3999"' in cp.stdout, (
            f"HUB must rewrite to the file's port:\n{cp.stdout}"
        )


def test_detection_via_config_home_path():
    """The company installer writes ~/.config/hivv/hivv.env — detected
    even when HIVV_DATA_DIR is unset."""
    with tempfile.TemporaryDirectory(prefix="hivv-c2home-") as td:
        make_private_env_file(Path(td) / ".config" / "hivv")
        cp = run_cli(["--healthcheck"], {"HOME": td})
        assert '"hub": "http://127.0.0.1:3999"' in cp.stdout, cp.stdout


def test_detection_via_edition_contract():
    """D9: HIVV_EDITION=company alone must also arm it."""
    with tempfile.TemporaryDirectory(prefix="hivv-c2ed-") as td:
        data = Path(td) / "data"
        make_private_env_file(data, body="HIVV_EDITION=company\nHIVV_PORT=4111\n")
        cp = run_cli(["--healthcheck"], {"HIVV_DATA_DIR": str(data)})
        assert '"hub": "http://127.0.0.1:4111"' in cp.stdout, cp.stdout


def test_no_env_file_means_untouched():
    """Control: without a private env file nothing changes — the CLI still
    points at the public hub (this is the hosted behaviour, pinned)."""
    with tempfile.TemporaryDirectory(prefix="hivv-c2none-") as td:
        # HOME isolated too: a dev box with a REAL private install under
        # ~/.config/hivv would otherwise make this control fail.
        cp = run_cli(["--healthcheck"], {
            "HIVV_DATA_DIR": str(Path(td) / "empty"),
            "HOME": td,
        })
        assert '"hub": "https://hivv.org"' in cp.stdout, cp.stdout


# ── 3: the refusals ─────────────────────────────────────────────────────────


def test_hive_commands_are_refused_with_a_reason():
    with tempfile.TemporaryDirectory(prefix="hivv-c2ref-") as td:
        data = Path(td) / "data"
        make_private_env_file(data)
        env = {"HIVV_DATA_DIR": str(data)}
        for what in HIVE_ONLY:
            cp = run_cli([what], env)
            assert_refused(cp, what)


def test_update_refuses_with_the_manual_update_hint():
    with tempfile.TemporaryDirectory(prefix="hivv-c2upd-") as td:
        data = Path(td) / "data"
        make_private_env_file(data)
        cp = run_cli(["update"], {"HIVV_DATA_DIR": str(data)})
        assert_refused(cp, "update")
        assert "updates are manual" in (cp.stdout + cp.stderr)


def test_install_tailscale_is_refused():
    """The install alias block runs BEFORE dispatch — a refusal placed only
    in main() missed it and the tailscale flow RAN (found live). The guard
    sits in the branch itself too."""
    with tempfile.TemporaryDirectory(prefix="hivv-c2ts-") as td:
        data = Path(td) / "data"
        make_private_env_file(data)
        cp = run_cli(["install", "tailscale"], {"HIVV_DATA_DIR": str(data)})
        assert_refused(cp, "install tailscale")


# ── 4: what must NOT be refused ─────────────────────────────────────────────


def test_local_commands_are_not_refused():
    with tempfile.TemporaryDirectory(prefix="hivv-c2loc-") as td:
        data = Path(td) / "data"
        make_private_env_file(data)
        env = {"HIVV_DATA_DIR": str(data)}
        # chat is local now (HUB points at this box) — it may FAIL to
        # connect (no gateway running here) but must never be REFUSED.
        cp = run_cli(["chat", "hi"], env)
        out = cp.stdout + cp.stderr
        assert "disabled — this is a private install" not in out, (
            f"chat must not be refused (it talks to THIS box):\n{out}"
        )
        # company status is the private install's own command.
        cp = run_cli(["company", "status"], env)
        out = cp.stdout + cp.stderr
        assert "disabled" not in out, f"company status must not be refused:\n{out}"


def test_private_env_reaches_privacy_mode_readers():
    """The file's HIVV_* are exported into the process, so privacy-mode.* —
    and therefore `hivv company status` — sees company, not the global
    default (it used to report edition=global on a company install)."""
    with tempfile.TemporaryDirectory(prefix="hivv-c2exp-") as td:
        data = Path(td) / "data"
        make_private_env_file(data)
        # --healthcheck prints only hub/version; probe the export through a
        # tiny inline import: run the CLI's own module-level detection.
        code = (
            "import importlib.util,sys;"
            f"spec=importlib.util.spec_from_file_location('c2cli', {str(CLI)!r});"
            "m=importlib.util.module_from_spec(spec);spec.loader.exec_module(m);"
            "import json;"
            "print(json.dumps({'private': bool(m._PRIVATE_INSTALL_ENV),"
            "'private_env': __import__('os').environ.get('HIVV_PRIVATE'),"
            "'hub': m.HUB}))"
        )
        env = dict(os.environ)
        for k in list(env):
            if k.startswith("HIVV_"):
                del env[k]
        env["HIVV_DATA_DIR"] = str(data)
        cp = subprocess.run([sys.executable, "-c", code], capture_output=True,
                            text=True, timeout=60, env=env, cwd=str(REPO))
        assert cp.returncode == 0, cp.stderr[-500:]
        import json as _json
        got = _json.loads(cp.stdout.strip().splitlines()[-1])
        assert got["private"] is True, got
        assert got["private_env"] == "1", (
            "the file's HIVV_PRIVATE must reach os.environ for privacy-mode"
        )
        assert got["hub"] == "http://127.0.0.1:3999", got
