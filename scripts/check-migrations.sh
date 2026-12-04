#!/usr/bin/env bash
# scripts/check-migrations.sh — apply EVERY migration to a FRESH database.
#
# WHY (HIVV_BACKLOG K4.2): "deploy: OK" is not evidence a migration landed —
# #6/#8 in AGENTS.md both shipped green deploys with missing schema, and the
# manual from-scratch run is what caught 034 having never been applied. This
# script IS that manual run, mechanical: fresh DB → every file in numeric
# order with ON_ERROR_STOP → verify real schema landed → drop.
#
# It is deliberately NOT the deploy gate (the deploy gate must not need a
# second database): CI runs this on every PR that touches migrations, and
# `tests/test_migration_gate.py` pins its behaviour with a fake psql.
#
# Usage:  scripts/check-migrations.sh [--keep]
# Env:    PGHOST PGPORT PGUSER PGPASSWORD  (standard libpq — CI sets them)
#         HIVV_MIG_DB                      (scratch name, default hivv_migcheck)
set -euo pipefail

REPO="$(cd "$(dirname "$0")/.." && pwd)"
MIG_DIR="$REPO/api/migrations"
DB="${HIVV_MIG_DB:-hivv_migcheck}"
KEEP=0
[[ "${1:-}" == "--keep" ]] && KEEP=1

PSQL=(psql -v ON_ERROR_STOP=1 -q)

# 1. The role every migration GRANTs to is CLUSTER-global, not per-database —
#    a fresh CI cluster does not have it, and 001's DEFAULT PRIVILEGES would
#    fail on the first file. Idempotent: only creates when missing.
if ! "${PSQL[@]}" -d postgres -tAc "SELECT 1 FROM pg_roles WHERE rolname='hivv'" | grep -q 1; then
    "${PSQL[@]}" -d postgres -c "CREATE ROLE hivv LOGIN"
fi

# 2. A database that has never seen a migration.
"${PSQL[@]}" -d postgres -c "DROP DATABASE IF EXISTS \"$DB\""
"${PSQL[@]}" -d postgres -c "CREATE DATABASE \"$DB\""

# 3. EVERY file, numeric order. Zero-padded names sort correctly, and the
#    historical 015 duplicate applies twice on purpose: idempotency IS the
#    contract (every migration here is IF NOT EXISTS or equivalent).
count=0
while IFS= read -r f; do
    printf '  -> %s\n' "$(basename "$f")"
    "${PSQL[@]}" -d "$DB" -f "$f"
    count=$((count + 1))
done < <(ls "$MIG_DIR"/*.sql | sort)

# 4. Prove real schema landed — "psql exited 0" alone would pass an empty file.
tables=$("${PSQL[@]}" -d "$DB" -tAc "SELECT count(*) FROM pg_tables WHERE schemaname='public'")
caps=$("${PSQL[@]}" -d "$DB" -tAc "SELECT count(*) FROM hivv_capabilities")
if [ "$tables" -lt 50 ]; then
    echo "FAIL: only $tables tables after $count migrations (expected >= 50)" >&2
    exit 1
fi
if [ "$caps" -lt 1 ]; then
    echo "FAIL: hivv_capabilities is empty — 008's capability seed did not land" >&2
    exit 1
fi

# 5. Cleanup (or --keep for poking at the result).
if [ "$KEEP" -eq 0 ]; then
    "${PSQL[@]}" -d postgres -c "DROP DATABASE IF EXISTS \"$DB\""
fi
printf 'migrations OK: %d applied, %d tables, %d capabilities\n' "$count" "$tables" "$caps"
