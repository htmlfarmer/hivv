"""A0.10 + A0.12 + P8 — the OS-level egress profile, tested honestly.

PRIVACY.md 9.5 says the installer does NOT apply the OS profile — it is
the administrator's decision. So the check is ADVISORY, and this file
pins both halves of that:

  1. the DETECTION actually branches (each platform path is exercised
     through the injectable seams, so no branch is merely believed in), and
  2. the ADVISORY never joins the score — a check that fails every default
     install trains operators to ignore the verdict, which is worse than
     having no check at all.
"""

import importlib.util
import sys
from pathlib import Path

import pytest

REPO = Path(__file__).resolve().parents[1]
CLI = REPO / "public_html" / "hivv-cli.py"


@pytest.fixture(scope="module")
def cli():
    spec = importlib.util.spec_from_file_location("os_egress_cli", str(CLI))
    m = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(m)
    return m


def _run(script):
    """A fake probe: script maps a command SUBSTRING to (rc, out)."""
    def run(cmd):
        joined = " ".join(cmd)
        for key, val in script.items():
            if key in joined:
                return val
        return 1, ""
    return run


def _which(*present):
    return lambda name: name in present


# ── 1: the detection branches, all of them ───────────────────────────────

def test_systemd_ip_address_deny_is_active(cli):
    r = _run({"systemctl show": (0, "10.0.0.0/8\n")})
    out = cli._detect_os_egress_profile(run=r, which=_which())
    assert out["state"] == "ACTIVE"
    assert out["layer"] == "systemd"
    assert any("IPAddressDeny" in e for e in out["evidence"])


def test_systemd_any_alone_is_active_and_says_so(cli):
    r = _run({"systemctl show": (0, "any\n")})
    out = cli._detect_os_egress_profile(run=r, which=_which())
    assert out["state"] == "ACTIVE"
    assert any("no allow-list" in e for e in out["evidence"]), "IPAddressDeny=any with no allow is enforcement — but say it"


def test_a_unit_that_declares_but_is_not_active_is_NOT_APPLIED(cli):
    # configured != active: PRIVACY.md's VERIFIED/CONFIGURED distinction,
    # applied to the firewall. A unit file nobody started blocks nothing.
    r = _run({
        "systemctl show": (1, ""),
        "systemctl cat": (0, "[Service]\nIPAddressDeny=any\n"),
    })
    out = cli._detect_os_egress_profile(run=r, which=_which())
    assert out["state"] == "NOT APPLIED"
    assert any("not active" in e for e in out["evidence"])


def test_nftables_output_drop_is_active(cli):
    ruleset = "table inet filter { chain output { type filter hook output priority 0; policy drop; } }"
    r = _run({"systemctl show": (1, ""), "systemctl cat": (1, ""),
              "nft list": (0, ruleset)})
    out = cli._detect_os_egress_profile(run=r, which=_which("nft"))
    assert out["state"] == "ACTIVE"
    assert out["layer"] == "nftables"


def test_nftables_unreadable_is_UNKNOWN_and_names_the_tool(cli):
    # Needs root — we could not confirm, so we must NOT report layer
    # "none": that would read as "no enforcement exists", which
    # UNKNOWN does not establish.
    r = _run({"systemctl show": (1, ""), "systemctl cat": (1, ""),
              "nft list": (1, "Operation not permitted")})
    out = cli._detect_os_egress_profile(run=r, which=_which("nft"))
    assert out["state"] == "UNKNOWN"
    assert out["layer"] == "nftables", "name the tool we reached, not none"
    assert any("unreadable" in e for e in out["evidence"])


def test_iptables_output_policy_drop_is_active(cli):
    r = _run({"systemctl show": (1, ""), "systemctl cat": (1, ""),
              "iptables -S": (0, "-P OUTPUT DROP\n")})
    out = cli._detect_os_egress_profile(run=r, which=_which("iptables"))
    assert out["state"] == "ACTIVE"
    assert out["layer"] == "iptables"


def test_windows_rule_present_is_active(cli):
    r = _run({
        "systemctl show": (1, ""), "systemctl cat": (1, ""),
        "netsh advfirewall show allprofiles": (0, "Firewall Policy BlockInbound\nState ON"),
        "netsh advfirewall show rule": (0, "Rule Name: HIVV\nEnabled: Yes"),
    })
    out = cli._detect_os_egress_profile(run=r, which=_which("netsh"))
    assert out["state"] == "ACTIVE"
    assert out["layer"] == "windows"


def test_windows_firewall_on_but_no_rule_is_NOT_APPLIED(cli):
    r = _run({
        "systemctl show": (1, ""), "systemctl cat": (1, ""),
        "netsh advfirewall show allprofiles": (0, "State ON"),
        "netsh advfirewall show rule": (0, "No rules match the specified criteria."),
    })
    out = cli._detect_os_egress_profile(run=r, which=_which("netsh"))
    assert out["state"] == "NOT APPLIED"


def test_macos_is_UNKNOWN_not_a_guess(cli):
    # The macOS application firewall is INBOUND by default; outbound
    # filtering is a separate path. Claiming ACTIVE would be a lie and
    # claiming NOT APPLIED would understate what we cannot see.
    r = _run({
        "systemctl show": (1, ""), "systemctl cat": (1, ""),
        "socketfilterfw --getglobalstate": (0, "Firewall is enabled. (State = 1)"),
    })
    out = cli._detect_os_egress_profile(run=r, which=_which("socketfilterfw"))
    assert out["state"] == "UNKNOWN"
    assert out["layer"] == "macos"


def test_no_tooling_at_all_is_honestly_unknown(cli):
    r = _run({})
    out = cli._detect_os_egress_profile(run=r, which=lambda _n: False)
    assert out["state"] == "UNKNOWN"
    assert out["layer"] == "none"
    assert any("no systemd unit" in e for e in out["evidence"])

# ── 2: the ADVISORY must never join the score ────────────────────────────

def test_layer2_is_reported_after_the_verdict_never_scored(cli):
    """The design law: PRIVACY.md 9.5 says the OS profile is the
    administrator's decision, not ours.

    If Layer 2 joined `results`, verify-privacy would FAIL on every default
    install — for a choice we explicitly do not make — and the next operator
    would learn that this command always fails and stop reading it. A check
    that cries wolf is worse than no check.

    Pinned as source shape (the call site is after RESULT, and nothing
    appends it to results) because the honest behavioural proof would need a
    live gateway + a firewall, which is the A6.7 harness's job, not this
    unit test."""
    import inspect
    src = inspect.getsource(cli.cmd_company)

    assert "_detect_os_egress_profile()" in src, "verify-privacy must report the OS profile (P8: points at the unit)"

    call_at = src.index("_detect_os_egress_profile()")
    verdict_at = src.index("RESULT:")
    assert call_at > verdict_at, (
        "Layer 2 must be reported AFTER the verdict - before it, it "
        "would read as part of the score")

    # nothing may append the advisory to the scored list (a dead assertion
    # that always passes was here before - removed: it asserted nothing)
    for line in src.splitlines():
        if "results.append" in line:
            assert "_os2" not in line and "os_egress" not in line, (
                "the advisory must never be appended to results: " + line.strip())


def test_the_advisory_names_where_to_fix_it_when_not_applied(cli):
    """A NOT APPLIED result that does not say how to apply it is a
    complaint, not a finding."""
    import inspect
    src = inspect.getsource(cli.cmd_company)
    assert "PRIVACY.md section 7" in src, "the advisory must point at the recipe when the profile is absent"


def test_evidence_never_claims_enforcement_it_could_not_read(cli):
    """UNKNOWN must not be rendered as NONE — "no enforcement exists" is
    a stronger claim than "we could not read the ruleset without root".
    """
    r = _run({
        "systemctl show": (1, ""), "systemctl cat": (1, ""),
        "nft list": (1, "Operation not permitted"),
        "iptables -S": (1, "Operation not permitted"),
    })
    out = cli._detect_os_egress_profile(run=r, which=_which("nft", "iptables"))
    assert out["state"] == "UNKNOWN"
    assert out["layer"] != "none", "two tools were reached — layer must name one, not claim none"
