#!/usr/bin/env python3
"""Redis sessions — the REDIS_URL path, with local-first as the law.

D2 shipped a connectivity probe and deliberately did NOT migrate sessions.
This is the migration: an optional Redis layer between the in-memory cache
and PostgreSQL. Two properties are pinned:

  1. LOCAL-FIRST — REDIS_URL unset means every function is a no-op and the
     session flow is byte-identical to before the layer existed (proven
     behaviourally: the module is loaded in a subprocess with no env and
     exercised for real).
  2. FAIL-OPEN — Redis errors fall through to the next layer; a session
     store that can take logins down is worse than a slow one.

Run: python3 -m pytest tests/test_redis_sessions.py -q
"""

from __future__ import annotations

import json
import shutil
import subprocess
import sys
from pathlib import Path

REPO = Path(__file__).resolve().parents[1]


# ── 1. behaviour: no REDIS_URL → pure no-ops (the local-first law) ─────────

def test_without_redis_url_every_export_is_a_noop():
    script = """
const rs = require(%s);
(async () => {
  const active = await rs.init();
  if (active !== false) { console.log('FAIL: init activated without REDIS_URL'); process.exit(1); }
  await rs.setSession('tok', { userId: 7, username: 'u', role: 'user', createdAt: Date.now() }, 60000);
  const got = await rs.getSession('tok');
  if (got !== null) { console.log('FAIL: get returned ' + JSON.stringify(got)); process.exit(1); }
  await rs.delSession('tok', 7);
  await rs.purgeUser(7);
  const st = rs.status();
  if (st.state !== 'not_configured' || st.configured !== false) {
    console.log('FAIL: status ' + JSON.stringify(st)); process.exit(1);
  }
  console.log('noop-ok');
})();
""" % json.dumps(str(REPO / "api" / "lib" / "redis-sessions.js"))
    # Resolve node BEFORE scrubbing PATH. The scrub is the point (REDIS_URL
    # from this box must never leak into the assertion), but a scrubbed PATH
    # also hides the runner node — GitHub installs it under
    # /opt/hostedtoolcache, so invoking "node" by name raised
    # FileNotFoundError and this test failed on CI while passing on every
    # dev box. shutil.which reads THIS process env, so it still finds it.
    node = shutil.which("node") or "node"
    env = {"PATH": "/usr/bin:/bin", "HOME": "/tmp"}
    r = subprocess.run([node, "-e", script],
                       capture_output=True, text=True, timeout=60, env=env)
    # node, not python — the module is JS; env is scrubbed so REDIS_URL from
    # this box can never leak into the assertion.
    assert r.returncode == 0, r.stdout + r.stderr
    assert "noop-ok" in r.stdout, r.stdout + r.stderr


# ── 2. the wiring, pinned in source ────────────────────────────────────────

def test_server_layers_redis_between_memory_and_db():
    src = (REPO / "api" / "server.js").read_text(encoding="utf-8", errors="replace")
    # create: after the memory set, before the return
    create = src.split("async function createSession(")[1].split("async function getSession(")[0]
    assert "sessionCache.set(token" in create
    assert "redisSessions.setSession(token" in create
    assert create.index("sessionCache.set(token") < create.index("redisSessions.setSession(token")
    # read: redis BEFORE the DB query (memory -> redis -> postgres)
    get = src.split("async function getSession(")[1].split("async function cleanupExpiredDbSessions(")[0]
    assert "redisSessions.getSession(token)" in get
    assert get.index("redisSessions.getSession(token)") < get.index("pool.query"), (
        "redis must sit between the memory cache and PostgreSQL"
    )
    # and the DB remains the final fallback after the redis miss
    assert "SELECT s.*, u.username, u.role FROM sessions" in get


def test_purges_cover_both_new_doors():
    src = (REPO / "api" / "server.js").read_text(encoding="utf-8", errors="replace")
    logout = src.split("app.post('/api/auth/logout'")[1][:600]
    assert "redisSessions.delSession(token" in logout, "logout must clear the redis layer"
    reset = src.split("app.post('/api/auth/reset-password'")[1].split("app.post('/api/auth/recovery-code'")[0]
    assert "redisSessions.purgeUser(user.id)" in reset, (
        "a password reset must kill the redis sessions too — same law as the DB DELETE"
    )


def test_the_layer_is_fail_open_and_env_gated():
    mod = (REPO / "api" / "lib" / "redis-sessions.js").read_text(encoding="utf-8", errors="replace")
    # env gate: no REDIS_URL → init never even connects
    assert "if (!url) return false" in mod
    # every read/write swallows its errors (fail-open), never throws
    for fn in ("setSession", "getSession", "delSession", "purgeUser"):
        body = mod.split("async function " + fn + "(")[1].split("\n}")[0]
        assert "catch" in body, fn + " must swallow Redis errors (fail-open)"
    assert "return null;                     // fail-open" in mod or "fail-open" in mod
    # state flips to error on a client error so later calls fall through
    assert "state = 'error'" in mod


def test_redis_url_is_documented_for_operators():
    agents = (REPO / "AGENTS.md").read_text(encoding="utf-8", errors="replace")
    assert "REDIS_URL" in agents, "the env table must tell operators how to turn this on"
