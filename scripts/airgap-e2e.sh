#!/usr/bin/env bash
# scripts/airgap-e2e.sh — V1: the full air-gap LIFECYCLE (A8.5 / focus V1).
#
# WHAT no-egress-check.sh ALREADY PROVES
# ──────────────────────────────────────
# A strict private gateway STARTS, SERVES traffic, and never dials out.
#
# WHAT THIS ADDS — your DATA survives the whole cycle, still with zero egress:
#
#   boot -> write a memory -> stop -> backup -> restore into a CLEAN dir
#        -> boot on the restored dir -> read that memory back
#        -> assert the egress log was empty at every step
#
# WHY A NAMESPACE: the kernel is the backstop (plan P8's philosophy). Every
# step runs inside `unshare -rn`, so a restore that quietly reaches for a key
# server, a boot that phones home for a model list, or a backup that tries to
# dump off-box CANNOT succeed even if the code tries — and the egress guard's
# log is what records the attempt.
#
# THE LAST ASSERTION IS THE POINT. An archive that restores but loses your
# memories, or a restore that needs the network, is exactly what this run
# exists to catch.
#
# Usage:
#   scripts/airgap-e2e.sh              # full run
#   scripts/airgap-e2e.sh --keep       # leave the temp dirs for inspection
#
# Env:
#   AIRGAP_E2E_IDLE=15   seconds to idle after boot (give async dialers time)

set -u

REPO="$(cd "$(dirname "$0")/.." && pwd)"
IDLE="${AIRGAP_E2E_IDLE:-15}"
KEEP=0
[ "${1:-}" = "--keep" ] && KEEP=1

say()  { printf '%s\n' "$*"; }
pass() { printf '  [PASS] %s\n' "$*"; }
fail() { printf '  [FAIL] %s\n' "$*"; FAIL=1; }
FAIL=0

# ── namespace: re-exec unprivileged, then privileged, else weaker proof ─────
if [ "${AIRGAP_IN_NS:-0}" != "1" ]; then
    if unshare -rn true 2>/dev/null; then
        echo "[airgap] re-exec under: unshare -rn (unprivileged namespace)"
        exec env AIRGAP_IN_NS=1 unshare -rn bash "$0" "${1:-}"
    elif command -v sudo >/dev/null 2>&1 && sudo -n unshare -n true 2>/dev/null; then
        echo "[airgap] re-exec under: sudo -n unshare -n (privileged namespace)"
        exec sudo -n env PATH="$PATH" HOME="$HOME" AIRGAP_IN_NS=1 \
            SUDO_UID="$(id -u)" unshare -n bash "$0" "${1:-}"
    else
        echo "[airgap] WARNING: unshare unavailable — running WITHOUT a namespace (weaker proof)" >&2
    fi
fi

if [ "${AIRGAP_IN_NS:-0}" = "1" ]; then
    ip link set lo up 2>/dev/null || true
    if timeout 3 bash -c 'exec 3<>/dev/tcp/203.0.113.7/80' 2>/dev/null; then
        echo "[airgap] FAIL: namespace has outbound connectivity — unshare did not isolate" >&2
        exit 1
    fi
    echo "[airgap] namespace verified: kernel refuses outbound connections"
fi

TD="$(mktemp -d /tmp/hivv-airgap1.XXXXXX)"
TD2="$(mktemp -d /tmp/hivv-airgap2.XXXXXX)"
PORT="$(node -e 'const s=require("net").createServer();s.listen(0,"127.0.0.1",()=>{console.log(s.address().port);s.close()})')"
TOKEN="$(node -e 'console.log(require("crypto").randomBytes(32).toString("hex"))')"
GW=""
EGRESS1="$TD/logs/egress-blocked.log"
EGRESS2="$TD2/logs/egress-blocked.log"

cleanup() {
    [ -n "$GW" ] && kill "$GW" 2>/dev/null
    if [ "$KEEP" = "1" ]; then
        say "  (kept: $TD  and  $TD2)"
    else
        rm -rf "$TD" "$TD2" 2>/dev/null
    fi
}
trap cleanup EXIT

boot() {   # boot <datadir> <logfile>
    cd "$REPO/api" || exit 1
    env HIVV_PRIVATE=1 HIVV_EDITION=company HIVV_PRIVACY_MODE=strict \
        HIVV_MODE=local HIVV_DB_REQUIRED=0 HIVV_DATA_DIR="$1" \
        HIVV_HIVE_JOIN=0 HIVV_HIVE_URL="http://127.0.0.1:9" \
        HIVV_ADMIN_TOKEN="$TOKEN" HIVV_NODES_FILE="$1/nodes.json" \
        HIVV_PORT="$PORT" PORT="$PORT" NODE_ENV=production \
        node server.js >"$2" 2>&1 &
    GW=$!
    for _ in $(seq 1 60); do
        curl -fsS --max-time 2 "http://127.0.0.1:$PORT/api/health" >/dev/null 2>&1 && return 0
        kill -0 "$GW" 2>/dev/null || break
        sleep 0.5
    done
    return 1
}

stop() { [ -n "$GW" ] && kill "$GW" 2>/dev/null; wait "$GW" 2>/dev/null; GW=""; }

# Signed hivv_visitor cookie from the datadir's own session secret — the same
# identity a browser would carry. Sending it proves the memory belongs to a
# real principal rather than an anonymous write.
cookie_for() {
    node -e '
      const c=require("crypto"), fs=require("fs");
      const sec=fs.readFileSync(process.argv[1],"utf8").trim();
      const v="v_"+c.randomBytes(16).toString("hex");
      const h=c.createHmac("sha256",sec).update(v).digest("base64").replace(/=+$/,"");
      console.log("hivv_visitor="+encodeURIComponent("s:"+v+"."+h));
    ' "$1/.session-secret"
}

say "== air-gap E2E (V1 / A8.5) =="
say "  repo:   $REPO"
say "  phase 1: $TD"
say "  phase 2: $TD2"
say ""

# ── PHASE 1: boot, write a memory ──────────────────────────────────────────
say "== phase 1: boot + write a memory (no network) =="
if boot "$TD" "$TD/gw.log"; then
    pass "gateway healthy with NO network"
else
    fail "gateway never became healthy"
    tail -20 "$TD/gw.log" || true
    exit 1
fi

COOKIE="$(cookie_for "$TD")"
WRITE=$(curl -sS --max-time 8 -X POST "http://127.0.0.1:$PORT/api/memory/remember" \
    -H 'Content-Type: application/json' \
    -H "Authorization: Bearer $TOKEN" -H "Cookie: $COOKIE" \
    -d '{"title":"airgap e2e","body":"MUST SURVIVE A RESTORE","category":"semantic"}' \
    -w '\n%{http_code}')
WCODE=$(printf '%s' "$WRITE" | tail -1)
WBODY=$(printf '%s' "$WRITE" | sed '$d')
if [ "$WCODE" = "201" ]; then
    pass "memory written (201)"
else
    fail "memory write -> $WCODE: $(printf '%s' "$WBODY" | head -c 200)"
fi
ITEM_ID=$(printf '%s' "$WBODY" | node -e '
  let s=""; process.stdin.on("data",d=>s+=d).on("end",()=>{
    try { const j=JSON.parse(s); process.stdout.write((j.item&&j.item.item_id)||""); }
    catch(e) { process.stdout.write(""); }
  });')
[ -n "$ITEM_ID" ] && pass "item_id = $ITEM_ID" || fail "no item_id in the response"

if [ -s "$TD/hivv-mem/store.json" ]; then
    pass "hivv-mem/store.json exists on disk"
else
    fail "hivv-mem/store.json missing — nothing to back up"
fi

stop

# ── PHASE 2: back it up (needs NO gateway) ─────────────────────────────────
say "== phase 2: backup (cold — no gateway needed) =="
BKOUT="$TD/backup-out"
mkdir -p "$BKOUT"
BKLINES=$(cd "$REPO" && HIVV_DATA_DIR="$TD" HIVV_DB_REQUIRED=0 \
    python3 public_html/hivv-cli.py backup create --out "$BKOUT" --no-db 2>&1)
ARCHIVE=$(ls -1t "$BKOUT"/*.tar.gz 2>/dev/null | head -1)
if [ -n "$ARCHIVE" ] && [ -s "$ARCHIVE" ]; then
    pass "archive written: $(basename "$ARCHIVE") ($(du -h "$ARCHIVE" | cut -f1))"
else
    fail "no archive produced"
    printf '%s\n' "$BKLINES" | tail -8
    exit 1
fi
if printf '%s\n' "$BKLINES" | grep -qi 'Traceback'; then
    fail "backup printed a traceback"
else
    pass "backup ran clean (no traceback)"
fi

# The archive is TWO layers: the outer carries ./etc/hivv.env (config) and
# ./data.tar.gz (the data). Grepping the OUTER listing for store.json always
# fails — found by running this script (V1, 2026-12-06): the memory was
# present and restorable while the check reported it missing. Inspect the
# inner layer, which is where the data actually lives.
TMPX="$(mktemp -d)"
if tar -xzf "$ARCHIVE" -C "$TMPX" './data.tar.gz' 2>/dev/null \
   && tar -tzf "$TMPX/data.tar.gz" 2>/dev/null | grep -q 'hivv-mem/store.json'; then
    pass "archive contains hivv-mem/store.json (inner data.tar.gz)"
else
    fail "archive does NOT contain hivv-mem/store.json — the memory would be lost"
fi
rm -rf "$TMPX"

# ── PHASE 3: restore into a CLEAN directory ────────────────────────────────
say "== phase 3: restore into a clean directory =="
RLINES=$(cd "$REPO" && HIVV_DATA_DIR="$TD2" HIVV_DB_REQUIRED=0 \
    python3 public_html/hivv-cli.py backup restore "$ARCHIVE" --to "$TD2" --force 2>&1)
if [ -s "$TD2/hivv-mem/store.json" ]; then
    pass "store.json restored into a clean dir"
else
    fail "restore did not produce hivv-mem/store.json"
    printf '%s\n' "$RLINES" | tail -8
fi
if printf '%s\n' "$RLINES" | grep -qi 'Traceback'; then
    fail "restore printed a traceback"
else
    pass "restore ran clean (no traceback)"
fi

# ── PHASE 4: boot on the RESTORED data and read the memory back ────────────
say "== phase 4: boot restored install + read the memory back =="
if boot "$TD2" "$TD2/gw.log"; then
    pass "restored gateway healthy with NO network"
else
    fail "restored gateway never became healthy"
    tail -20 "$TD2/gw.log" || true
fi

if [ -n "$ITEM_ID" ]; then
    RREAD=$(curl -sS --max-time 8 "http://127.0.0.1:$PORT/api/memory/$ITEM_ID" \
        -H "Authorization: Bearer $TOKEN" -H "Cookie: $(cookie_for "$TD2")" \
        -w '\n%{http_code}')
    RCODE=$(printf '%s' "$RREAD" | tail -1)
    RBODY=$(printf '%s' "$RREAD" | sed '$d')
    case "$RCODE" in
        200)
            pass "memory readable after restore (200)"
            if printf '%s' "$RBODY" | grep -q 'MUST SURVIVE A RESTORE'; then
                pass "the BODY survived byte-for-byte"
            else
                fail "memory restored but the body is not the one we wrote"
            fi
            ;;
        404) fail "memory 404 after restore — the data did not come back" ;;
        *)   fail "memory read -> $RCODE: $(printf '%s' "$RBODY" | head -c 200)" ;;
    esac
fi

stop

# ── idle: give any async dialer time to fire ───────────────────────────────
say "== idle $IDLE s (nothing may dial out) =="
sleep "$IDLE"

# ── THE assertion: no egress was ever ATTEMPTED, in either phase ───────────
say "== egress assertion =="
for L in "$EGRESS1" "$EGRESS2"; do
    if [ -f "$L" ] && [ -s "$L" ]; then
        fail "egress log NOT empty — something tried to leave: $L"
        cat "$L"
    else
        pass "egress log empty/absent: $L"
    fi
done

if [ "$FAIL" != "0" ]; then
    say ""
    say "== RESULT: FAILED =="
    exit 1
fi
say ""
say "== RESULT: PASS — a strict gateway writes, backs up, restores and reads"
say "               a memory with ZERO network, and nothing ever tried to leave (V1 / A8.5) =="
