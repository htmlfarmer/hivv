#!/usr/bin/env python3
"""Private-install harness (HIVV_PRIVATE_PLAN.md T2).

WHAT THIS PROVES
────────────────
A gateway started with HIVV_PRIVATE=1 (company mode) is actually private
on the user's own machine:

  1. it NEVER dials the hub — a counting fake hub on loopback receives
     ZERO connections while full synthetic traffic runs (the egress guard
     allows loopback by design, so the count is the real assertion:
     defense-in-depth = isHiveAllowed()=false must do the not-dialing),
  2. it binds loopback-only (a non-loopback bind without a token refuses
     to start; with loopback default, the LAN IP is unreachable),
  3. bearer auth works: no token 401 · wrong token 401 · right token
     passes (model errors like 503-no-model are FINE — auth passed),
  4. hive doors answer 404 {"error":"disabled_in_private_mode"},
  5. kept doors answer (static 200, health 200 tokenless),
  6. file perms: data dir 0700, egress-blocked.log 0600,
  7. no secret appears in the server log,
  8. the egress guard self-test blocks a public host.

Modeled on tests/local_install/test_local_install.py (same script shape:
main() + check(), run directly by CI, not collected as pytest tests).

Run:
    python3 tests/private_install/test_private_install.py
    python3 tests/private_install/test_private_install.py --keep
    python3 tests/private_install/test_private_install.py --skip-install
"""

from __future__ import annotations

import argparse
import json
import os
import pathlib
import shutil
import socket
import subprocess
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.request

ROOT = pathlib.Path(__file__).resolve().parents[2]
API_DIR = ROOT / "api"

FAILURES: list[str] = []


def check(name: str, ok: bool, detail: str = "") -> bool:
    mark = "PASS" if ok else "FAIL"
    line = f"  [{mark}] {name}"
    if detail and not ok:
        line += f" — {detail}"
    if not ok:
        line += f" — {detail}" if detail else ""
        FAILURES.append(name)
    print(line, flush=True)
    return ok


def free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def http_status(url: str, *, data: bytes | None = None, headers: dict | None = None,
                timeout: float = 5.0) -> tuple[int, str]:
    req = urllib.request.Request(url, data=data, headers=headers or {},
                                 method="POST" if data is not None else "GET")
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            return r.status, r.read().decode("utf-8", "replace")
    except urllib.error.HTTPError as e:
        return e.code, e.read().decode("utf-8", "replace")
    except Exception as e:  # noqa: BLE001 — any failure is a failed probe
        return 0, str(e)


def wait_health(port: int, proc: subprocess.Popen, deadline: float = 40.0) -> tuple[bool, str]:
    end = time.time() + deadline
    while time.time() < end:
        if proc.poll() is not None:
            return False, f"gateway exited early (rc={proc.returncode})"
        code, body = http_status(f"http://127.0.0.1:{port}/api/health", timeout=2)
        if code == 200:
            return True, body
        time.sleep(0.5)
    return False, "health never answered within deadline"


class FakeHub:
    """A loopback TCP sink that COUNTS every connection it receives.

    The egress guard ALLOWS loopback (the company LAN must be reachable),
    so blocking is not what proves privacy here — the ABSENCE of
    connections is. If any code path dials HIVV_HIVE_URL, the count moves.
    """

    def __init__(self) -> None:
        self.count = 0
        self._srv = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        self._srv.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        self._srv.bind(("127.0.0.1", 0))
        self._srv.listen(16)
        self._srv.settimeout(0.5)
        self.port = self._srv.getsockname()[1]
        self._stop = False
        self._t = threading.Thread(target=self._loop, daemon=True)
        self._t.start()

    def _loop(self) -> None:
        while not self._stop:
            try:
                conn, _ = self._srv.accept()
            except socket.timeout:
                continue
            except OSError:
                break
            self.count += 1
            try:
                conn.close()
            except OSError:
                pass

    def stop(self) -> None:
        self._stop = True
        try:
            self._srv.close()
        except OSError:
            pass
        self._t.join(timeout=2)


def non_loopback_ip() -> str | None:
    """This box's LAN IP, or None if it has none (check is then skipped)."""
    try:
        out = subprocess.run(
            ["hostname", "-I"], capture_output=True, text=True, timeout=5
        ).stdout.split()
        for ip in out:
            if not ip.startswith("127.") and ":" not in ip:
                return ip
    except Exception:  # noqa: BLE001
        pass
    return None


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--port", type=int, default=0)
    ap.add_argument("--keep", action="store_true", help="leave the server running")
    ap.add_argument("--skip-install", action="store_true", help="assume node_modules exists")
    args = ap.parse_args()

    port = args.port or free_port()
    data_dir = pathlib.Path(tempfile.mkdtemp(prefix="hivv-private-test-"))
    log_path = data_dir / "server.log"
    token = os.urandom(32).hex()

    print("\n== HIVV private-install test ==")
    print(f"  repo      : {ROOT}")
    print(f"  data dir  : {data_dir}")
    print(f"  port      : {port}")

    print("\n== 1. prerequisites ==")
    if not shutil.which("node"):
        check("node is installed", False, "install Node.js 18+")
        return 1
    node_ver = subprocess.run(["node", "--version"], capture_output=True,
                              text=True).stdout.strip()
    major = int(node_ver.lstrip("v").split(".")[0]) if node_ver else 0
    check(f"node is 18+ ({node_ver})", major >= 18)

    if args.skip_install:
        check("node_modules present (skipped install)", (API_DIR / "node_modules").exists())
    else:
        npm = subprocess.run(["npm", "install", "--silent", "--no-audit", "--no-fund"],
                             cwd=API_DIR, capture_output=True, text=True)
        check("npm install succeeded", npm.returncode == 0, npm.stderr[-400:])

    print("\n== 2. the bind gate (must refuse LAN without a token) ==")
    refuse = subprocess.run(
        ["node", "server.js"],
        cwd=API_DIR,
        env={**os.environ, "HIVV_PRIVATE": "1", "HIVV_BIND": "0.0.0.0",
             "HIVV_DATA_DIR": str(data_dir), "PORT": str(port)},
        capture_output=True, text=True, timeout=60,
    )
    check("LAN bind without token exits non-zero", refuse.returncode != 0,
          f"rc={refuse.returncode}")
    check("refusal names the fix (HIVV_ADMIN_TOKEN)",
          "HIVV_ADMIN_TOKEN" in (refuse.stdout + refuse.stderr),
          (refuse.stdout + refuse.stderr)[-300:])

    print("\n== 3. start the fake hub + the private gateway ==")
    hub = FakeHub()
    env = dict(os.environ)
    env.update({
        "HIVV_PRIVATE": "1",
        "HIVV_MODE": "local",
        "HIVV_DB_REQUIRED": "0",
        "HIVV_DATA_DIR": str(data_dir),
        "HIVV_PORT": str(port),
        "HIVV_HIVE_JOIN": "1",          # even a FORCED join must be refused
        "HIVV_HIVE_URL": f"http://127.0.0.1:{hub.port}",  # counting sink
        "HIVV_ADMIN_TOKEN": token,
        "HIVV_NODES_FILE": str(data_dir / "nodes.json"),
        "NODE_ENV": "production",
    })
    for k in ("DB_HOST", "DB_NAME", "DB_USER", "HIVV_DB_PASSWORD", "DB_PASSWORD"):
        env.pop(k, None)

    log_f = open(log_path, "wb")
    proc = subprocess.Popen(["node", "server.js"], cwd=API_DIR, env=env,
                            stdout=log_f, stderr=subprocess.STDOUT)
    healthy, detail = wait_health(port, proc)
    if not check("gateway became healthy in private mode", healthy, detail):
        log_f.flush()
        print(log_path.read_text(errors="replace")[-2000:])
        proc.terminate()
        hub.stop()
        return 1

    base = f"http://127.0.0.1:{port}"
    auth = {"Authorization": f"Bearer {token}"}
    try:
        print("\n== 4. bind is loopback-only ==")
        lan = non_loopback_ip()
        if lan:
            code, _ = http_status(f"http://{lan}:{port}/api/health", timeout=3)
            check(f"LAN IP {lan} is unreachable", code == 0, f"got HTTP {code}")
        else:
            print("  [SKIP] no non-loopback address on this box")

        print("\n== 5. health answers WITHOUT a token (verify works pre-token) ==")
        code, body = http_status(f"{base}/api/health")
        check("GET /api/health == 200 tokenless", code == 200, f"got {code}")
        check("health body parses", body.strip().startswith("{"), body[:120])

        print("\n== 6. hive doors 404 (fail-closed partition) ==")
        for path in ("/api/relay/jobs", "/api/hive/leaderboard", "/api/keys/donate",
                     "/api/nodes/register", "/api/ip-info", "/api/free/providers",
                     "/veil/space-hook", "/api/agents"):
            code, body = http_status(base + path)
            ok = code == 404 and "disabled_in_private_mode" in body
            check(f"404 {path}", ok, f"got {code}: {body[:80]}")
        # /mcp is KEPT by decision (A4.7, PRIVATE_KEEP) — MCP and A2A stay
        # mounted in private mode. Listing it as dropped while keeping the
        # door would be "a partition that lies about itself", which is the
        # exact wording of the comment in private-mode.js. Assert the
        # DECISION instead: a GET reaches the transport, which answers 405
        # (GET not allowed) — a mounted door refusing a method, not a
        # dropped one.
        code, body = http_status(base + "/mcp")
        check("kept: /mcp answers instead of 404 (A4.7)",
              code != 404 and "disabled_in_private_mode" not in body,
              f"got {code}: {body[:80]}")

        print("\n== 7. kept doors still work ==")
        code, _ = http_status(f"{base}/")
        check("static / serves (200)", code == 200, f"got {code}")
        code, _ = http_status(f"{base}/docs")
        check("static /docs serves (200)", code == 200, f"got {code}")

        print("\n== 8. bearer auth matrix on a data door ==")
        body = json.dumps({"model": "x", "messages": []}).encode()
        ctype = {"Content-Type": "application/json"}
        code, _ = http_status(f"{base}/v1/chat/completions", data=body, headers=ctype)
        check("no token -> 401", code == 401, f"got {code}")
        code, _ = http_status(f"{base}/v1/chat/completions", data=body,
                              headers={**ctype, "Authorization": "Bearer wrong"})
        check("wrong token -> 401", code == 401, f"got {code}")
        code, _ = http_status(f"{base}/v1/chat/completions", data=body,
                              headers={**ctype, **auth})
        check("right token PASSES auth (any non-401)",
              code not in (401, 403), f"got {code}")
        code, _ = http_status(f"{base}/v1/models", headers=auth)
        check("GET /v1/models with token passes auth",
              code not in (401, 403), f"got {code}")

        print("\n== 9. ZERO connections to the hub (forced HIVV_HIVE_JOIN=1) ==")
        # run a little more traffic, then give any async dialer time to fire
        for path in ("/api/health", "/docs", "/api/relay/jobs"):
            http_status(base + path, headers=auth, timeout=3)
        time.sleep(3)
        check("fake hub received ZERO connections", hub.count == 0,
              f"hub.count={hub.count}")

        print("\n== 10. egress guard self-test (public host must be blocked) ==")
        guard = subprocess.run(
            ["node", "-e", """
require('./lib/egress-guard').install();
fetch('http://203.0.113.7/')
  .then(() => console.log('NOT_BLOCKED'))
  .catch(e => console.log(e.name === 'EgressBlockedError' ? 'BLOCKED' : 'OTHER:' + e.message));
"""],
            cwd=API_DIR, env=env, capture_output=True, text=True, timeout=30,
        )
        check("fetch to a public IP is blocked", "BLOCKED" in guard.stdout,
              guard.stdout.strip() + guard.stderr[-200:])

        print("\n== 11. file permissions + no secrets in logs ==")
        dmode = oct(data_dir.stat().st_mode & 0o777)
        check("data dir is 0700", dmode == "0o700", dmode)
        egress_log = data_dir / "logs" / "egress-blocked.log"
        check("egress-blocked.log exists (self-test logged a block)",
              egress_log.exists())
        if egress_log.exists():
            lmode = oct(egress_log.stat().st_mode & 0o777)
            check("egress-blocked.log is 0600", lmode == "0o600", lmode)
        log_text = log_path.read_text(errors="replace")
        check("admin token never appears in the server log", token not in log_text)
        check("server log has no [AUTH] warning spam", "[AUTH]" not in log_text,
              "\n".join(l for l in log_text.splitlines() if "[AUTH]" in l)[:300])

        # A6.7 — the CLI's own acceptance command. It exits 1 on any FAIL
        # (SystemExit in cmd_company), so the return code IS the verdict.
        # WITHOUT this the command existed and nothing in CI ever ran it.
        #
        # The gateway above carries HIVV_HIVE_JOIN=1 ON PURPOSE (the forced-
        # join refusal) — its posture is therefore FAILED, and verify-privacy
        # would RIGHTFULLY report that. The acceptance run gets its own CLEAN
        # company spawn: same env minus the forced join, its own port and
        # data dir WITH an env file (the file check reads
        # $HIVV_DATA_DIR/hivv.env — the path setup-local.sh writes).
        print("\n== 11b. verify-privacy (the CLI acceptance command) ==")
        port2 = free_port()
        data_dir2 = pathlib.Path(tempfile.mkdtemp(prefix="hivv-verify-"))
        env_file2 = data_dir2 / "hivv.env"
        env_file2.write_text(
            "HIVV_EDITION=company\nHIVV_PRIVACY_MODE=strict\nHIVV_MODE=local\n"
            "HIVV_DB_REQUIRED=0\nHIVV_BIND_HOST=127.0.0.1\n")
        os.chmod(env_file2, 0o600)
        env2 = dict(env)                      # the company spawn's env…
        env2.pop("HIVV_HIVE_JOIN", None)       # …minus the forced join
        env2["HIVV_DATA_DIR"] = str(data_dir2)
        env2["HIVV_PORT"] = str(port2)
        log2_f = open(data_dir2 / "server.log", "wb")
        proc2 = subprocess.Popen(["node", "server.js"], cwd=API_DIR, env=env2,
                                 stdout=log2_f, stderr=subprocess.STDOUT)
        try:
            healthy2, detail2 = wait_health(port2, proc2)
            if check("clean company gateway (for the CLI) became healthy",
                     healthy2, detail2):
                venv = dict(os.environ)
                venv["HIVV_GATEWAY_URL"] = f"http://127.0.0.1:{port2}"
                venv["HIVV_DATA_DIR"] = str(data_dir2)
                v = subprocess.run(
                    [sys.executable, str(ROOT / "public_html" / "hivv-cli.py"),
                     "company", "verify-privacy"],
                    capture_output=True, text=True, timeout=180, env=venv)
                check("hivv company verify-privacy PASSes against a clean company gateway",
                      v.returncode == 0,
                      f"rc={v.returncode}\n" + (v.stdout + v.stderr)[-1500:])
                # P8/A0.10: the Layer-2 OS line must be REPORTED (advisory —
                # present or absent, it never changes the verdict above).
                check("verify-privacy reports the Layer 2 OS egress line",
                      "Layer 2 (OS egress profile)" in (v.stdout + v.stderr),
                      (v.stdout + v.stderr)[-800:])
        finally:
            proc2.terminate()
            try:
                proc2.wait(timeout=10)
            except subprocess.TimeoutExpired:
                proc2.kill()
            log2_f.close()

        print("\n== 12. idle: hub still untouched ==")
        time.sleep(2)
        check("fake hub STILL at zero connections", hub.count == 0,
              f"hub.count={hub.count}")
    finally:
        log_f.flush()
        if args.keep:
            print(f"\n(kept running: pid {proc.pid}, port {port}, hub {hub.port})")
        else:
            proc.terminate()
            try:
                proc.wait(timeout=10)
            except subprocess.TimeoutExpired:
                proc.kill()
        hub.stop()

    print("\n== RESULT ==")
    if FAILURES:
        print(f"  {len(FAILURES)} FAILED:")
        for f in FAILURES:
            print(f"    - {f}")
        return 1
    print("  all checks passed — private install verified")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
