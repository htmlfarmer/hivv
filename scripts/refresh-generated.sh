#!/usr/bin/env bash
# scripts/refresh-generated.sh — regenerate EVERY frozen artifact in one shot.
#
# WHY THIS EXISTS
#   Adding a file used to mean discovering, one red build at a time, that
#   there are THREE generated artifacts and TWO generators:
#
#     tests/TESTMAP.json   tests/gen_testmap.py   (which tests cover a file)
#     tests/TESTMAP.md       —"—                  (the same, for humans)
#     FILE_INDEX.md        scripts/gen_file_index.py
#     HIVV_DATA_CATALOG.md scripts/gen_data_catalog.py  (needs psql; on a
#                                                       box with no
#                                                       database it leaves
#                                                       the measured
#                                                       numbers alone)
#
#   `hivv tests-for --refresh` knows only the first pair, so it lulls you
#   into thinking you are done — then the REQUIRED CI check fails on
#   FILE_INDEX and you learn about the third one from a red build. Discovering
#   your toolchain from failures is the slowest way to learn it.
#
#   Run this after adding, renaming or deleting any source or test file.
#   It is idempotent: running it with nothing to do changes nothing.
#
# Usage:  scripts/refresh-generated.sh [--quiet]
# Exit:   0 = everything regenerated (or already fresh)
#         1 = a generator failed (its own error is on stderr)

set -euo pipefail
cd "$(dirname "$0")/.."

QUIET=0
[ "${1:-}" = "--quiet" ] && QUIET=1

say() { [ "$QUIET" -eq 1 ] || printf '%s\n' "$*"; }

FAILED=0

run_generator() {
    local label="$1"; shift
    say "==> $label"
    if "$@"; then
        say "    ok"
    else
        printf '    FAILED: %s\n' "$label" >&2
        FAILED=1
    fi
}

# Which files each generator owns — used only for the summary, so the
# output says what to COMMIT rather than making you read git status.
OWNED="tests/TESTMAP.json tests/TESTMAP.md FILE_INDEX.md HIVV_DATA_CATALOG.md"

run_generator "TESTMAP  (tests/TESTMAP.json + .md)" \
    python3 tests/gen_testmap.py

run_generator "FILE_INDEX.md" \
    python3 scripts/gen_file_index.py

run_generator "HIVV_DATA_CATALOG.md" \
    python3 scripts/gen_data_catalog.py

if [ "$FAILED" -ne 0 ]; then
    printf '\nrefresh-generated: a generator failed — fix it before committing.\n' >&2
    exit 1
fi

# Show what actually changed, so "did I break something?" has an answer
# before CI asks it.
CHANGED=$(git status --porcelain -- $OWNED 2>/dev/null || true)
if [ -n "$CHANGED" ]; then
    say ""
    say "==> changed — commit these with your work:"
    printf '%s\n' "$CHANGED" | sed 's/^/    /'
else
    say "    already fresh — nothing to commit"
fi

exit 0
