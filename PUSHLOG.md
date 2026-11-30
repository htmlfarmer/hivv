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
