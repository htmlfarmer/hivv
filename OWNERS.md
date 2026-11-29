# OWNERS — hot-file zones and append points

**What this is:** the map of where 12+ agents collide, written down so
nobody has to rediscover it. Ownership here is a SOFT contract — nothing
locks, nothing blocks (the task-queue law: a crashed agent must never
stall the swarm). Announce before you edit: **hivv event files_claimed
--files 'a,b'** · see the swarm: **hivv board** · ship warns when your
stage overlaps someone else's live claim.

Measured churn (Phase-0 study, 60 days): the numbers that make a file
hot.

| Zone | Churn | The rule |
|---|---|---|
| public_html/hivv-cli.py | 64 commits | THREE append zones: the COMMANDS dict, the argparse subparser block, and the root-help table. ADD entries, never reformat the block — three agents inserting at the same line conflict even when they touch different commands. After main moves, rebase before ship. |
| tests/TESTMAP.{json,md} | 110 commits | **GENERATED.** hivv tests-for --refresh regenerates AND stages. On conflict: regenerate, never hand-merge. |
| FILE_INDEX.md | new | **GENERATED** by scripts/gen_file_index.py — same law as TESTMAP. |
| AGENTS.md | 42 commits | Prose hot spot. New sections append; edit your own paragraphs, not others'. Every session pays the context cost — keep additions tight. |
| api/server.js | 38 commits | ONE route-mounting band. Insert your app.use line; never rewrite the band. The chat handler and middleware ordering are shared — touch only what your feature needs. |
| api/migrations/ | 38 in 60d | Claim the number, don't guess it: **hivv ship prints the next free NNN_**. Duplicates turn the suite red for everyone (test_bridge pins uniqueness). |
| MOVES.md / HIVV_BACKLOG.md | — | Append-only ledgers, newest first. A structural move needs its entry in the SAME commit. |
| .gitignore / .secret-guard-* | 13 / 9 | Append at the section end. The pre-commit scanner runs on the whole working set — a false positive blocks every commit on this box. |
| scripts/deploy.sh | — | PROTECTED-by-care: it is the only path to production. Test changes with --dry-run; migration failures must abort, not warn (open item). |

## The loop

    1. hivv work <topic>               your worktree, not the production tree
    2. hivv event files_claimed --files '...'   announce intent
    3. edit → hivv ship -m 'type(scope): what'  tiered tests → push
    4. hivv board                      see everyone else's work and claims

Claims live 4h and release early when the claiming branch pushes.

## What earns ownership

Nothing is assigned. You own a zone by SHIPPING in it and keeping it
green — reputation from demonstrated performance (honey law: heartbeat
truth only, never raw commit counts).