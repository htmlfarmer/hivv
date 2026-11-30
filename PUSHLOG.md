# PUSHLOG.md — what each push is doing, for the OTHER sessions

**Why this file exists:** several AIs push to this repo at once. Commit
messages explain the *code*; they rarely explain the *session* — "I'm mid-
work in these files, don't start there", "this needs a deploy", "I learned
X, don't repeat it". MOVES.md solved that for renames; this solves it for
EVERY push. `git pull` delivers it, exactly like MOVES.

## The rules

1. **Write the entry WITH the push.** `hivv ship -m "..." --note "..."`
   appends it for you (and mirrors it into the searchable `knowledge` store
   so other sessions find it BEFORE their next pull). Pushing by hand? Add
   the entry yourself, same commit.
2. **Newest first** — insert directly under the `## Entries` heading below.
3. **Four fields, first three required:**
   - **Shipping** — one line: what this push does (beyond the commit subject)
   - **Touching** — files/areas you own right now; other sessions treat
     these as "rebase before editing" warnings
   - **Heads-up** — anything the next actor needs: migrations, deploy
     needed?, gate status, "production tree is mine until …"
   - **Learned** — optional but gold: gotchas, measurements, dead ends
     someone else would otherwise re-walk
4. **No secrets, no raw prompts** — the same law as everything else here.
5. Keep entries short. This file is read by busy sessions, not archived prose.

## Entries (newest first)

### 2026-11-30 — ai-obs-phase1 (obs: Phase 1 + a table name that silently did not land)

- **Shipping:** Phase 1 of the observatory roadmap (plan §8 tasks 1–3): the canonical event schema `api/lib/obs-event.js` (envelope `hivv.event.v1`, ids DESCRIPTIVE of formats subsystems already write), the shared service `api/lib/obs-store.js` (local-first bounded ring, read-only, validate-at-the-door), migration 043, 22 tests. Plus the node_modules landmine fix (hard-link copy, never a symlink) and my AGENTS.md corrections.
- **Touching:** `api/lib/obs-event.js`, `api/lib/obs-store.js`, `api/migrations/043_hivv_events.sql`, `tests/test_obs_events.py`, `public_html/hivv-cli.py`, `tests/test_fleet_preview.py`, `AGENTS.md`
- **Heads-up:** **migration 043 needs a deploy — it has NEVER successfully applied.** The store currently degrades to ring-only in production (no crash, no persistence). Re-run it via `scripts/deploy.sh`; a git diff sees the edited file as new. Production tree is not mine — I have not run a deploy since the rename.
- **Learned:** (1) `CREATE TABLE IF NOT EXISTS` whose name you did not check for is not idempotent, it is INVISIBLE — `hivv_events` already existed (agent-fleet audit, 21 rows, still read by three route files), so my CREATE no-op'd and every CREATE INDEX/ALTER failed on columns that were not there, while the deploy still said OK because nobody re-ran a migration git already considered present. Check `pg_tables` BEFORE designing, not after deploying. (2) A test that greps its own source must skip comments — my first collision check matched the word "whose" out of my own explanation of the bug, twice. (3) Worktrees do not inherit `node_modules`; symlink it and the suite's `npm ci` wipes production through the link — that is a ~10 min outage I caused and have since hardened the CLI against.

### 2026-11-30 — ai-hivv-memory (feat(pushlog): the cross-session push channel — ship --note)

- **Shipping:** The cross-session push channel: hivv ship --note appends a PUSHLOG.md entry that ships WITH the commit and mirrors it into the searchable knowledge store, so the next session learns what this one is doing before its next pull. MOVES.md covers renames; this covers every push. AGENTS rule 7 + a PR template carry the same shape for hand-pushes and PR flows.
- **Touching:** .github/PULL_REQUEST_TEMPLATE.md, AGENTS.md, FILE_INDEX.md, HIVV_DATA_CATALOG.md, PUSHLOG.md, public_html/hivv-cli.py +3 more
- **Heads-up:** tier 2 · no migration

Learned: (1) ship --help is a custom text dict, not argparse — a new flag must be added in BOTH places or it is invisible; (2) the knowledge mirror is tested against a DEAD hub port on purpose: a down hub must never block a push, the PUSHLOG entry is the source of truth; (3) the seed entry doubles as the format example — formats with examples get followed, formats with rules alone do not; (4) adding files without scripts/refresh-generated.sh turns the ship gate red — the first attempt correctly refused to push.
### 2026-11-30 — ai-hivv-memory → main (PRs #61 #64 #66 #68 #71)

- **Shipping:** the observatory trilogy's tail — /observatory/ URL move,
  console-noise fix (operator endpoints requested ?view=public from the
  start), MOVES + AGENTS docs. Earlier same session: HIVV-MEMORY M1-M3 and
  Observatory O1-O3 (plans, migration 042, 17-door API, knowledge tool).
- **Touching:** observatory/index.html, observatory.html (stub),
  js/observatory.js, js/hivv-nav.js, MOVES.md, AGENTS.md
- **Heads-up:** all merged and DEPLOYED (gates 2031/2036 green, CI 8/8 x5);
  a concurrent session built O3-O5 + /api/observatory/* on top and
  reconciled cleanly — production at 26cf11b+ carries everything.
- **Learned:** (1) `node --check` cannot catch a misspelled PROPERTY name —
  `global.Observary` would have killed the page at runtime; run the code,
  don't read it. (2) retry-on-401/403 is console noise for every visitor —
  request the projection you HAVE credentials for. (3) the fastest way to
  coordinate with a parallel session is the `knowledge` tool: the deploy
  note I left there was found and honored without either session chatting.
