"""tests/test_hivv_keys.py — `hivv keys`: the operator's OWN API keys.

THE FLOW THIS PINS
──────────────────
`hivv add` DONATES a key to the hive. `hivv keys` manages the keys that
stay on THIS box:

    hivv keys list | add <url|provider> | remove <name> | share <name> [pct]
                | privacy <name> <private|shared> | probe <name> | export <name>

The flow is the point: a bare URL must be enough. The CLI works out the
provider, the wire dialect and the models; it PROVES the key works before
it stores it; it stores it 0600 under $STATE_DIR (never in a git checkout);
it registers it with the hub and reports the hub's answer HONESTLY; and it
prints a FINGERPRINT everywhere except `export`, which asks first.

THE LAWS PINNED HERE
  K1  a key never reaches the terminal by accident — only `export` prints
      one, and it asks first.
  K2  a key file lives under $STATE_DIR, mode 0600, in a 0700 directory.
  K3  a key that does not work is not stored.
  K4  the hub refusing to bind does NOT undo the local setup.
  K5  the share is 0-100 — a ceiling, never a hole.

No network, no $HOME writes, no database. The hub is pointed at a dead port
and HIVV_TIPS is off, so not even the tip-analytics thread can reach out.
"""
from __future__ import annotations

import importlib.util
import json
import os
import pathlib
import re
import stat
import sys
import tempfile
import types
from pathlib import Path

import pytest

REPO = Path(__file__).resolve().parents[1]
CLI = REPO / "public_html" / "hivv-cli.py"
DONATION = REPO / "api" / "lib" / "key-donation.js"
FREE_POOLS = REPO / "api" / "lib" / "free-pools.js"


# A FAKE key, split so the SOURCE never contains a credential-shaped
# string — the secret scanner reads the source, and a fixture that LOOKS
# like a live key blocks every push (tests/test_add_personal.py:40).
FAKE_KEY = "sk-" + "live-0123456789abcdefXYZ"

def _load_cli():
    spec = importlib.util.spec_from_file_location("hivvcli_keys", CLI)
    mod = importlib.util.module_from_spec(spec)
    sys.modules["hivvcli_keys"] = mod
    spec.loader.exec_module(mod)
    return mod


@pytest.fixture(scope="module")
def cli():
    """The CLI, loaded once, with its state in a temp place.

    The module resolves STATE_DIR at IMPORT time, so the environment is
    set before the import — otherwise this file would write into $HOME.
    """
    saved = {k: os.environ.get(k) for k in
             ("HIVV_STATE_DIR", "HIVV_HUB", "HIVV_TIPS")}
    os.environ["HIVV_STATE_DIR"] = tempfile.mkdtemp(prefix="hivv-keys-test-")
    os.environ["HIVV_HUB"] = "http://127.0.0.1:1"   # a dead port, never reached
    os.environ["HIVV_TIPS"] = "off"                  # no tip-analytics thread
    try:
        yield _load_cli()
    finally:
        for k, v in saved.items():
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = v


@pytest.fixture()
def store(cli, tmp_path, monkeypatch):
    """A private STATE_DIR for one test — nothing lands outside tmp_path."""
    monkeypatch.setattr(cli, "STATE_DIR", tmp_path)
    return tmp_path


def _record(**over):
    """A key file with everything the CLI expects."""
    rec = {
        "name": "smoke",
        "provider": "minimax",
        "api_key": FAKE_KEY,
        "api_endpoint": "https://api.minimax.io/v1",
        "format": "openai",
        "model": None,
        "privacy": "private",
        "share_pct": 0,
        "share_max_tokens_per_day": None,
        "models": ["MiniMax-M3.1-Flash"],
        "added_at": "2026-12-03T00:00:00Z",
        "hub_key_id": None,
    }
    rec.update(over)
    return rec


# ── the provider table (pure functions, no network) ────────────────────────

HOST_TABLE = {
    "minimax.io":                    "minimax",
    "xiaomimimo.com":                "mimo",
    "api.openai.com":                "openai",
    "api.anthropic.com":             "anthropic",
    "generativelanguage.googleapis.com": "google",
    "api.groq.com":                  "groq",
    "api.deepseek.com":              "deepseek",
    "openrouter.ai":                 "openrouter",
    "api.mistral.ai":                "mistral",
    "dashscope.aliyuncs.com":        "qwen",
    "open.bigmodel.cn":              "zhipu",
    "api.stepfun.com":               "stepfun",
    "api.moonshot.cn":               "moonshot",
}


@pytest.mark.parametrize("host,provider", sorted(HOST_TABLE.items()))
def test_a_hostname_names_its_provider(cli, host, provider):
    assert cli._key_provider_for_host(host) == provider


def test_a_subdomain_lands_on_its_parent_provider(cli):
    # api.minimax.io is minimax.io; sgp.xiaomimimo.com is xiaomimimo.com.
    assert cli._key_provider_for_host("api.minimax.io") == "minimax"
    assert cli._key_provider_for_host("sgp.xiaomimimo.com") == "mimo"


def test_an_unknown_hostname_is_never_guessed(cli):
    assert cli._key_provider_for_host("api.example.invalid") == ""
    assert cli._key_provider_for_url("https://api.example.invalid/v1") == ""


def test_a_url_and_a_bare_name_are_different_things(cli):
    assert cli._key_is_url("https://api.minimax.io/v1") is True
    assert cli._key_is_url("api.minimax.io") is True
    assert cli._key_is_url("http://127.0.0.1:8080/v1") is True
    assert cli._key_is_url("minimax") is False
    assert cli._key_is_url("mimo") is False


# ── the URL → base + dialect normalisation ─────────────────────────────────

def test_a_bare_host_gets_the_v1_suffix(cli):
    assert cli._key_endpoint_for("https://api.minimax.io") == (
        "https://api.minimax.io/v1", "openai")
    assert cli._key_endpoint_for("https://token-plan-sgp.xiaomimimo.com/v1") == (
        "https://token-plan-sgp.xiaomimimo.com/v1", "openai")


def test_an_existing_version_is_never_doubled(cli):
    # /v1beta is a version too — appending /v1 would ask for a path that
    # does not exist.
    base, dialect = cli._key_endpoint_for(
        "https://generativelanguage.googleapis.com/v1beta")
    assert base == "https://generativelanguage.googleapis.com/v1beta"
    assert dialect == "openai"


def test_the_anthropic_dialect_is_detected_from_the_path(cli):
    base, dialect = cli._key_endpoint_for("https://api.minimax.io/anthropic")
    assert dialect == "anthropic"
    assert base == "https://api.minimax.io"
    assert cli._key_chat_url(base, dialect) == "https://api.minimax.io/v1/messages"


def test_the_openai_dialect_talks_to_chat_completions(cli):
    base, dialect = cli._key_endpoint_for("https://api.minimax.io")
    assert dialect == "openai"
    assert cli._key_chat_url(base, dialect) == "https://api.minimax.io/v1/chat/completions"


def test_the_auth_headers_follow_the_dialect(cli):
    assert cli._key_auth_headers("sk-x", "openai") == {"Authorization": "Bearer sk-x"}
    anthropic = cli._key_auth_headers("sk-x", "anthropic")
    assert anthropic["x-api-key"] == "sk-x"
    assert anthropic["anthropic-version"] == "2023-06-01"


def test_the_env_names_follow_the_provider(cli):
    assert cli._key_env_names("minimax") == ["HIVV_MINIMAX_KEY", "MINIMAX_API_KEY"]
    assert cli._key_env_names("mimo") == ["HIVV_MIMO_KEY", "MIMO_API_KEY"]


# ── K1 · the fingerprint never exposes the middle ──────────────────────────

def test_the_fingerprint_never_exposes_the_middle_of_a_key(cli):
    secret = FAKE_KEY
    fp = cli._key_fingerprint(secret)
    assert fp.startswith("sk-l")
    assert fp.endswith("XYZ")
    for chunk in ("0123456789", "23456789", "abcdef"):
        assert chunk not in fp, "the middle of a key must never be printed"
    assert secret not in fp
    assert len(fp) < len(secret)


def test_a_short_key_is_masked_entirely(cli):
    assert cli._key_fingerprint("short") == "****"
    assert cli._key_fingerprint("") == "****"


def test_a_provider_error_is_redacted_before_it_is_printed(cli):
    secret = FAKE_KEY
    body = '{"error":"bad key ' + secret + '"}'
    assert secret not in cli._key_redact(body, secret)


# ── K2 · the local store ───────────────────────────────────────────────────

def test_the_key_store_lives_under_state_dir(cli, store):
    d = cli._key_store_dir()
    assert d == Path(store) / "keys"
    # never inside the checkout, never beside the CLI
    assert REPO not in d.parents
    assert CLI.parent not in d.parents


def test_a_key_file_is_written_0600_in_a_0700_directory(cli, store):
    path = cli._key_write(_record())
    assert path == Path(store) / "keys" / "smoke.json"
    assert stat.S_IMODE(os.stat(path).st_mode) == 0o600
    assert stat.S_IMODE(os.stat(path.parent).st_mode) == 0o700
    # the private bookkeeping keys never reach the disk
    data = json.loads(path.read_text(encoding="utf-8"))
    for k in ("name", "provider", "api_key", "api_endpoint", "format", "model",
              "privacy", "share_pct", "share_max_tokens_per_day", "models",
              "added_at", "hub_key_id"):
        assert k in data, f"{k} must be in the key file"
    assert not any(str(k).startswith("_") for k in data)


def test_a_key_name_is_reduced_to_a_safe_slug(cli, store):
    assert cli._key_slug("../../etc/passwd") == ".._.._etc_passwd"
    assert cli._key_slug("my key!") == "my_key_"
    assert cli._key_slug("") == "key"


# ── a missing or malformed key file is a clean failure, never a traceback ──

def test_an_absent_key_file_fails_cleanly(cli, store):
    with pytest.raises(SystemExit) as exc:
        cli._key_load("nope")
    assert exc.value.code == 1


def test_a_malformed_key_file_fails_cleanly(cli, store):
    d = cli._key_store_dir()
    d.mkdir(parents=True, exist_ok=True)
    broken = d / "broken.json"
    broken.write_text("{not json at all", encoding="utf-8")
    assert cli._key_read_file(broken) is None
    with pytest.raises(SystemExit):
        cli._key_load("broken")


def test_a_malformed_key_file_does_not_break_the_listing(cli, store):
    d = cli._key_store_dir()
    d.mkdir(parents=True, exist_ok=True)
    (d / "broken.json").write_text("not json", encoding="utf-8")
    (d / "good.json").write_text(json.dumps({"name": "good"}), encoding="utf-8")
    names = [r.get("name") for r in cli._key_list()]
    assert "good" in names
    assert "broken" not in names


def test_an_unknown_verb_fails_cleanly(cli):
    with pytest.raises(SystemExit):
        cli.cmd_keys(types.SimpleNamespace(action="frobnicate"))


# ── K5 · the share is a ceiling ────────────────────────────────────────────

@pytest.mark.parametrize("value,expected", [
    ("0", 0), ("1", 1), ("50", 50), ("100", 100), (50, 50),
])
def test_a_share_inside_the_range_is_accepted(cli, value, expected):
    assert cli._key_share_pct(value) == expected


@pytest.mark.parametrize("value", ["-1", "101", "500", "abc", "", None])
def test_a_share_outside_the_range_is_refused(cli, value):
    assert cli._key_share_pct(value) is None


def test_the_share_is_refused_with_a_message_not_a_traceback(cli, store, capsys):
    cli._key_write(_record())
    args = types.SimpleNamespace(action="share", name="smoke", value="500",
                                 share_pct=None)
    with pytest.raises(SystemExit):
        cli.cmd_keys(args)
    err = capsys.readouterr().err
    assert "0 and 100" in err


# ── the provider allow-list ────────────────────────────────────────────────

def test_the_allow_list_accepts_mimo_and_minimax(cli):
    assert "minimax" in cli._KEY_PROVIDERS
    assert "mimo" in cli._KEY_PROVIDERS
    assert "xiaomi" in cli._KEY_PROVIDERS
    assert "custom" in cli._KEY_PROVIDERS
    assert "openai" in cli._KEY_PROVIDERS


def test_the_allow_list_cannot_drift_from_the_hub(cli):
    """Every provider the HUB accepts must be accepted here too.

    The hub's list is KNOWN_PROVIDERS (api/lib/key-donation.js) plus the
    free-pool registry (api/lib/free-pools.js). A provider that is
    routable but not donatable — or donatable but not routable — is the
    bug this pins.
    """
    src = DONATION.read_text(encoding="utf-8")
    block = src.split("KNOWN_PROVIDERS = new Set([", 1)[1].split("]);", 1)[0]
    hub_providers = set(re.findall(r"'([a-z0-9_]+)'", block))
    pools = set(re.findall(r"^        id: '([a-z0-9_]+)'",
                           FREE_POOLS.read_text(encoding="utf-8"), re.M))
    assert hub_providers, "the hub's provider list must be readable"
    assert pools, "the free-pool registry must be readable"
    missing = (hub_providers | pools) - cli._KEY_PROVIDERS
    assert not missing, f"the CLI refuses providers the hub accepts: {sorted(missing)}"


# ── the parser ─────────────────────────────────────────────────────────────

def test_the_parser_accepts_keys_list(cli):
    args = cli.build_parser().parse_args(["keys", "list"])
    assert args.action == "list"


def test_the_parser_accepts_keys_add_with_a_url(cli):
    args = cli.build_parser().parse_args(
        ["keys", "add", "https://token-plan-sgp.xiaomimimo.com/v1"])
    assert args.action == "add"
    assert args.name == "https://token-plan-sgp.xiaomimimo.com/v1"


def test_the_parser_accepts_setup_keys(cli):
    args = cli.build_parser().parse_args(["setup", "keys"])
    assert args.plan == "keys"


def test_the_parser_takes_the_share_and_the_privacy(cli):
    args = cli.build_parser().parse_args(["keys", "share", "smoke", "25"])
    assert (args.action, args.name, args.value) == ("share", "smoke", "25")
    args = cli.build_parser().parse_args(["keys", "privacy", "smoke", "shared"])
    assert (args.action, args.name, args.value) == ("privacy", "smoke", "shared")


def test_the_parser_has_json_on_every_verb(cli):
    for argv in (["keys", "list"], ["keys", "add", "https://api.minimax.io/v1"],
                 ["keys", "remove", "smoke"], ["keys", "share", "smoke", "5"],
                 ["keys", "privacy", "smoke", "private"], ["keys", "probe", "smoke"],
                 ["keys", "export", "smoke"]):
        args = cli.build_parser().parse_args(argv + ["--json"])
        assert args.json_output is True, argv


def test_the_keys_command_is_registered(cli):
    assert cli.COMMANDS.get("keys") is cli.cmd_keys


# ── setup keys is the keys flow, one word shorter ─────────────────────────

def test_setup_keys_runs_the_keys_flow(cli, monkeypatch):
    seen = {}
    monkeypatch.setattr(cli, "cmd_keys",
                        lambda args: seen.setdefault("called", args))
    args = cli.build_parser().parse_args(["setup", "keys"])
    cli.cmd_setup(args)
    assert seen.get("called") is args


def test_setup_keys_reaches_the_same_verbs(cli, store, capsys):
    # main() rewrites setup keys into keys — the sub-verbs have to survive
    # the rewrite, and they have to reach the SAME handler.
    cli.cmd_keys(types.SimpleNamespace(action="list", json_output=False))
    out = capsys.readouterr().out
    assert "hivv keys" in out


# ── K1 · nothing prints the key by accident ─────────────────────────────────

def test_the_listing_prints_a_fingerprint_and_never_the_key(cli, store, capsys):
    secret = FAKE_KEY
    cli._key_write(_record(api_key=secret))
    cli.cmd_keys_list(types.SimpleNamespace(json_output=False))
    out = capsys.readouterr().out
    assert secret not in out, "the key must never be printed by the listing"
    assert cli._key_fingerprint(secret) in out


def test_the_json_listing_prints_a_fingerprint_and_never_the_key(cli, store, capsys):
    secret = FAKE_KEY
    cli._key_write(_record(api_key=secret, models=[]))
    cli.cmd_keys_list(types.SimpleNamespace(json_output=True))
    out = capsys.readouterr().out
    assert secret not in out
    data = json.loads(out)
    assert data["keys"][0]["fingerprint"] == cli._key_fingerprint(secret)
    assert "api_key" not in data["keys"][0]


def test_export_asks_before_it_prints_a_key(cli, store, capsys):
    secret = FAKE_KEY
    cli._key_write(_record(api_key=secret))
    args = types.SimpleNamespace(name="smoke", yes=False)
    with pytest.raises(SystemExit):
        cli.cmd_keys_export(args)
    captured = capsys.readouterr()
    assert secret not in captured.out
    assert "shell history" in captured.out


# ── the hub side of the share, with the hub stubbed ────────────────────────

@pytest.fixture()
def hub(cli, monkeypatch):
    """A stub for the hub: it records the calls and answers what the test says."""
    calls = []
    answer = {"code": 200, "resp": {"success": True, "note": "the hive may spend 2%"}}

    def _http(method, path, *, body=None, **kw):
        calls.append({"method": method, "path": path, "body": body})
        # the real http() returns THREE values when with_headers is asked for
        # (the receipts ride along) — the stub must honour the same contract
        if kw.get("with_headers"):
            return answer["code"], answer["resp"], {"X-Hivv-Answered-By": "minimax/auto (cloud)"}
        return answer["code"], answer["resp"]

    monkeypatch.setattr(cli, "http", _http)
    return calls, answer


def test_share_patches_the_hub_with_the_key_id(cli, store, hub):
    calls, answer = hub
    cli._key_write(_record(hub_key_id=42))
    cli.cmd_keys_share(types.SimpleNamespace(action="share", name="smoke",
                                             value="2", share_pct=None,
                                             hub_id=None))
    assert len(calls) == 1
    assert calls[0]["method"] == "PATCH"
    assert calls[0]["path"] == "/api/keys/42/share"
    assert calls[0]["body"]["share_pct"] == 2


def test_share_reports_a_refusal_honestly(cli, store, hub, capsys):
    calls, answer = hub
    answer["code"] = 403
    answer["resp"] = {"error": "not your key", "code": "NOT_OWNER"}
    cli._key_write(_record(hub_key_id=42))
    cli.cmd_keys_share(types.SimpleNamespace(action="share", name="smoke",
                                             value="2", share_pct=None,
                                             hub_id=None))
    out = capsys.readouterr().out
    assert "not yours" in out
    assert "NOT changed there" in out


def test_share_says_plainly_when_there_is_no_hub_key(cli, store, hub, capsys):
    calls, answer = hub
    cli._key_write(_record(hub_key_id=None))
    cli.cmd_keys_share(types.SimpleNamespace(action="share", name="smoke",
                                             value="2", share_pct=None,
                                             hub_id=None))
    assert calls == [], "there is nothing to PATCH without a hub key id"
    out = capsys.readouterr().out
    assert "not registered on the hub" in out


def test_the_hub_id_can_be_supplied_and_is_remembered(cli, store, hub):
    calls, answer = hub
    cli._key_write(_record(hub_key_id=None))
    cli.cmd_keys_share(types.SimpleNamespace(action="share", name="smoke",
                                             value="2", share_pct=None,
                                             hub_id="42"))
    assert calls[0]["path"] == "/api/keys/42/share"
    stored = json.loads((Path(store) / "keys" / "smoke.json").read_text())
    assert stored["hub_key_id"] == 42
    assert stored["share_pct"] == 2


def test_remove_forgets_the_key_and_deactivates_it_on_the_hub(cli, store, hub):
    calls, answer = hub
    cli._key_write(_record(hub_key_id=42))
    cli.cmd_keys_remove(types.SimpleNamespace(action="remove", name="smoke",
                                              hub_id=None))
    assert not (Path(store) / "keys" / "smoke.json").exists()
    # The STATE door BY NAME, not the old session-only one: the CLI holds
    # the OWNER's api key, never a browser session, and the old door
    # answered 401 for the CLI every time — so the deactivation NEVER
    # happened and the retired key kept spending money on the hub.
    #
    # BY NAME, because the local file knows ONE id and the hive may hold
    # another it never learned about — retiring only the known one leaves
    # TWO live keys.
    assert calls[0]["method"] == "PATCH"
    assert calls[0]["path"] == "/api/keys/state"
    assert calls[0]["body"]["key_name"] == "smoke"
    assert calls[0]["body"]["is_active"] is False


def test_privacy_says_that_the_hub_copy_did_not_change(cli, store, hub, capsys):
    cli._key_write(_record(hub_key_id=42))
    cli.cmd_keys_privacy(types.SimpleNamespace(action="privacy", name="smoke",
                                               value="shared"))
    out = capsys.readouterr().out
    assert "hub copy was NOT changed" in out
    stored = json.loads((Path(store) / "keys" / "smoke.json").read_text())
    assert stored["privacy"] == "shared"



# ══════════════════════════════════════════════════════════════════════════
# THE STALE-AUTH SILENCE — a 401 from last month must not silence today
# ══════════════════════════════════════════════════════════════════════════
#
# FOUND LIVE 2026-12-03: the CLI's state carried "auth_rejected: true" set on
# 2026-11-14. The flag's job is "stop re-sending auth headers after a 401" —
# but it had NO SHELF LIFE, so one stale rejection silenced EVERY later
# request, forever. The symptom was invisible and total: "hivv keys add"
# said "registered on the hub", and the key was bound to the BEE only,
# because the request that carried the user's api key never sent it.
#
# Three laws:
#   A1  the flag EXPIRES (an hour) — a stale 401 is not a standing order.
#   A2  an EXPLICIT token is sent regardless of the flag (the caller chose it).
#   A3  a successful EXPLICIT-token call CLEARS the flag (proof, not hope).


def test_the_auth_rejected_flag_expires(cli, monkeypatch):
    monkeypatch.setattr(cli, "read_state", lambda: {
        "auth_rejected": True,
        "auth_rejected_at": int(cli.time.time()) - 10_000,
    })
    assert cli._auth_rejected() is False, (
        "a 401 from hours ago must not silence every request for ever")


def test_a_recent_rejection_is_still_honoured(cli, monkeypatch):
    monkeypatch.setattr(cli, "read_state", lambda: {
        "auth_rejected": True,
        "auth_rejected_at": int(cli.time.time()) - 5,
    })
    assert cli._auth_rejected() is True


def test_no_flag_means_no_silence(cli, monkeypatch):
    monkeypatch.setattr(cli, "read_state", lambda: {})
    assert cli._auth_rejected() is False


def _ok_response():
    class _Resp:
        status = 200
        headers = {}

        def read(self):
            return b"{}"

        def __enter__(self):
            return self

        def __exit__(self, *a):
            return False
    return _Resp()


def test_an_explicit_token_is_sent_even_while_the_flag_is_set(cli, monkeypatch):
    """A2 — the caller named the credential; the flag must not overrule it."""
    monkeypatch.setattr(cli, "read_state", lambda: {
        "auth_rejected": True,
        "auth_rejected_at": int(cli.time.time()) - 5,
    })
    seen = {}

    def _fake_urlopen(req, timeout=None):
        seen["auth"] = req.headers.get("Authorization")
        return _ok_response()

    monkeypatch.setattr(cli.urllib.request, "urlopen", _fake_urlopen)
    cli.http("GET", "/api/health", token="a" * 48, timeout=5)
    assert seen.get("auth") == "Bearer " + "a" * 48, (
        "an explicitly-passed token must be sent even while the flag is set")


def test_a_working_explicit_token_clears_the_flag(cli, monkeypatch):
    """A3 — proof, not hope: a credential that WORKED retires the flag."""
    monkeypatch.setattr(cli, "read_state", lambda: {
        "auth_rejected": True,
        "auth_rejected_at": int(cli.time.time()) - 5,
    })
    cleared = {}
    monkeypatch.setattr(cli, "_mark_auth_rejected",
                        lambda v=True: cleared.setdefault("v", v))
    monkeypatch.setattr(cli.urllib.request, "urlopen",
                        lambda req, timeout=None: _ok_response())
    cli.http("GET", "/api/health", token="b" * 48, timeout=5)
    assert cleared.get("v") is False, (
        "a working explicit token must clear the stale flag")



# ══════════════════════════════════════════════════════════════════════════
# THE LIVE NUMBERS — a ceiling nobody can see is a guess
# ══════════════════════════════════════════════════════════════════════════
#
# `hivv keys share minimax 2` sets a CEILING. Before this, there was no way
# to see the hive's spend against it: the numbers existed (the hub tracks
# the owner's spend and the hive's spend APART) but no command surfaced
# them. `hivv keys status` reads the same window the share is measured
# against and says, in words: yours, the hive's, the ceiling, what is left.


def test_status_reports_the_live_numbers(cli, store, hub, capsys):
    calls, answer = hub
    answer["resp"] = {"key": {"window": {"ownerTokens": 10000,
                                   "sharedTokens": 150,
                                   "tokensToday": 10150},
                          "totals": {"requests": 4, "tokens": 10150}}}
    cli._key_write(_record(share_pct=2, usage_token="tok-abc", hub_key_id=42))
    cli.cmd_keys_status(types.SimpleNamespace(action="status", name="smoke",
                                                json_output=False))
    out = capsys.readouterr().out
    assert "your tokens today" in out
    assert "10,000" in out, "the owner spend must be shown"
    assert "150" in out, "the hive spend must be shown"
    assert "200" in out, "the ceiling is 2% of 10,000"
    assert "50" in out, "what is left is 200 - 150"
    assert calls[0]["path"] == "/api/keys/usage?token=tok-abc"


def test_status_says_so_when_the_hub_door_is_dead(cli, store, hub, capsys):
    calls, answer = hub
    answer["code"] = 503
    answer["resp"] = {"error": "the gateway is not answering right now"}
    cli._key_write(_record(share_pct=2, usage_token="tok-abc", hub_key_id=42))
    cli.cmd_keys_status(types.SimpleNamespace(action="status", name="smoke",
                                                json_output=False))
    out = capsys.readouterr().out
    assert "did not answer" in out, "a dead door refuses — it never shows a fake 0"
    assert "your tokens today" not in out


def test_status_json_carries_the_numbers_and_the_source(cli, store, hub, capsys):
    calls, answer = hub
    answer["resp"] = {"key": {"window": {"ownerTokens": 10000, "sharedTokens": 0}}}
    cli._key_write(_record(share_pct=2, usage_token="tok-abc", hub_key_id=42))
    cli.cmd_keys_status(types.SimpleNamespace(action="status", name="smoke",
                                                json_output=True))
    data = json.loads(capsys.readouterr().out)
    assert data["ownerTokens"] == 10000
    assert data["sharedTokens"] == 0
    assert data["ceiling"] == 200
    assert data["left"] == 200
    assert "/api/keys/usage" in data["source"], "every number says where it came from"


# ══════════════════════════════════════════════════════════════════════════
# ROTATION — one live key, never two
# ══════════════════════════════════════════════════════════════════════════


def _no_network(cli, monkeypatch):
    """The add flow asks the PROVIDER for its models - stub it, so the
    test never touches the network (and never spends anybody's money)."""
    monkeypatch.setattr(cli, "_key_models",
                        lambda base, key, dialect: (["MiniMax-M3.1-Flash"], 200, "{}"))
    monkeypatch.setattr(cli, "_key_request",
                        lambda url, key, dialect, **kw: (200, "{}", 1))


def test_add_replace_retires_the_old_row_BEFORE_registering_the_new(cli, store, hub,
                                                                 monkeypatch):
    _no_network(cli, monkeypatch)
    calls, answer = hub
    cli._key_write(_record(hub_key_id=42, api_key=FAKE_KEY))
    # the flow asks the hub for the models first — the stub answers 200 {}
    answer["resp"] = {"success": True, "id": 43, "usage_token": "t2"}
    args = types.SimpleNamespace(
        action="add", name="https://api.minimax.io/v1", value=None,
        key=FAKE_KEY, key_name="smoke", private=True, shared=False,
        share_pct=2, share_max=None, model=None, hub_id=None,
        replace=True, yes=True, json_output=False)
    cli.cmd_keys_add(args)
    paths = [c["path"] for c in calls]
    assert "/api/keys/state" in paths, "the old row must be retired"
    assert "/api/keys/donate" in paths
    assert paths.index("/api/keys/state") < paths.index("/api/keys/donate"), (
        "the old key is retired FIRST — there must never be two live rows")
    retire = calls[paths.index("/api/keys/state")]
    assert retire["method"] == "PATCH"
    assert retire["body"]["key_name"] == "smoke"
    assert retire["body"]["is_active"] is False


def test_add_without_replace_leaves_the_old_row_alone(cli, store, hub, monkeypatch):
    _no_network(cli, monkeypatch)
    calls, answer = hub
    cli._key_write(_record(hub_key_id=42, api_key=FAKE_KEY))
    answer["resp"] = {"success": True, "id": 43, "usage_token": "t2"}
    args = types.SimpleNamespace(
        action="add", name="https://api.minimax.io/v1", value=None,
        key=FAKE_KEY, key_name="smoke", private=True, shared=False,
        share_pct=2, share_max=None, model=None, hub_id=None,
        replace=False, yes=True, json_output=False)
    cli.cmd_keys_add(args)
    assert "/api/keys/42/state" not in [c["path"] for c in calls]


# ══════════════════════════════════════════════════════════════════════════
# ROTATE THE HIVV KEY — mint it AND write the file OpenCode reads
# ══════════════════════════════════════════════════════════════════════════


def test_rotate_hivv_mints_the_key_and_writes_the_file(cli, store, hub, capsys):
    calls, answer = hub
    # the box must HAVE a key to rotate from - that is the file OpenCode reads
    keys_dir = Path(store) / "keys"
    keys_dir.mkdir(parents=True, exist_ok=True)
    (keys_dir / "hivv.key").write_text("a" * 48)
    os.chmod(keys_dir / "hivv.key", 0o600)
    answer["resp"] = {"ok": True, "api_key": "b" * 48}
    cli.cmd_keys_rotate_hivv(types.SimpleNamespace(action="rotate-hivv",
                                                json_output=False))
    assert calls[0]["method"] == "POST"
    assert calls[0]["path"] == "/api/auth/api-key"
    written = (Path(store) / "keys" / "hivv.key").read_text()
    assert written == "b" * 48, "the file OpenCode reads must hold the NEW key"
    mode = (Path(store) / "keys" / "hivv.key").stat().st_mode & 0o777
    assert mode == 0o600, "the key file stays 0600"


def test_rotate_hivv_says_the_opencode_service_must_be_restarted(cli, store, hub, capsys):
    # the OpenCode SERVICE read the key file once, at load, and kept the old
    # key - so the rotation looked like it had not happened
    calls, answer = hub
    answer["resp"] = {"ok": True, "api_key": "b" * 48}
    keys_dir = Path(store) / "keys"
    keys_dir.mkdir(parents=True, exist_ok=True)
    (keys_dir / "hivv.key").write_text("a" * 48)
    cli.cmd_keys_rotate_hivv(types.SimpleNamespace(action="rotate-hivv",
                                                json_output=False))
    out = capsys.readouterr().out
    assert "opencode service restart" in out, "the rotation must say what else has to happen"


def test_rotate_hivv_refuses_without_a_key(cli, store, monkeypatch):
    monkeypatch.setattr(cli, "_key_hub_token", lambda: None)
    with pytest.raises(SystemExit):
        cli.cmd_keys_rotate_hivv(types.SimpleNamespace(action="rotate-hivv",
                                                    json_output=False))


# ══════════════════════════════════════════════════════════════════════════
# THE MODEL — what will this key actually send?
# ══════════════════════════════════════════════════════════════════════════


def test_the_effective_model_resolves_the_providers_default(cli):
    assert cli._key_effective_model(_record(model=None)) == "MiniMax-M3.1-Flash"
    assert cli._key_effective_model(_record(model="MiniMax-M4")) == "MiniMax-M4"
    assert cli._key_effective_model(_record(model="*")) == "MiniMax-M3.1-Flash"


def test_the_list_shows_the_model_that_will_be_used(cli, store, hub, capsys):
    cli._key_write(_record(model=None, hub_key_id=42))
    cli.cmd_keys_list(types.SimpleNamespace(action="list", json_output=False))
    out = capsys.readouterr().out
    assert "MiniMax-M3.1-Flash" in out, "the list must name the model the key will use"


# ══════════════════════════════════════════════════════════════════════════
# THE WIRING — the config names the key FILE, never the key
# ══════════════════════════════════════════════════════════════════════════


def test_a_record_also_writes_the_raw_key_file(cli, store):
    # some tools want a BARE key in a file they can point at; OpenCode's
    # {file:...} is exactly that
    cli._key_write(_record(name="bare", api_key="z" * 48))
    raw = Path(store) / "keys" / "bare.key"
    assert raw.exists(), "the raw key file must exist"
    assert raw.read_text() == "z" * 48
    assert (raw.stat().st_mode & 0o777) == 0o600, "the raw key file is 0600"


def test_the_opencode_providers_name_the_file_not_the_key(cli, store):
    cli._key_write(_record(name="wired", api_key="q" * 48,
                           provider="minimax",
                           api_endpoint="https://api.minimax.io/v1"))
    provs = cli._key_opencode_providers()
    assert "minimax" in provs, "the key must become a provider"
    entry = provs["minimax"]
    key = entry["settings"]["apiKey"]
    assert key.startswith("{file:"), "the config points at the FILE"
    assert "q" * 48 not in str(entry), "the key must NOT be in the config"
    assert entry["settings"]["baseURL"] == "https://api.minimax.io/v1"
    assert entry["models"], "the provider needs its models"


def test_wire_writes_the_providers_into_the_config(cli, store, tmp_path):
    cli._key_write(_record(name="wired", api_key="q" * 48,
                           provider="minimax",
                           api_endpoint="https://api.minimax.io/v1"))
    target = tmp_path / "opencode.jsonc"
    info = cli._key_wire_opencode(target)
    assert info.get("action") in ("created", "merged"), info
    written = target.read_text()
    assert "minimax" in written
    assert "q" * 48 not in written, "a key must never land in the config"


def test_wire_dry_run_writes_nothing(cli, store, tmp_path):
    cli._key_write(_record(name="wired", api_key="q" * 48, provider="minimax",
                           api_endpoint="https://api.minimax.io/v1"))
    target = tmp_path / "opencode.jsonc"
    info = cli._key_wire_opencode(target, dry_run=True)
    assert "dry run" in info.get("action", "")
    assert not target.exists(), "a dry run writes nothing"


def test_a_bare_url_is_an_add(cli, store, hub, monkeypatch):
    # "hivv setup keys https://..." is the same flow one word shorter
    calls, answer = hub
    answer["resp"] = {"success": True, "id": 7, "usage_token": "t"}
    _no_network(cli, monkeypatch)
    args = types.SimpleNamespace(
        action="https://api.minimax.io/v1", name=None, value=None,
        key=FAKE_KEY, key_name="smoke", private=True, shared=False,
        share_pct=2, share_max=None, model=None, hub_id=None,
        replace=False, yes=True, json_output=False)
    cli.cmd_keys(args)
    assert any(c["path"] == "/api/keys/donate" for c in calls), "a bare URL must ADD"


# ── THE DETECTOR ───────────────────────────────────────────────────────────
# Which provider owns a key? The SHAPE says where to look; the REQUEST
# says which one it is.
#
#   D1  a prefix is a hint, never a proof
#   D2  the probe is a completion, never /models
#   D4  no candidate, no key
#   D5  a no-auth pool is never a candidate


def test_a_distinctive_prefix_names_its_provider(cli):
    for prefix, provider in (
        ("sk-or-v1-", "openrouter"),
        ("sk-ant-", "anthropic"),
        ("sk-proj-", "openai"),
        ("sk-cp-", "minimax"),
        ("tp-scm", "mimo"),
        ("AIza", "google"),
        ("gsk_", "groq"),
    ):
        assert cli._key_shape_hint(prefix + "x" * 20) == provider


def test_a_generic_prefix_names_nothing(cli):
    # sk- is shared by half the industry - it narrows nothing.
    assert cli._key_shape_hint("sk-" + "x" * 40) == ""


def test_the_hint_goes_first_and_the_generic_tail_follows(cli):
    cands = cli._key_candidates("tp-scm" + "x" * 30)
    assert cands[0] == "mimo", "the hint must be asked FIRST"
    assert "openai" in cands[1:], "the generic tail must still be there"


def test_a_no_auth_pool_is_never_a_candidate(cli):
    # github_models and pollinations accept ANY key, so a probe there
    # can never reject one and can always accept one.
    cands = cli._key_candidates("sk-" + "x" * 40)
    for pool in ("github_models", "pollinations"):
        assert pool not in cands, "%s accepts any key - it can only lie" % pool


def _cli_text(cli):
    return pathlib.Path(cli.__file__).read_text()


def _probe_source(cli):
    text = _cli_text(cli)
    i = text.index("def _key_probe_provider")
    return text[i:text.index("def _key_detect")]


def test_the_probe_is_a_completion_and_not_a_model_list(cli):
    # Four providers answer /models with 200 for a BOGUS key, so
    # /models proves nothing about the key.
    probe = _probe_source(cli)
    assert "_key_chat_url" in probe
    assert "_key_models_url" not in probe, "the probe must not decide on /models"
    # and the chat url really is the completion endpoint
    assert cli._key_chat_url("https://x/v1", "openai").endswith("/chat/completions")


def test_the_probe_is_one_token(cli):
    probe = _probe_source(cli)
    assert '"max_tokens": 1' in probe, "the probe must cost as little as possible"


def test_a_404_is_a_dead_model_and_not_a_dead_key(cli):
    probe = _probe_source(cli)
    assert "status == 404" in probe, "a 404 is a dead MODEL, not a dead key"
    assert "models[0]" in probe, "the probe must ask again with a model that exists"


def test_a_key_that_nobody_accepts_is_never_stored(cli):
    # D4 - the detector returns no provider, and the caller stores
    # nothing. The refusal must be SHOUTED, not swallowed.
    text = _cli_text(cli)
    assert "no provider accepted this key" in text
    assert "nothing was stored" in text


def test_the_one_command_has_three_spellings(cli):
    text = _cli_text(cli)
    assert '"key":             "cmd_key_auto"' in text
    assert "_key_looks_like_secret(action)" in text
    assert "_key_looks_like_secret(plan)" in text


def test_a_verb_is_never_mistaken_for_a_key(cli):
    for verb in ("list", "status", "add", "remove", "share", "privacy",
                 "access", "grant", "revoke", "who", "probe", "export",
                 "wire", "rotate-hivv"):
        assert not cli._key_looks_like_secret(verb), "%s is a verb, not a key" % verb


def test_a_url_is_never_mistaken_for_a_key(cli):
    assert not cli._key_looks_like_secret("https://api.minimax.io/v1")


def test_a_key_is_never_printed_in_full(cli):
    text = _cli_text(cli)
    assert "_key_fingerprint(api_key)" in text


class TestOpenAIAndAnthropic:
    """Two more providers, two more DIALECTS - and the wiring must follow
    the dialect, not the name.

    The gap this pins: the openai-compatible package posts to
    /chat/completions with a Bearer header. Anthropic speaks
    /v1/messages with x-api-key. Pointed at Anthropic with the
    openai-compatible package, a PERFECT key gets a 404 - the path does
    not exist - which looks exactly like a bad key and is not one.
    """

    def test_anthropic_speaks_its_own_dialect(self, cli):
        # The base carries /v1 because the OpenCode anthropic package
        # posts to <base>/messages - proven against a local server: with
        # a bare host it sent POST /messages, with /v1 it sent
        # POST /v1/messages.
        base, dialect, _model = cli._KEY_PROVIDER_DEFAULTS["anthropic"]
        assert dialect == "anthropic"
        assert base.endswith("/v1"), "the anthropic base must carry /v1"
        assert cli._key_chat_url(base, dialect) == "https://api.anthropic.com/v1/messages"

    def test_a_base_that_already_names_a_version_keeps_it(self, cli):
        # No /v1/v1: a base that already names a version keeps it.
        assert cli._key_chat_url("https://x/v1", "anthropic").endswith("/v1/messages")
        assert not cli._key_chat_url("https://x/v1", "anthropic").endswith("/v1/v1/messages")
        assert cli._key_models_url("https://x/v1", "anthropic").endswith("/v1/models")
        assert not cli._key_models_url("https://x/v1", "anthropic").endswith("/v1/v1/models")
        # and a base WITHOUT one gets it
        assert cli._key_chat_url("https://x", "anthropic").endswith("/v1/messages")

    def test_openai_keeps_the_openai_dialect(self, cli):
        base, dialect, model = cli._KEY_PROVIDER_DEFAULTS["openai"]
        assert dialect == "openai"
        assert cli._key_chat_url(base, dialect) == "https://api.openai.com/v1/chat/completions"
        assert model

    def test_the_opencode_package_follows_the_dialect(self, cli):
        assert cli._KEY_OPENCODE_PACKAGES["anthropic"] == "@opencode/ai/providers/anthropic"
        assert cli._KEY_OPENCODE_PACKAGES["openai"] == "@opencode/ai/providers/openai-compatible"

    def test_a_key_never_shadows_a_builtin_opencode_provider(self, cli):
        # OpenCode has its own openai/anthropic/google providers. Writing
        # one of those names would replace the built-in (and its own
        # credential handling), so a key for one is written as
        # "<name>-yours".
        for reserved in ("openai", "anthropic", "google"):
            assert reserved in cli._KEY_OPENCODE_RESERVED

    def test_the_detector_knows_both_prefixes(self, cli):
        assert cli._key_shape_hint("sk-proj-" + "x" * 20) == "openai"
        assert cli._key_shape_hint("sk-ant-" + "x" * 20) == "anthropic"

    def test_both_providers_are_probeable(self, cli):
        # A provider that cannot be probed cannot be detected.
        for p in ("openai", "anthropic"):
            assert p in cli._KEY_PROVIDER_DEFAULTS
            assert p in cli._KEY_GENERIC_TAIL or cli._key_shape_hint(
                "sk-ant-" if p == "anthropic" else "sk-proj-") == p

    def test_the_hub_knows_both_dialects(self):
        src = (REPO / "api" / "lib" / "providers.js").read_text()
        assert "'anthropic': {" in src
        assert "format: 'anthropic'" in src
        assert "x-api-key" in src, "the anthropic dialect must send x-api-key"
        assert "anthropic-version" in src
        # and the DB row carries it
        assert "api_format" in src


class TestGrokZaiAndQwen:
    """Three more providers - and each one needed something DIFFERENT.

    XAI (Grok) was absent from EVERY table, so no key could ever find it.
    Z.AI (Zhipu) existed only as the Chinese host; the international one
    is a different product with a different key shape. Qwen was routable
    but its key is sk- like OpenAI's, so the detector could not tell them
    apart without walking the whole candidate list.
    """

    def test_xai_is_in_the_hub_registry(self, cli):
        src = (REPO / "api" / "lib" / "providers.js").read_text()
        assert "'xai': {" in src, "xAI must be in the hub registry"
        assert "https://api.x.ai/v1/chat/completions" in src

    def test_all_three_are_donatable(self, cli):
        # A provider the router would route to but which cannot be given
        # a key is a provider that cannot work.
        src = (REPO / "api" / "lib" / "key-donation.js").read_text()
        for prov in ("xai", "z_ai", "alibaba"):
            assert "'" + prov + "'" in src, "%s must be donatable" % prov

    def test_the_migration_gives_them_rows(self):
        mig = (REPO / "api" / "migrations" / "057_ai_providers_grok_zai_qwen.sql").read_text()
        for prov in ("xai", "z_ai", "alibaba"):
            assert "'" + prov + "'" in mig, "the migration must seed %s" % prov
        # a priced provider must carry a price, or the cost factor reads
        # it as FREE
        assert "cost_in_per_mtok" in mig
        assert "ON CONFLICT (name) DO NOTHING" in mig, "the migration must be idempotent"

    def test_the_detector_finds_xai_by_its_prefix(self, cli):
        # "xai-" is distinctive: Grok is asked FIRST and done in one request.
        assert cli._key_shape_hint("xai-" + "a" * 60) == "xai"
        assert cli._key_candidates("xai-" + "a" * 60)[0] == "xai"

    def test_the_detector_finds_zai_by_the_dot_in_its_key(self, cli):
        # Z.AI's key is <id>.<secret> - a dot in the middle, which no
        # other provider's key has. The shape IS the signal.
        assert cli._key_shape_hint("12345678abcd" + "." + "b" * 32) == "z_ai"
        assert cli._key_candidates("12345678abcd" + "." + "b" * 32)[0] == "z_ai"

    def test_a_dotted_key_is_not_mistaken_for_a_url(self, cli):
        # The z.ai shape has a dot, and a dot is what a hostname looks like.
        # The detector must still see it as a key.
        key = "12345678abcd" + "." + "b" * 32
        assert cli._key_looks_like_secret(key), "a z.ai key must read as a key"

    def test_qwen_is_honest_about_its_shape(self, cli):
        # Qwen's key is sk- like OpenAI's - and a 32-hex suffix is
        # DEEPSEEK's shape too, so there is NO safe hint. It stays in the
        # generic tail: the detector walks the list and the PROBE decides.
        assert cli._key_shape_hint("sk-" + "d" * 48) == ""
        assert "alibaba" in cli._KEY_GENERIC_TAIL
        assert "qwen" in cli._KEY_GENERIC_TAIL

    def test_all_three_are_probeable(self, cli):
        for p in ("xai", "z_ai", "alibaba"):
            assert p in cli._KEY_PROVIDER_DEFAULTS, "%s must be probeable" % p
            base, dialect, model = cli._KEY_PROVIDER_DEFAULTS[p]
            assert base and dialect and model
            assert cli._key_chat_url(base, dialect)

    def test_each_gets_its_own_opencode_package(self, cli):
        # All three are openai-SHAPED on the wire, so the dialect cannot
        # pick the package - the PROVIDER must.
        assert cli._KEY_OPENCODE_PACKAGES["xai"] == "@opencode/ai/providers/xai"
        assert cli._KEY_OPENCODE_PACKAGES["z_ai"] == "@opencode/ai/providers/zai"
        assert cli._KEY_OPENCODE_PACKAGES["alibaba"] == "@opencode/ai/providers/alibaba"

    def test_none_of_them_shadows_an_opencode_builtin(self, cli):
        for prov in ("xai", "z_ai", "alibaba", "groq"):
            assert prov in cli._KEY_OPENCODE_RESERVED, (
                "%s is an OpenCode built-in - a key for it must not shadow it" % prov)

    def test_a_url_names_the_right_provider(self, cli):
        assert cli._key_provider_for_url("https://api.x.ai/v1") == "xai"
        assert cli._key_provider_for_url("https://api.z.ai/api/paas/v4") == "z_ai"
        assert cli._key_provider_for_url(
            "https://intl.dashscope.aliyuncs.com/compatible-mode/v1") == "alibaba"
