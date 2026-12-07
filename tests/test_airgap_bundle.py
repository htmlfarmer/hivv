"""tests/test_airgap_bundle.py — I3/A1.14: the air-gap bundle installs
with ZERO network, proven the only way that counts.

THE PROMISE
-----------
companies/AGENTS.md tells a company to carry a tarball onto an isolated
network and run "install-hivv.sh --bundle". That promise was unbacked:
the manual tar in the guide EXCLUDED node_modules, so the install reached
for npm (and npm ci DELETES an existing tree before fetching — destroying
offline installs). This test proves the real path:

  1. build a bundle the way CI does (vendored node_modules with npm's
     own .package-lock.json marker);
  2. run the REAL installer under unshare -rn — a fresh network
     namespace with only loopback brought up — into a temp prefix;
  3. assert exit 0 (the installer's FAILED==0 contract: gateway booted,
     privacy posture VERIFIED, and its own "OUTBOUND to api.openai.com
     actually fails" check passed BECAUSE there is no network);
  4. assert npm was SKIPPED (the vendored marker) and the vendored tree
     still exists afterwards (npm ci would have deleted it).

Every network need — npm, apt, the hub, cloud AI — fails in the
namespace, so a green run IS the zero-egress proof.

Skips honestly where the harness is unavailable: no unshare (macOS) or
no passwordless sudo (the installer writes /etc/hivv, which a non-root
runner cannot).

Run:  python3 -m pytest tests/test_airgap_bundle.py -q
"""

from __future__ import annotations

import os
import shutil
import subprocess
from pathlib import Path

import pytest

REPO = Path(__file__).resolve().parents[1]
INSTALLER = REPO / "public_html" / "companies" / "install-hivv.sh"


def _unshare_works() -> bool:
    if not shutil.which("unshare"):
        return False
    try:
        return subprocess.run(
            ["unshare", "-rn", "true"], capture_output=True, timeout=10
        ).returncode == 0
    except Exception:  # noqa: BLE001 — any failure means "not available"
        return False


pytestmark = pytest.mark.skipif(
    not _unshare_works(),
    reason="needs unshare -rn (user namespaces) — Linux has it, macOS does not",
)


def test_bundle_installs_with_zero_network(tmp_path: Path):
    # -- 1. the bundle, built the way CI builds it --
    stage = tmp_path / "stage" / "hivv-company-test"
    stage.mkdir(parents=True)
    # The WHOLE app, the way the CI workflow builds it — an earlier
    # version copied only package.json + node_modules and the gateway
    # then died on a missing server.js (masked for a while by the
    # installer's repo-checkout fallback, which bypassed the bundle
    # entirely — found live). system cp, NOT shutil: Python's copy over
    # a 177MB node_modules is minutes; cp -a is seconds.
    for part in ("api", "public_html", "scripts", "docs"):
        subprocess.run(["cp", "-a", str(REPO / part), str(stage / part)],
                       check=True)
    for f in ("setup.sh", "README.md", "AGENTS.md", "LICENSE"):
        shutil.copy(REPO / f, stage / f)
    assert (stage / "api" / "node_modules" /
            ".package-lock.json").exists(), "vendored marker missing in build"

    bundle = tmp_path / "hivv-company-test.tar.gz"
    subprocess.run(
        ["tar", "-czf", str(bundle), "-C", str(tmp_path / "stage"),
         "hivv-company-test"],
        check=True,
    )
    # the layout --bundle expects: strip-components=1 lands api/ at the root
    listing = subprocess.run(["tar", "-tzf", str(bundle)],
                             capture_output=True, text=True, check=True).stdout
    assert "hivv-company-test/api/package.json" in listing
    assert "hivv-company-test/api/node_modules/.package-lock.json" in listing

    # -- 2. the REAL installer, in a network namespace --
    prefix = tmp_path / "app"
    data = tmp_path / "data"
    etc = tmp_path / "etc"
    # NO sudo: --etc-dir points the privacy contract at the temp dir (the
    # flag exists because the no-sudo path the installer itself advertises
    # used to die at /etc/hivv). bash -c: $0..$4 carry the paths.
    # lo must be UP for the gateway to bind 127.0.0.1; the gateway is then
    # killed by its OWN unique path before the namespace dies, so nothing
    # leaks into the runner.
    script = (
        "ip link set lo up && "
        'bash "$0" --bundle "$1" --prefix "$2" --data-dir "$3" '
        '--etc-dir "$4" --yes --no-db --no-service; rc=$?; '
        # Kill OUR gateway by cwd, not by cmdline pattern: the START line
        # backgrounded a chain that inherited stdout, and node's argv is
        # just "node server.js" — a pkill -f never matched it, the chain
        # lived on, and Python waited for a pipe EOF that never came
        # (found live: install green, test timed out). cwd is precise because
        # other gateways on this box run from other cwds — BUT the layout is
        # prefix/app/api, not prefix/api, so the match must be by suffix
        # (see below): asserting equality here is what made this a no-op.
        # REPEAT: one pass races the START line's backgrounded chain — the
        # installer returns, we kill what exists, and node execs a moment
        # later and lives on (found live: 38 orphaned gateways holding 2.2 GB
        # after ~2h of suite runs, PPID=1, each one a full gateway). Loop
        # until two clean passes, so a late starter still dies.
        # WAIT FIRST: without this the first pass finds nothing (node has
        # not exec'd yet), n=0 breaks, and the leak survives — the exact bug.
        'sleep 1; '
        'for i in 1 2 3 4 5 6; do '
        'n=0; '
        'for p in /proc/[0-9]*; do '
        # MATCH BY SUFFIX, NOT EQUALITY. The old test compared cwd against
        # "$2/api", but the installer lays the app out at "$2/app/api" - so
        # the comparison never matched, the loop was a NO-OP, and every run
        # leaked a full gateway plus the installer waiting on it (found live:
        # 102 orphaned gateways, 95 hung installers, and a suite that timed
        # out, because this cleanup only ever ran AFTER an installer that
        # never exited). "$2"/*/api also matches a deeper layout, so
        # re-prefixing the installer cannot silently re-break it.
        'cwd="$(readlink "$p/cwd" 2>/dev/null)"; '
        'case "$cwd" in "$2"/api|"$2"/*/api) '
        'kill "${p##*/}" 2>/dev/null; n=1;; esac; done; '
        '[ "$n" = 0 ] && break; '
        'sleep 0.5; done; '
        "exit $rc"
    )
    # stdout/stderr -> FILES, never pipes: the installer's START line
    # backgrounded chain inherits the fds, and subprocess with pipes waits
    # for EOF — which the chain never gives (found live: install green in
    # <60s, test timed out at 420s waiting for a pipe nobody closed).
    # A file target makes Python wait for PROCESS exit only.
    log = tmp_path / "install.log"
    with open(log, "w") as lf:
        p = subprocess.run(
            ["unshare", "-rn", "bash", "-c", script,
             str(INSTALLER), str(bundle), str(prefix), str(data), str(etc)],
            stdout=lf, stderr=subprocess.STDOUT, timeout=420, cwd=str(REPO),
            env={k: v for k, v in os.environ.items()
                 if not k.startswith("HIVV_")},
        )
    out = log.read_text(errors="replace")

    # -- 3. the verdicts --
    assert p.returncode == 0, f"install failed offline:\n{out[-3000:]}"
    assert "SUCCESS" in out, out[-2000:]
    # npm must have been SKIPPED — vendored marker honoured
    assert "vendored in the bundle — skipping npm" in out, (
        "npm ran over a vendored tree — offline install broken:\n" + out[-2000:]
    )
    # …and the vendored tree SURVIVED (npm ci deletes it before fetching)
    assert (prefix / "app" / "api" / "node_modules" /
            ".package-lock.json").exists(), "vendored node_modules was destroyed"
    # the installer's own offline proof: its OUTBOUND check passed because
    # the namespace has no route out
    assert "OUTBOUND to api.openai.com actually fails" in out
