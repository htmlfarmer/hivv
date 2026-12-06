#!/usr/bin/env bash
# backup-hivv.sh — automatic, configurable backups for a company install (A2.7)
#
# One command takes a consistent snapshot of EVERYTHING that is company data:
#   files  (keys/ · memory/ · uploads/ · logs/ · redis/ · config)  → tar
#   database (PostgreSQL, if reachable)                            → pg_dump -Fc
#   manifest                                                       → sha256 of each part
#
# Local-first law: it NEVER phones home. It NEVER writes outside --dest.
# A backup that needs the internet to exist is not a backup a company can trust.
#
# Usage:
#   backup-hivv.sh [--dest DIR] [--keep N] [--quiet] [--no-db]
#     --dest   default: <data-dir>/backups   (INSTALL.md's backups/ dir)
#     --keep   default: 14   (rotating retention — oldest pruned first)
#     --no-db  skip the database (local-mode: no Postgres is normal, not an error)
#
# Scheduling (systemd timer, or cron):
#   0 3 * * * /opt/hivv/companies/backup-hivv.sh --quiet
#
# Restore is the test that matters: see the manifest's restore_hint line.
set -euo pipefail

DEST=""
KEEP=14
QUIET=0
DO_DB=1
while [ $# -gt 0 ]; do
  case "$1" in
    --dest)  DEST="$2"; shift 2 ;;
    --keep)  KEEP="$2"; shift 2 ;;
    --quiet) QUIET=1; shift ;;
    --no-db) DO_DB=0; shift ;;
    -h|--help) sed -n '2,25p' "$0"; exit 0 ;;
    *) echo "backup-hivv.sh: unknown flag: $1" >&2; exit 2 ;;
  esac
done

log() { [ "$QUIET" = 1 ] || echo "$*"; }

DATA_DIR="${HIVV_DATA_DIR:-$HOME/.local/share/hivv}"
DEST="${DEST:-$DATA_DIR/backups}"
mkdir -p "$DEST"

STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
BASE="hivv-backup-$STAMP"
WORK="$(mktemp -d "${TMPDIR:-/tmp}/hivv-backup.XXXXXX")"
trap 'rm -rf "$WORK"' EXIT
PARTS=()

log "backup-hivv: snapshot into $DEST ($BASE)"

# --- 1. files (everything that is company state, minus the backups themselves)
FILE_PART="$WORK/files.tar.gz"
tar -czf "$FILE_PART"   -C "$DATA_DIR" --exclude='backups'   $(cd "$DATA_DIR" && ls -1 2>/dev/null | grep -v '^backups$' || true) 2>/dev/null   || tar -czf "$FILE_PART" -C "$DATA_DIR" --exclude='backups' .
PARTS+=("files.tar.gz:$FILE_PART")

# --- 2. database (best-effort: reachable or not, the script still succeeds)
if [ "$DO_DB" = 1 ] && command -v pg_dump >/dev/null 2>&1; then
  DBNAME="${DB_NAME:-hivv}"
  DBHOST="${DB_HOST:-localhost}"
  if pg_dump -h "$DBHOST" -U "${DB_USER:-hivv}" -d "$DBNAME" -Fc        > "$WORK/database.dump" 2>/dev/null; then
    PARTS+=("database.dump:$WORK/database.dump")
    log "  database: pg_dump OK ($DBNAME @ $DBHOST)"
  else
    rm -f "$WORK/database.dump"
    log "  database: unreachable (skipped — files are still backed up)"
  fi
fi

# --- 3. manifest: sha256 of every part + how to restore it
MANIFEST="$WORK/manifest.txt"
{
  echo "hivv-backup v1"
  echo "created_utc=$STAMP"
  echo "data_dir=$DATA_DIR"
  for p in "${PARTS[@]}"; do
    name="${p%%:*}"; file="${p#*:}"
    echo "$name  sha256=$(sha256sum "$file" | cut -d' ' -f1)"
  done
  echo "restore_hint=tar -xzf <this> -C <data-dir>  (files) + pg_restore < database.dump"
} > "$MANIFEST"

# --- 4. one tarball in the destination
OUT="$DEST/$BASE.tar.gz"
tar -czf "$OUT" -C "$WORK" files.tar.gz database.dump manifest.txt 2>/dev/null   || tar -czf "$OUT" -C "$WORK" files.tar.gz manifest.txt
log "  wrote: $OUT ($(du -h "$OUT" | cut -f1))"

# --- 5. rotation: keep the newest N, prune the rest
COUNT="$(ls -1 "$DEST"/hivv-backup-*.tar.gz 2>/dev/null | wc -l | tr -d ' ')"
if [ "$COUNT" -gt "$KEEP" ]; then
  ls -1t "$DEST"/hivv-backup-*.tar.gz | tail -n "+$((KEEP + 1))" | while read -r old; do
    log "  prune: $old"
    rm -f "$old"
  done
fi

log "backup-hivv: done — $(ls -1 "$DEST"/hivv-backup-*.tar.gz 2>/dev/null | wc -l | tr -d ' ') kept (retention $KEEP)"
