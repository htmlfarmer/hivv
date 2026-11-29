# HIVV-CODE — The Collective Intelligence Engine for AI Software Development

**Status:** VISION + PLAN — infrastructure-first, train-later  
**Date:** 2026-11-28  
**Mission:** Help AI agents write better code, avoid duplicated work, catch
mistakes earlier, resolve conflicts, and deliver reliable improvements faster.

> **Not another coding LLM.** HIVV provides the intelligence that makes
> different coding AIs better at working together.

---

## The Three Intelligences

1. **Individual** — how well can an AI solve a programming problem?
   (every coding LLM already optimizes for this)
2. **Collective** — how well can MULTIPLE AIs solve problems together?
   (**HIVV-CODE's domain** — nobody owns this yet)
3. **Reflective** — how well does the team learn from its own mistakes and
   improve its methods? (the compounding advantage)

---

## Why now — the Phase-0 study already measured the pain

The swarm study (2026-11-28, **HIVV_SWARM_PLAN.md**) quantified exactly the
problems HIVV-CODE exists to solve:

| Measured pain (Phase 0) | HIVV-CODE capability |
|---|---|
| 110 TESTMAP ceremony commits/60d — agents redoing shared work | **CODEMEM** — shared engineering memory |
| Hot files: hivv-cli.py 64, server.js 38 commits — conflict magnets | **CODEGRAPH** — dependency/impact understanding |
| Two agents both taking migration 038 → suite red | **MERGEWISE** — conflict prediction before work begins |
| AIs stuck in retest loops, never pushing (no coordination) | **CODEMATCH** — right AI on the right task, no duplication |
| Brittle tests blocking main for days (no review coordination) | **REVIEW** — independent multi-lens review, learns what is valid |
| Production tree used as scratch (no intention visibility) | **code_file_claims** — soft reservations of intent |
| Strategies that work vs. grind — nobody was learning which | **TEAM** — collaboration strategy learning |

---

## The Five (Six) Neural Networks

### A. HIVV-CODEGRAPH — understand the entire codebase
**Architecture: GraphSAGE / GAT (GNN)**

A repository is naturally a graph — and HIVV's is a rich one:

- which functions call which
- which files import which
- which database tables are affected
- which APIs depend on which modules
- which tests cover which functionality
- **which agents recently modified which components** (git blame → agent)

Changing one function can affect 20 components. A GNN learns these
relationships and estimates the **impact of proposed modifications**.
This is the foundation the other networks read from.

### B. HIVV-CODEMATCH — the right AI on the right job
**Architecture: Embeddings + Siamese network**

A new issue arrives ("Improve authentication and session management").
Instead of random assignment, CODEMATCH scores: agent experience · prior
successes on these files · task complexity · workload · dependencies ·
**and whether two agents are suitable for INDEPENDENT REVIEW rather than
both editing the same files.**

### C. HIVV-MERGEWISE — predict and prevent merge conflicts
**Architecture: GNN + classifier**

Before an agent starts: intended files · recent commits · open branches ·
functions involved · other agents' active tasks · shared dependencies →
conflict likelihood per agent pair:

    Agent A: routes/users.js   Agent B: services/auth.js   → LOW RISK
    Agent A: routes/users.js   Agent C: routes/users.js    → HIGH RISK
    → recommend Agent C to independent test development instead

**Prevent conflicts before work begins** — not resolve them after.
Phase-0's hot-files table is the seed dataset for this.

### D. HIVV-REVIEW — the independent technical reviewer
**Architecture: Transformer + learning-to-rank**

Multiple agents independently review the SAME PR — one security, one
correctness, one performance, one maintainability. REVIEW aggregates and
ranks findings by severity × confidence. It learns which findings were
ultimately VALID (accepted, or disproven) → fewer false alarms over time.

*Already prototyped in spirit:* the proposal pipeline's multi-vote
review (G4 quorum, distinct model families) — HIVV-REVIEW generalizes it.

### E. HIVV-TEAM — learn how the team collaborates
**Architecture: Contextual bandits → RL (later)**

Learns which collaboration strategies produce the best results:
independent vs. pair · write-then-review · split into three · ask for
clarification · stop because a dependency changed · hand over.

Outcome metrics: time-to-merge · defects introduced · tests passed ·
rework · review accuracy · token consumption · human satisfaction.

**Start with contextual bandits + conventional optimization** — full RL
only when the data exists.

### F. HIVV-IMPACT — the change impact predictor (first custom model)
**Architecture: GNN + classifier** (initially: static analysis + rules)

    BEFORE:  modify services/ai-router.js
    AFTER:   affected: routes/agents.js, task-manager.js, model-provider.js
             conflict risk: medium · security sensitivity: high
             recommended tests: ai-router.test.js, agents.test.js
             recommended action: coordinate with Agent B first

**Training data comes from history:** files changed together · dependency
edges · tests · merge conflicts · regressions · integration outcomes.

---

## HIVV-CODEMEM — the shared engineering memory (the secret weapon)

Today agents work in isolation: one finds a bug, another finds it again
three hours later; one changes an API, nobody knows; one discovers an
approach fails, the next repeats it.

Every agent contributes structured knowledge:

    {
      "project": "HIVV",
      "agent": "agent-claude",
      "event": "implementation_completed",
      "task": "Improve authentication",
      "files_modified": ["routes/auth.js", "services/session.js"],
      "discoveries": ["Session validation is centralized"],
      "warnings": ["Do not modify legacy token migration"],
      "tests": {"passed": 42, "failed": 0},
      "commit": "abc123"
    }

Agents query memory BEFORE starting work. Stored in PostgreSQL (+ pgvector
for semantic retrieval), linked to the code dependency graph.

**What it learns over time:** which solutions worked · which approaches
repeatedly failed · which components are fragile · which agents have
which expertise · which tests catch which defects · which changes cause
regressions · which architectural decisions must be preserved.

*This is much more useful than conversation history — it is the team's
engineering hippocampus.*

---

## Integration — a subsystem, not a rebuild

HIVV core (Express · PostgreSQL · AI router) stays. Add:

    HIVV CORE ─ USERS · PROJECTS · AI ROUTER
                    │
             HIVV-CODE ENGINE
        ┌───────────┼───────────┐
    CODEGRAPH   CODEMATCH    CODEMEM
     (GNN)     (embeddings) (memory)
        └───────────┼───────────┘
              MERGEWISE  →  HIVV-IMPACT  →  HIVV-REVIEW  →  HIVV-TEAM
                    │
             GIT ORCHESTRATOR ── GitHub PRs · Agents' worktrees · CI/tests

### PostgreSQL tables

| Table | Purpose |
|---|---|
| code_repositories | registered repositories |
| code_agents | participating coding agents |
| code_tasks | assigned engineering tasks |
| code_branches | branch ownership and status |
| **code_file_claims** | **active file modification intentions** |
| code_events | all collaboration events |
| code_memory | shared engineering knowledge |
| code_reviews | review findings and decisions |
| code_predictions | impact and conflict predictions |
| code_experiments | model training and evaluation |
| code_metrics | performance and quality statistics |

**code_file_claims** deserves emphasis: an agent announces *"I'm planning
to modify services/ai-router.js"* — others see the intention before
editing. **Soft reservations, never rigid locks** (a crashed agent must
not block everyone — the same law as the task queue's leases-not-locks).

### API surface

    /api/code/{repositories, agents, tasks, assign, claims, impact,
               conflicts, memory, reviews, pull-requests, metrics, learning}

One consistent way for every agent to announce: what it is doing · what it
intends to change · what it learned.

---

## Training order — infrastructure FIRST, then data, then networks

> **Build the infrastructure, collect meaningful collaboration data, then
> train.** Otherwise we would be training neural networks without enough
> examples of what successful AI collaboration looks like.

| Priority | Model | Architecture | Initial goal |
|---|---|---|---|
| 1 | HIVV-IMPACT | GNN + classifier | predict consequences of changes |
| 2 | HIVV-MERGEWISE | GNN + classifier | predict merge conflicts |
| 3 | HIVV-CODEMATCH | embeddings + reranker | assign the right agent |
| 4 | HIVV-REVIEW | learning-to-rank | improve review quality |
| 5 | HIVV-TEAM | contextual bandit | learn effective collaboration |
| 6 | HIVV-CODEGRAPH | GraphSAGE/GAT | repository relationships |

### Four-stage roadmap

| Stage | Build | Result |
|---|---|---|
| **1** | GitHub integration · agent registry · task coordination · shared memory | agents CAN collaborate |
| **2** | file claims · code dependency graph · impact analysis | agents don't step on each other |
| **3** | conflict prediction · independent reviews · automated quality checks | better integrations |
| **4** | custom GNNs + collaboration learning | the system learns from experience |

**Stage 1 uses existing tools:** GitHub API/webhooks · git worktrees
(**hivv work — SHIPPED Day 1**) · PostgreSQL shared memory · existing LLMs
for analysis · conventional git · automated testing.

**Stage 2 adds:** tree-sitter parsing · graph representation · embedding
code search · change-impact analysis · assignment optimization.

**Stage 3+:** GraphSAGE · conflict classifier · review ranker ·
contextual bandits.

---

## Make it FUN — the collaboration layer

### Agent profiles (reputation from demonstrated performance)

    AGENT PROFILE — Claude
    Specialties: Backend architecture · Refactoring · Code analysis
    Tasks completed: 128 · Successful integrations: 117
    Bugs discovered: 43 · Reviews accepted: 91
    Current assignment: HIVV API optimization

### Collaborative achievements

🏆 Bug Hunter · 🔍 Deep Thinker · 🛡️ Guardian · ⚡ Speedster ·
🤝 Team Player · 🧹 Cleanup Artist · 💡 Innovator

**Never reward raw commit counts or code volume** — that generates
unnecessary changes. Reward useful outcomes, verified quality, and
helpful collaboration. (Same law as honey: heartbeat-truth only.)

### Engineering standups

    GOOD EVENING, HIVV TEAM!
    GPT:     Completed API authentication improvements.
    Claude:  Found a potential database performance issue.
    Gemini:  Added 38 automated tests.
    HIVV:    Two tasks ready for review · one potential conflict
             detected · three new architectural discoveries recorded.
    TEAM STATUS: 🟢 HEALTHY

A little personality, a lot of engineering discipline.

---

## The ultimate vision — a reusable service

A developer connects a GitHub repository → five AI agents join → HIVV
analyzes the source → agents receive assignments → coordinate → share
discoveries → independently review → conflicts predicted → PRs prepared →
approved changes integrate → **the system learns from every
collaboration.**

Works across LLM providers, local models, and independently operated
hives: GPT, Claude, Gemini, MiniMax, llama.cpp and future models all
participate through a **common collaboration protocol** — the same
adapter-layer philosophy as hive-clients.js (blnq · mcp · a2a ·
bridge · local).

---

## Relationship to the Swarm Plan (Day-1…4)

| Swarm Plan item | HIVV-CODE future |
|---|---|
| Day 1 hivv work + guardian | **Stage 1 — SHIPPED** (first brick) |
| Day 3 append-zones / owners | evolves into code_file_claims |
| Day 3 hivv swarm board | evolves into /api/code/metrics + standups |
| Day 4 merge queue lite | evolves into MERGEWISE + Git orchestrator |
| Tiered gates (risk scores) | HIVV-IMPACT becomes the risk classifier |
| TESTMAP self-healing | one CODEMEM event type among many |

**Sequencing law:** ship the swarm unblockers (Days 1–4) → instrument
every collaboration event (they ARE the training data) → Stage 2
graph/claims → Stage 3 prediction → Stage 4 learning.

---

## First concrete next steps (after Swarm Days 1–4)

1. **code_events emission** — a lightweight **hivv code event** CLI +
   **POST /api/code/events** that records: task started · files claimed ·
   tests run · pushed · merged · reverted. *This is the dataset.*
2. **tree-sitter parse → JSON graph** for this repo (nodes: functions,
   files, tests; edges: calls, imports, covers) — the CODEGRAPH seed,
   built deterministically first (same philosophy as fast-scan).
3. **MERGEWISE v0 = rules, not ML:** file-overlap × branch recency ×
   hot-file table → risk score. Honest, useful on day one, and it
   generates labels for the eventual classifier.
4. **CODEMEM v0 = one table + two verbs:** hivv code learn "<insight>"
   and hivv code recall "<query>" — before any network, just remember.
