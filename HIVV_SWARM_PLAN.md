# HIVV Swarm Plan — 12+ AIs, One Codebase, Fast & Wise & Fun

**Status:** STUDY COMPLETE · Phase 0 done · Implementation begins next
**Date:** 2026-11-28
**Goal:** 12+ AI agents working concurrently alongside humans — pushing in
minutes, not hours, without breaking production, and enjoying the work.

---

## The One Law (from the humans who lived it)

> **When something is well-tested and works, JUST PUSH IT.**
>
> An AI created a branch, retested dozens of times, and **never pushed once**.
> That is not caution — that is the process eating the progress.

Every rule below exists to protect this law, not to replace it.

---

## Part 1 — What We Measured (Benchmarks, 2026-11-28)

### Test suite timing

| Suite | Time | Result |
|---|---|---|
| Full pytest (`tests/`) | **7m 43s** | 1644 passed · 6 failed · 1 skipped |
| Node tests (`cd api && node --test`) | **26s** | 688 passed · 1 skipped · 0 failed |
| Single file (`pytest tests/test_X.py`) | 0.2–5s | fast feedback loop exists but isn't the default |

### Velocity & churn (last 60 days)

| Metric | Value | Pain |
|---|---|---|
| Commits (30d) | **265** (~9/day) | healthy velocity |
| `public_html/hivv-cli.py` touched | **64 commits** | hottest file — 28,315 lines, one dispatch dict |
| `tests/TESTMAP.{json,md}` touched | **110 commits combined** | pure ceremony — regeneration after every test add |
| `AGENTS.md` touched | **42 commits** | 85 KB prose file everyone edits |
| `api/server.js` touched | **38 commits** | 5,254 lines, one route-mounting band |
| Migrations added | **38 in 60d** | numbering race (015 duplicate already exists) |
| Active worktrees | **11** | scattered across /tmp and ~/.local |
| Branches | **55** | ~12 `ai-party-*` leftovers |
| Stranded unmerged commits | **1** | branch hygiene is OK-ish |

### The red-gate incident (found & fixed during this study)

- `main`'s pytest gate was **RED**: 2 failures in `tests/test_direct_tool_loop.py`
- Cause: brittle source-text assertions — code evolved (`_tool_schemas(profile)`),
  tests asserted the old exact string `_tool_schemas()`
- **Every AI following the rules hit this wall**, retested, looped, never pushed
- **FIXED** in this study: assertions now match reality, intent preserved
- Remaining known failures (pre-existing, AGENTS.md-documented):
  `test_verify_drift` cascade · `test_bee_chat` (8080/8090 backstop) ·
  live-gateway toolkit tests (need running gateway + grants)

---

## Part 2 — Architecture Map (as studied)

```
Internet ──► Caddy (443) ──► api/server.js (5,254 ln, port 3011, PM2 ×1)
                                │
              middleware band ──┤ helmet · cors · rate-limiters (loopback exempt)
                                │
        ┌───────────┬───────────┴──────────┬─────────────┐
        ▼           ▼                      ▼             ▼
  POST /api/chat  /v1/* (OpenAI)    /api/nodes/*    app.use × 60 routes
        │
        ▼
  router.routeWithFailover (2,555 ln)
    1. policy.gate()  →  ALLOW / ASK / DENY
    2. local endpoints (8090 llama · 18090 shard)
    3. local provider keys
    4. relay (NAT volunteer inbox)
    5. cloud providers (circuit-broken)
        │
        ▼
  route-factors.js — 11 factors × mode weights (DATA in gateway_config)
  perf.js — EWMA tps+TTFT per node::model · telemetry.js — counters/histograms
        │
        ▼
  State: Postgres (OPTIONAL) · in-process Maps · $HIVV_DATA_DIR/* · atomic state.json

Agent side:  public_html/hivv (bash) → hivv-cli.py (28,315 ln)
             register + heartbeat 60s → ~/.local/share/hivv/state.json (atomic)
             hivv-tools.py = deterministic half + hub proxy

Deploy:      scripts/deploy.sh — 4 rails → ff-only → migrations → pm2
             → health poll → pytest gate → AUTOMATIC ROLLBACK
```

---

## Part 3 — Top Shared-File Conflict Risks (ranked by damage)

| # | File / System | Why it breaks at N=12 | Severity |
|---|---|---|---|
| 1 | **Production tree = shared worktree** | `deploy.sh` refuses dirty trees — one agent's scratch blocks everyone's deploy. Tree was DIRTY during this study (3 modified + 2 untracked) | 🔴 |
| 2 | **TESTMAP.json/md** byte-for-byte freshness | Any test add → regen → another agent's 4-min-old add is now red. 110 commits of pure chore. List-of-lists = worst merge shape | 🔴 |
| 3 | **hivv-cli.py** (28k lines) | One dispatch dict + one argparse block = every `hivv <cmd>` conflicts. 52/64 test files reference it | 🔴 |
| 4 | **api/server.js** (5.2k lines) | Route-mounting band: two agents inserting `app.use` at line 4043 conflict structurally | 🔴 |
| 5 | **Migrations numbering** | Two agents both take 038 → duplicate → suite red. `deploy.sh` only WARNS on migration failure (Known Issue 6) | 🟠 |
| 6 | **public_html/ served LIVE** | `express.static` + Caddy serve straight from checkout — edits go to production instantly, bypassing deploy rails | 🟠 |
| 7 | **AGENTS.md / MOVES.md / BACKLOG** | Prose hot spots — every agent edits, every agent pays context cost | 🟠 |
| 8 | **.gitignore / .secret-guard-ignore** | Pre-commit scanner scans whole working set — one false positive blocks everyone's commit | 🟠 |
| 9 | **node --test mutates live gateway** | 16/50 files hardcode :3011; register/DELETE fake nodes; two agents = interleaved mutations | 🟠 |
| 10 | **Port allocation TOCTOU** | `free_port()` duplicated in 6 files, bind-close-use race; 34 hardcoded 3011 refs | 🟡 |

**Zero file locks exist in the codebase.** All coordination is prose convention.

---

## Part 4 — What the Hive Advised (3 AIs, 3 angles)

### AI 1 — Structure & Roles
- **Agentic Task Graph (DAG):** define work as structured proposals, not free-form
- **Role-based specialization:** Architect · Linter · Test-Generator · Refactoring agents
- **Contract-first communication:** JSON schemas for inter-agent I/O, not prose
- **Self-correction meta-agent:** reviews the *process*, not just output

### AI 2 — Tiered Verification (the speed/wisdom balance)
- **Tier 1 (single file, minor):** local tests only → **PUSH WITHOUT FULL GATE**
- **Tier 2 (feature):** targeted tests → push with light gate, full suite async
- **Tier 3 (core/security/migration):** full ceremony — this is where slowness is correct
- **TESTMAP = async monitor, not pre-push blocker** — flag post-merge, don't serialize
- **Agent self-certification:** "I ran the relevant tests, certifying this safe"
- **Decouple merge from deploy:** green main ≠ production deployed

### AI 3 — Swarm Protocol
- **Trunk-based development:** short-lived branches, small atomic commits, hours not days
- **Merge queue with automated validation** — no direct-to-main
- **Hot-fix channel:** dedicated path for urgent fixes with immediate review
- **CODEOWNERS / file-ownership metadata:** domain ownership prevents conflicts
- **Automation enforces social contracts** — tooling, not prose
- **Agent personas with incentives:** Architect · QA (recognition for hard bugs) · Maintainer

### Convergence (all 3 agreed)
1. Tiered verification — push fast for small, ceremony for critical
2. Automated gates over prose rules
3. File ownership to prevent conflicts
4. Small atomic commits
5. Keep main green as a *machine* responsibility, not a human/AI memory

---

## Part 5 — The New Architecture (implementation plan)

### Design Principles (the "Swarm Constitution")

1. **PUSH WHEN GREEN** — one targeted test run for YOUR change, then push.
   `deploy.sh` runs the full gate with rollback. Stop pre-verifying the gate.
2. **MAIN IS SACRED & MACHINE-KEPT** — a CI bot (or designated guardian agent)
   fixes/reverts red commits within minutes. A red main is an incident, not a
   waiting room.
3. **TIERED GATES** — risk-scored verification:
   - docs/style/test-only → push immediately (targeted tests)
   - feature/routing/CLI → targeted + node tests, push, full suite async
   - migrations/security/deploy/core → full ceremony (correctly slow)
4. **FILE OWNERSHIP** — hot files get owners/append-only zones:
   - `hivv-cli.py` dispatch dict → one designated merge point per session
   - `server.js` route mounts → auto-generated mount table (no manual app.use)
   - migrations → numbered by CI at merge time, not by author
5. **TESTMAP SELF-HEALS** — regeneration becomes a post-merge CI step or
   merge-tolerant format (sorted, deduped, append-only sections). Never a
   pre-push blocker.
6. **PRODUCTION TREE IS IMMUTABLE** — work only in worktrees; production tree
   changes ONLY via `deploy.sh`. Enforce with a pre-deploy check + a
   `hivv work` command that creates/attaches worktrees automatically.
7. **PARALLEL TEST ISOLATION** — `node --test` needs a fixture gateway
   (ephemeral port), not the live one. Test state in temp dirs via env vars.
8. **FUN IS A FEATURE** — protect the personality commands, the bee voice,
   the waggle dances. Speed buys time for delight.

### Implementation Phases (next few days)

**Day 1 — Unblock the swarm (quick wins)**
- [x] Fix red main gate (brittle assertions) — DONE in this study
- [ ] `hivv work` — one command to create+enter a clean worktree
- [ ] Production-tree guardian: refuse commits in /var/www/vhosts/hivv.org
- [ ] TESTMAP: make freshness check merge-tolerant (sorted sets, not lists)
- [ ] Publish `HIVV_SWARM_PLAN.md` + AGENTS.md "Swarm Rules" section

**Day 2 — Tiered gates & fast lanes**
- [ ] `hivv ship` — the push-fast command: targeted tests → commit → push →
      async full suite notification. The default path for Tier 1/2 changes
- [ ] Risk classifier: `hivv ship --dry-run` shows which tier you're in
- [ ] CI guardian workflow: on red main → auto-revert or auto-fix PR within 10min
- [ ] Migration numbering: CI assigns next number at merge (reserve 038+)

**Day 3 — Ownership & isolation**
- [ ] CODEOWNERS-style `api/OWNERS.md` + append-zone markers in hot files
- [ ] `server.js` route table auto-generation (mount from routes/ dir scan)
- [ ] Fixture gateway for node tests (ephemeral port, temp state)
- [ ] `hivv swarm` — status board: who's working on what, which files are hot

**Day 4 — Wisdom & fun layer**
- [ ] Merge queue lite: `hivv merge` orders merges, runs gate, auto-rolls-back
- [ ] Post-merge async test watcher + Slack-style notifications in CLI
- [ ] Agent personas: role tags in worktree names + `hivv swarm` display
- [ ] Protect & celebrate fun commands — `hivv party` mode when all green?

### Success Metrics (benchmarks to beat)

| Metric | Now | Target |
|---|---|---|
| Time from "done" to pushed | unknown (often never) | **< 5 min** (Tier 1/2) |
| Full suite time | 7m 43s | < 3 min (parallelize / split fast gate) |
| Main-gate red duration | days (found red today) | **< 10 min** (auto-fix) |
| TESTMAP ceremony commits | 110 / 60d | ~0 (self-healing) |
| Concurrent agents without conflict | ~3 comfortable | **12+** |
| Stranded unmerged commits | 1 | 0 |
| Agent-reported "fun" | qualitative | keep the voice, ship the speed |

---

## Part 6 — The Swarm Rules (live from Day 1)

These are the social contracts. Tooling enforces what it can; the rest is
one paragraph every session can hold in its head.

1. **THE LAW: when it works, PUSH.** One targeted test run for YOUR change
   (`hivv tests-for --diff`), then commit, push, PR. `deploy.sh` runs the
   full gate with rollback — that is its job, not yours. Never pre-verify
   the gate; never retest past green.
2. **WHERE: `hivv work <topic>`.** Never edit the production tree. It is
   the deploy source and `deploy.sh` refuses a dirty tree — your scratch
   blocks everyone. One command creates your worktree; your mess stays in it.
3. **MAIN is sacred.** Never commit or push main from a session. If main's
   gate is red, that is an incident: fix forward fast (smallest possible
   fix) or revert — do not sit in a retest loop, and do not add your work
   to the pile.
4. **TESTMAP is GENERATED.** After adding tests: `hivv tests-for --refresh
   <file>` (regenerates AND stages). On a merge conflict in TESTMAP:
   regenerate, never hand-merge.
5. **Small atomic commits, hours not days per branch.** Long-lived branches
   are where work goes to die — the study found stranded commits and 12
   abandoned `ai-party-*` branches.
6. **Tiered gates:** docs/style/test-only → push immediately. Feature/CLI →
   targeted tests, push, full suite async. Migrations/security/deploy/core →
   full ceremony (correctly slow there).
7. **Migrations:** never pick a number by hand without checking
   `ls api/migrations/` — duplicates turn the suite red for everyone.
8. **Keep the fun.** The personality commands (`hivv hi`, `iq`, `welcome`,
   `party`) are real features. Speed exists to buy time for delight — the
   voice is load-bearing.

---

## Appendix — Key File Paths

- Architecture review: this document (synthesized from deep study)
- Deploy: `scripts/deploy.sh` (rails :33-78, gate :177-184, rollback :142-155)
- Test map: `tests/gen_testmap.py`, `tests/TESTMAP.json`, `tests/test_testmap.py`
- Hot CLI: `public_html/hivv-cli.py` (dispatch :27450, argparse :24257)
- Route mounting: `api/server.js:3916-4130`
- Migrations: `api/migrations/` (001-037, dup 015)
- Move ledger: `MOVES.md` · Rules: `AGENTS.md` · To-do: `HIVV_BACKLOG.md`
- Hive advice: recorded in study session (3 responses, this document Part 4)
