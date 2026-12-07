#!/usr/bin/env bash
# scripts/no-egress-check.sh — T3 (HIVV_PRIVATE_PLAN.md): the no-network proof.
#
# THE CLAIM THIS PROVES
# ─────────────────────
# A private (company) gateway, run inside a network namespace with NO
# network at all, must:
#   1. START and stay healthy (it is offline-capable by construction),
#   2. serve synthetic traffic (static, health, bearer matrix, dropped
#      doors 404, kept doors answering),
#   3. NEVER attempt egress — egress-blocked.log must not exist or be
#      empty. The guard would block and LOG any attempt; P2/P5's
#      acceptance is that nothing even tries (the [GEO] startup lookup
#      was the last offender, guarded in router.js — plan C9).
#
# WHY unshare: the kernel is the backstop (plan P8's philosophy) — a
# monkey-patch gap cannot leak bytes that the namespace cannot send.
#
# Usage:
#   scripts/no-egress-check.sh [idle_seconds]     # default 90
# Env:
#   NO_EGRESS_NO_UNSHARE=1  run WITHOUT the namespace (weaker; for boxes
#                           where unshare is unavailable — prints a warning)
set -euo pipefail

IDLE="${1:-90}"
REPO="$(cd "$(dirname "$0")/.." && pwd)"

# ── re-exec inside a fresh network namespace (loopback only) ────────────────
if [ "${NO_EGRESS_IN_NS:-0}" != "1" ] && [ "${NO_EGRESS_NO_UNSHARE:-0}" != "1" ]; then
    if unshare -rn true 2>/dev/null; then
        echo "[no-egress] re-exec under: unshare -rn (unprivileged namespace)"
        exec env NO_EGRESS_IN_NS=1 unshare -rn bash "$0" "$IDLE"
    elif command -v sudo >/dev/null 2>&1 && sudo -n unshare -n true 2>/dev/null; then
        echo "[no-egress] re-exec under: sudo -n unshare -n (privileged namespace)"
        # PATH must be passed explicitly: sudo's secure_path would drop the
        # runner's setup-node directory and `node` would vanish as root.
        exec sudo -n env PATH="$PATH" HOME="$HOME" NO_EGRESS_IN_NS=1 \
            SUDO_UID="$(id -u)" unshare -n bash "$0" "$IDLE"
    else
        echo "[no-egress] WARNING: unshare unavailable — running WITHOUT a namespace (weaker proof)" >&2
    fi
fi

# ── inside the namespace: loopback must be up or nothing can even bind ─────
if [ "${NO_EGRESS_IN_NS:-0}" = "1" ]; then
    ip link set lo up 2>/dev/null || true
    # prove the namespace: a public IP must be unreachable at the kernel level
    if timeout 3 bash -c 'exec 3<>/dev/tcp/203.0.113.7/80' 2>/dev/null; then
        echo "[no-egress] FAIL: namespace has outbound connectivity — unshare did not isolate" >&2
        exit 1
    fi
    echo "[no-egress] namespace verified: kernel refuses outbound connections"
fi

TMP="$(mktemp -d /tmp/hivv-noegress.XXXXXX)"
PORT="${NO_EGRESS_PORT:-$(node -e 'const s=require("net").createServer();s.listen(0,"127.0.0.1",()=>{console.log(s.address().port);s.close()})')}"
TOKEN="$(node -e 'console.log(require("crypto").randomBytes(32).toString("hex"))')"
LOG="$TMP/gw.log"
EGRESS_LOG="$TMP/logs/egress-blocked.log"
FAIL=0

say()  { printf '%s\n' "$*"; }
pass() { printf '  [PASS] %s\n' "$*"; }
fail() { printf '  [FAIL] %s\n' "$*"; FAIL=1; }

say "== no-egress check (T3) =="
say "  repo:     $REPO"
say "  data dir: $TMP"
say "  port:     $PORT"
say "  idle:     ${IDLE}s"

# ── start the private gateway (no DB, no hive, forced join flag set to prove
#    even a FORCED join does not dial) ──────────────────────────────────────
cd "$REPO/api"
# A7.3: STRICT, not merely private. The network namespace already removes
# the internet; this removes the permissive posture too, so the run proves
# a strict gateway starts and serves with no network at all (the air-gapped
# shape). HIVV_HIVE_JOIN=1 stays ON PURPOSE — privacy-mode reports that as a
# contradiction in the posture while the box still serves, which is exactly
# the accidental-override case L3 exists to catch.
env HIVV_PRIVATE=1 HIVV_EDITION=company HIVV_PRIVACY_MODE=strict \
    HIVV_MODE=local HIVV_DB_REQUIRED=0 HIVV_DATA_DIR="$TMP" \
    HIVV_HIVE_JOIN=1 HIVV_HIVE_URL="http://127.0.0.1:9" \
    HIVV_ADMIN_TOKEN="$TOKEN" HIVV_NODES_FILE="$TMP/nodes.json" \
    HIVV_PORT="$PORT" PORT="$PORT" NODE_ENV=production \
    node server.js >"$LOG" 2>&1 &
GW=$!
trap 'kill $GW 2>/dev/null || true' EXIT

# ── wait for health ────────────────────────────────────────────────────────
HEALTHY=0
for _ in $(seq 1 60); do
    if curl -fsS --max-time 2 "http://127.0.0.1:$PORT/api/health" >/dev/null 2>&1; then
        HEALTHY=1; break
    fi
    if ! kill -0 $GW 2>/dev/null; then break; fi
    sleep 0.5
done
if [ "$HEALTHY" = "1" ]; then
    pass "gateway healthy with NO network"
else
    fail "gateway never became healthy without a network"
    tail -20 "$LOG" || true
    exit 1
fi

# ── synthetic traffic ──────────────────────────────────────────────────────
say "== synthetic traffic =="
CODE=$(curl -sS -o /dev/null -w '%{http_code}' --max-time 5 "http://127.0.0.1:$PORT/api/health")
[ "$CODE" = "200" ] && pass "GET /api/health -> 200 (tokenless)" || fail "health -> $CODE"

CODE=$(curl -sS -o /dev/null -w '%{http_code}' --max-time 5 "http://127.0.0.1:$PORT/")
[ "$CODE" = "200" ] && pass "GET / -> 200 (static)" || fail "static / -> $CODE"

CODE=$(curl -sS -o /dev/null -w '%{http_code}' --max-time 5 "http://127.0.0.1:$PORT/docs")
[ "$CODE" = "200" ] && pass "GET /docs -> 200 (sendFile)" || fail "/docs -> $CODE"

CODE=$(curl -sS -o /dev/null -w '%{http_code}' --max-time 5 -X POST \
    -H 'Content-Type: application/json' -d '{}' "http://127.0.0.1:$PORT/v1/chat/completions")
[ "$CODE" = "401" ] && pass "chat without token -> 401" || fail "chat no-token -> $CODE"

CODE=$(curl -sS -o /dev/null -w '%{http_code}' --max-time 8 -X POST \
    -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
    -d '{"model":"x","messages":[]}' "http://127.0.0.1:$PORT/v1/chat/completions")
case "$CODE" in 401|403) fail "chat with valid token -> $CODE (auth broken)";; *) pass "chat with valid token passes auth (-> $CODE)";; esac

# /mcp IS KEPT on a company install — A4.7 (2026-12-06, "the Q4 decision
# made from evidence": a local-only node needs MCP to be useful at all, and
# it carries its OWN auth + policy.gate + a loopback default bind). This
# list still asserted the DROPPED answer because it was written by 2ba6c01
# (2026-12-03), three days BEFORE that decision — so the no-egress gate has
# been red ever since on a route nobody meant to drop.
#
# Assert the decision instead of the stale one: a GET on a POST-only door
# answers 405, which is the "mounted" shape. If someone re-drops MCP this
# fails, and they change private-mode.js AND this line together — the
# decision never moves silently in one direction.
for p in /api/relay/jobs /api/keys/donate /api/nodes/register; do
    CODE=$(curl -sS -o /dev/null -w '%{http_code}' --max-time 5 "http://127.0.0.1:$PORT$p")
    [ "$CODE" = "404" ] && pass "dropped $p -> 404" || fail "$p -> $CODE (want 404)"
done
CODE=$(curl -sS -o /dev/null -w '%{http_code}' --max-time 5 "http://127.0.0.1:$PORT/mcp")
case "$CODE" in
    404) fail "/mcp -> 404: A4.7 KEEPS MCP on a company install — if that changed, change api/lib/private-mode.js too";;
    *)   pass "/mcp kept (A4.7) -> $CODE";;
esac

# "Not 404" is necessary but not sufficient: a door that is mounted but
# BROKEN also answers non-404. Prove it actually speaks the protocol — a real
# initialize must come back with jsonrpc. Two sessions reached this block
# independently (both fixing the same stale 2ba6c01 assertion); this is the
# stronger half of the claim, and the pin in tests/test_airgap_scripts.py
# asserts the probe exists, not the wording around it.
MCP_BODY=$(curl -sS --max-time 5 -X POST \
    -H 'Content-Type: application/json' \
    -H 'Accept: application/json, text/event-stream' \
    -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2024-11-05","capabilities":{},"clientInfo":{"name":"no-egress","version":"1"}}}' \
    "http://127.0.0.1:$PORT/mcp")
case "$MCP_BODY" in
    *jsonrpc*) pass "/mcp answers a real initialize (JSON-RPC)";;
    *)         fail "/mcp did not answer initialize: ${MCP_BODY:0:160}";;
esac

# ── idle: give any async dialer time to fire ───────────────────────────────
say "== idle ${IDLE}s (nothing may dial out) =="
sleep "$IDLE"

if [ "$FAIL" != "0" ]; then
    say "== RESULT: FAILED (traffic) =="
    exit 1
fi

# ── THE assertion: no egress was even ATTEMPTED ────────────────────────────
if [ -f "$EGRESS_LOG" ] && [ -s "$EGRESS_LOG" ]; then
    fail "egress-blocked.log is NOT empty — something tried to leave:"
    cat "$EGRESS_LOG"
    exit 1
fi
pass "egress-blocked.log absent/empty — nothing attempted egress"

# gateway must still be alive and healthy after the idle
CODE=$(curl -sS -o /dev/null -w '%{http_code}' --max-time 5 "http://127.0.0.1:$PORT/api/health")
[ "$CODE" = "200" ] && pass "still healthy after idle" || fail "post-idle health -> $CODE"

kill $GW 2>/dev/null || true
if [ "$FAIL" = "0" ]; then
    say "== RESULT: PASS — STRICT gateway needs no network and seeks none (A7.3) =="
    rm -rf "$TMP"
    exit 0
fi
say "== RESULT: FAILED =="
tail -30 "$LOG" || true
exit 1
