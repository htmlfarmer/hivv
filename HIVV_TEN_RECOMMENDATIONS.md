# The Ten Recommendations — Research, Evidence, and What Shipped

**Date:** 2026-11-29
**Method:** four parallel deep audits of the live tree — static review of every
route file, lib, test and page, cross-referenced against migrations and git
history, then **live reproduction** against `http://192.168.1.3:3011` (direct)
and `https://hivv.org` (via Caddy). Every claim below carries `file:line`.

**Status legend:** ✅ shipped this session (tested) · 📋 designed, ready to
build · ⬜ documented only

---

## What shipped in this session

| # | Change | Files | Tests |
|---|---|---|---|
| 1 | **P0** `trust proxy` admin bypass closed (`1` → `'loopback'`) | `api/server.js` | `tests/test_trust_proxy.py` (3 — behavioral, LAN-spoof refused, Caddy path alive) |
| 2 | **P0** `/api/hivv/*` authorization store gets ownership (list scoped · decide/deny owner-or-admin · events require auth + scope) | `api/lib/routes/hivv-routes.js` | `api/tests/hivv-ownership.test.js` (6 — alice/bob/admin/anonymous over a real mount) + `tests/test_isolation_fixes.py` |
| 3 | **P0** dashboard security audit log → operator only | `api/lib/routes/dashboard-routes.js` | `tests/test_isolation_fixes.py` (source pin) |
| 4 | **P0** proposal patches with embedded secrets are withheld | `api/routes/proposal-routes.js` | `tests/test_isolation_fixes.py` (source pin) |
| 5 | **P0** policy delegations move onto the verified identity ladder (no more `visitor:<ip>` shared-principal under NAT) | `api/routes/policy-routes.js` | full-suite gate |
| 6 | **P1** CODEMEM lands: `POST/GET /api/code/{memory,events}` + stats — the endpoints `hivv learn`/`hivv event` have always POSTed to (404 until now) | `api/lib/code-store.js` · `api/routes/code-routes.js` · mount in `api/server.js` | `api/tests/code-store.test.js` (13) + `tests/test_codemem.py` (+9: hub echo dedupe, cross-bee recall, honest old-hub degradation, mount pins) |
| 7 | **P1** `hivv recall` now reads the **hive's** memory, not just this box's (best-effort, local-first, deduped against the local copy) | `public_html/hivv-cli.py` | same — 23 pytest green |
| 8 | **P1** API contract test checks **verbs**, the two inline-`require()` mounts it used to walk past, and `api.html`'s 15 hand-listed paths (previously zero coverage) | `tests/test_api_contract.py` | 5 + mutation-checked (the method test was caught vacuous by its own negative check and fixed) |
| 9 | **P2** `/api/control/metrics/throughput` returns real numbers again — `quotaes`/`quotae` typo made `today_tokens`/`today_requests` **always 0** | `api/routes/control-routes.js` | full-suite gate |
| 10 | **P0** live tests become **opt-in** — the deploy gate is hermetic unless `HIVV_LIVE_TESTS=1` (operator decision, this session): the 9 gateway-driving test files now gate through env-aware `_gateway_up()`/`_hub_up()` helpers, so exactly the live tests skip and every hermetic test in those files keeps running | `tests/test_{failure_diagnostics,submission,toolkit,tool_loop,tools_test_cmd,traffic_count,panel_update,nodes_table,salah_cli}.py` | verified both directions: default → 150 passed / 27 skipped; `HIVV_LIVE_TESTS=1` → live tests run against the box |
| 11 | Regenerated | `tests/TESTMAP.{json,md}` · `FILE_INDEX.md` · `HIVV_DATA_CATALOG.md` | `test_testmap` + `test_file_index` (24) |

---

## P0 — Fix cross-user data isolation

> **Verdict: real, reproduced, partially fixed this session.** The audit found
> two root causes and ~30 concrete leak paths. Two root causes and five of the
> worst doors are closed; the rest are catalogued below with exact fixes.

### Root Cause A — `trust proxy` = a total admin bypass ✅

```js
// api/server.js:160 (before)
app.set('trust proxy', 1);
app.listen(PORT, '0.0.0.0', ...)          // :5311 — directly reachable on the LAN
```

Numeric `1` makes Express treat the **immediate peer** as a proxy, so a request
that bypasses Caddy and hits `:3011` directly controls `req.ip`:

```
curl -H "X-Forwarded-For: 127.0.0.1" "http://192.168.1.3:3011/api/provenance/requests?view=operator&limit=1"
→ 200 + the full operator ledger (user_id, ip_address, principal, request_sha256…)
curl "http://192.168.1.3:3011/api/provenance/requests?view=operator"   (no spoof)
→ 403
```

**Why one line fixes ~10 gates:** every loopback-based admin check inherits
`req.ip` — `requireControlAuth` (`control-routes.js:30`), `isAdminRequest`
(`server.js:653`), `_isAdmin` (policy `:23`, match `:87`, mind `:88`),
provenance/telemetry/guard operator views, MCP `isAdmin` (`mcp-routes.js:768`),
party `wish/grant` (`party-routes.js:138`). Through Caddy the spoof was already
safe (Caddy appends the real client IP, rightmost wins) — the hole was the
**direct** path, which is exactly what a LAN bee or a future port-forward has.

**Fix shipped:** `app.set('trust proxy', 'loopback')` — Caddy connects from
`127.0.0.1` so its path is unchanged; a LAN peer's `X-Forwarded-For` is ignored
and `req.ip` stays the peer's real address. Pinned by
`tests/test_trust_proxy.py`, which proves **both halves behaviorally**: a
loopback peer's XFF is still honored (over-tightening would break rate limiting
behind Caddy), and a request from this box's own LAN IP with
`X-Forwarded-For: 127.0.0.1` does **not** become loopback.

> Defense in depth still available 📋: bind `127.0.0.1` (or firewall :3011 to
> Caddy-only). The listener is still `0.0.0.0` — the XFF door is closed, but
> the socket itself is LAN-reachable.

### Root Cause B — `x-visitor-id` is a *label* used as an *identity* ⬜

```js
// api/server.js:624
function getVisitorId(req, res) {
    let visitorId = req.signedCookies?.hivv_visitor
        || req.headers['x-visitor-id']      // ← client-claimable
        || req.query.visitor_id;
```

`server.js:540` itself documents the header as *“a cheap label, not an
identity”* — yet **10 endpoints authorize on it**:

| Endpoint | file:line | effect of claiming someone's id |
|---|---|---|
| `GET /api/policy/grants?mine=1` | `policy-routes.js:93` | read another member's grants |
| `POST /api/policy/grants/:id/decide` | `policy-routes.js:123` | **approve/deny someone else's MAYBE** |
| `GET/POST/DELETE /api/policy/delegations*` | `policy-routes.js:180,190,202` | mint/read/revoke delegations as another principal ✅ *fixed this session — now `_principal(req)`* |
| `PUT /api/policy` (own branch) | `policy-routes.js:222` | overwrite another principal's policy doc |
| toolkit `memory` recall/forget | `tool-routes.js:58`, `lib/memory.js:186` | read/erase another member's memory |
| `GET /api/relay/jobs/:id` | `relay-routes.js:102` | read another requester's prompt/result |
| `GET /api/feedback*` | `server.js:4944` | read another filer's reports + maintainer replies |
| `GET /api/coding/jobs/:id` | `coding-routes.js:296` | poll another requester's job |
| MCP `_authenticate` | `mcp-routes.js:731` | `Bearer → cookie → header → mcp:<ip>` — 4 namespaces for one caller |

**The fix 📋 (highest-leverage remaining):** reuse `keyScopesOf()`
(`server.js:596` — the *verified* ladder: session → signed cookie → node with
`x-node-secret`) at the 10 sites; keep `getVisitorId` strictly for rate-limit
labels. `prefs-routes.js:12` is already the reference implementation.

### The HIGH findings (exact code, exact fix)

**H1 — `GET /api/dashboard/agents/:id` returns the whole row, anonymous** ✅ *not yet fixed*
```js
// api/lib/routes/dashboard-routes.js:224
const sql = `SELECT a.*, get_agent_state_counts() … FROM hivv_agents a WHERE a.id = $1`;
// :280 — perspective only ADDS fields; SELECT a.* already returned them
res.json({ success: true, agent: { ...agent, … }, relationships, permissions, … });
```
Reproduced from the internet: `private_name`, `owner_user_id`,
`session_permissions`, and the `session_token` **sha256 hash** of any agent —
including `privacy_boundary: 'private'` ones. **Fix:** explicit public column
list + 401/ownership for the private half (the single-agent read at
`hivv-routes.js:459` already shows the right pattern).

**H2 — `GET /api/dashboard/security/audit` answered the world** ✅ fixed
```js
// dashboard-routes.js:1472 — no auth anywhere; router only gates WRITES
SELECT * FROM hivv_security_log …   → username, ip_address, user_agent, session_token
```
Reproduced over https. Now requires the operator standard (localhost · control
token · admin session) — the same shape provenance/telemetry/guard use.

**H3 — `/api/hivv/*` authorization store had no ownership** ✅ fixed
```js
// hivv-routes.js:934 (before) — decide never looked at user_id
const authorization = store.authorizations.get(requestId);
authorization.status = decision;              // any member decided anyone's
// hivv-routes.js:1175 — GET /events: no auth at all (reproduced live)
```
Now: list scoped to your own requests (admin sees all), decide/deny are
owner-or-admin (`ownsAuthorization`), events require a session **and** scope to
your own agents (the `/past` route's rule). Demo agents stay shared so the demo
dashboard is not emptied. Pinned behaviorally in
`api/tests/hivv-ownership.test.js`.

**H4 — dashboard writes check *session*, not *ownership*** 📋
`POST /permissions/:id` (`dashboard-routes.js:538`) lets **any** logged-in
member flip **any** agent's authorization record to `yes`; same shape for
`agents/:id/state` (`:304`), `relationships` (`:433`), `events` (`:668`),
`intentions` (`:758`), `decisions` (`:979`), and `messages` (`:1325` —
`from_agent_id` is client-supplied ⇒ send messages **as** another user's
agent). **Fix:** one `ownershipOf(agent)` helper + `AND owner_user_id = $n` on
every UPDATE/INSERT — the agent-routes file already does exactly this
(`agent-routes.js:236,545,574`).

**H5 — `POST /api/auth/link-account` reassigns another visitor's history** 📋
```js
// server.js:1934 — no session, no CSRF; visitor_id comes from the BODY
await pool.query('UPDATE usage_logs SET user_id = $1 WHERE anonymous_visitor_id = $2 AND user_id IS NULL', …);
```
Any registered user can claim **any** visitor id's `usage_logs` (ip_address,
user_agent, model, cost) — and `linked_visits` in the response is an
enumeration oracle. **Fix:** ignore body `visitor_id`; use only the caller's own
signed cookie identity (the guard at `:1630` already does `AND visitor_id IS NULL`).

**H6 — `POST /api/lyrz/link` redirects any bee's earnings** 📋 —
`lyrz-routes.js:26` takes `{global_user_id, node_id}` with **no session, no
`x-node-secret`**. Fix: require the node secret (the inbox guard at
`inbox-routes.js:96` is the template).

**H7 — proposal patches downloadable while unmerged** ✅ partially fixed —
`?include_patch=1` serves the raw diff to anyone; the scanner **flags**
secrets, never strips them. Now a patch whose own intake screen carries
`secret_findings` is refused (`PATCH_WITHHELD`); the public governance page's
links keep working for clean patches. 📋 *also consider*: 401 on
`red_team=1` (hostile-testing rows).

**H8 — the task queue is shared and unowned across three surfaces** 📋 —
`a2a-routes.js:529` `taskQueue.list({kind:'a2a'})` never passes
`filter.principal` (supported at `task-queue.js:232`), and
`bridge-routes.js:879` returns `task.result` for **any** id in the shared
queue, unauthenticated ⇒ list A2A ids → fetch each answer → cancel in-flight
tasks. Fix: pass `principal` + owner check on get/cancel — the plumbing exists.

**H9 — `invoke?via=node` skips the policy gate** 📋 —
`tool-routes.js:268` returns **before** `toolkit.execute()`, so no
`policy.gate()` runs; the bee then proxies back with **its own**
`x-visitor-id`, spending the bee's standing grants. Fix: gate the caller
principal first, then dispatch.

**M-series (medium, sharp edges):** `/api/control/*` GETs are public by design
(`control-routes.js:63`) and publish every bee's `lan_ip`/`tailscale_ip`/GPU
inventory + `SELECT *` incidents (`:920`) to the anonymous internet;
`GET /api/errors/recent` (`server.js:4879`) publishes upstream error text;
`PUBLIC_TABLES` uses `SELECT *` so **any future column auto-publishes**
(`database-routes.js:54` — `hivv_node_stats.lyrz_global_user_id` already does);
`POST /api/honey/perf-report` (`honey-routes.js:340`) lets anyone poison a
bee's routing speed/latency factors; `system.html`'s incident feed leaks
`"Node IP: 192.168.1.157"` in a description (`server.js:1441`).

### Where isolation is already correct — do not re-litigate ✅

K1 key-isolation fallback (+ test) · key CRUD `AND user_id` everywhere ·
`requireAdmin` (session-only, no loopback shortcut) · node credential
stripping (`control-routes.js:206`) · inbox `x-node-secret` · relay per-job
secrets · **prefs = the reference implementation** (`prefs-routes.js:12`) ·
MIND law 5 · feedback scoping · provenance/telemetry default-deny operator
views · database-browser whitelist · partner roster · agent-routes owner
predicates · match log digests.

---

## P0 — Establish a reliable integration-test environment

> **Verdict: the AGENTS.md claim “no network, no $HOME writes” is TRUE only
> when the gateway is down (CI). On the box that deploys, the health poll runs
> BEFORE the gate, so the live tests run against production.**

`tests/local_install/` is the model (free port · `HIVV_DB_REQUIRED=0` · temp
`HIVV_DATA_DIR` · all `DB_*` popped · teardown `rmtree`) — but the main gate
has no such layer. Six concrete ways `python3 -m pytest tests/ -q` touches
production today:

| # | Evidence | What it does to prod |
|---|---|---|
| 1 | `tests/test_failure_diagnostics.py:418` `_psql()` → `psql -h localhost -U hivv -d hivv` | `DELETE FROM hivv_upgrade_reviews …` — raw SQL against the live DB |
| 2 | `tests/test_submission.py:452` `base = "https://hivv.org/api/feedback"` | **files a real report on the public site** from inside the gate, then deletes it |
| 3 | `tests/test_toolkit.py:798` | **approves a STANDING grant on the production policy gate** (10 min TTL) and performs the fetch |
| 4 | `tests/test_traffic_count.py:127`, `test_tools_test_cmd.py:169` | real model round-trips (**costing tokens**); the latter deliberately `pops("HIVV_STATE_DIR")` — “Real state, real hub” — i.e. the real `~/.local/share/hivv` |
| 5 | `api/tests/proposal-page.test.js:166` | creates a **proposal row in prod with no cleanup**; `ritual.test.js:129` leaves a permanent RSVP in `api/data/party.json` |
| 6 | `api/tests/node-auth.test.js:63` | registers fake nodes into the prod registry (`api/data/nodes.json` in the production tree) |

`api/package.json`'s `node --test` is worse but not deploy-gated: **20 of 58**
files hardcode `const BASE = 'http://localhost:3011'` — they drive the pm2
gateway. CI never sees any of this because CI boots no gateway (every LIVE
test skips) — which is why the claim *looks* true in CI.

**What helps — #1 shipped this session ✅ (operator decision: make it opt-in):**
1. ✅ **`HIVV_LIVE_TESTS=1` opt-in.** Rather than marking individual tests
   (a missed marker = a prod write hiding inside a "hermetic" gate), the nine
   files' own `_gateway_up()` / `_hub_up()` probes — the chokepoints every
   live skipif/`setUpClass`/`_require_hub` already routes through — now return
   false unless the env var is set. Precision: **only** the live tests skip;
   the 150 hermetic tests in those same files keep running (verified: default
   → 150 passed / 27 skipped; opt-in → live tests run against the box).
   Skip reasons now say `live gate closed — set HIVV_LIVE_TESTS=1` instead of
   a misleading "gateway not running" on a box where it is.
2. 📋 **A second gateway for tests**: port + `HIVV_DATA_DIR=<tmp>` +
   `HIVV_DB_REQUIRED=0`, exactly the `tests/local_install` recipe, started by a
   session fixture — every `BASE = localhost:3011` file points at it via one
   shared helper.
3. 📋 **A test-data law**: every fixture row carries a run-scoped prefix
   (`__e2e__<pid>`) and a `test.after` that deletes it — `node-auth.test.js`
   already models this (“a cleanup test that never cleaned”).

---

## P1 — Build HIVV-CODE (shared memory + coordinated Git)

> **Verdict: the plan exists (`HIVV_CODE_PLAN.md`, 2026-11-28) and Stage 1's
> flagship — shared memory — was one endpoint short of working. It works now.**

**What the audit found:** the CLI has *always* POSTed to
`/api/code/memory` (`hivv-cli.py:28185`) and `/api/code/events`
(`:27996`) — and the hub answered **404** on both, reported honestly as
`"http 404"`. So “shared” memory was a single-machine jsonl: bee B rediscovered
everything bee A knew, `hivv board` could only see this box's worktrees, and the
collaboration dataset every network in the plan trains on never left the bee
that generated it.

**Shipped ✅:**
- `api/lib/code-store.js` — file-backed JSONL rings (local-first: works with
  `pool === null`, **no migration number to collide over** — the 038/039
  lesson), token-overlap ranking **mirroring the CLI's `_mem_score`** so hub
  and local hits score identically, size caps, closed vocabularies, control-char
  stripping (no terminal-escape smuggling through a record that prints in a
  shell).
- `api/routes/code-routes.js` — POST/GET for memory **and** events + stats.
  **Law 1: attribution is computed, never believed** — `principal` is a digest
  of the request's verified visitor identity; a body claiming `principal:
  "alice"` is refused (pinned by test).
- `hivv recall` merges hive hits into local hits — same score function, local
  wins ties and **dedupes the hub echo** (one line, not two), degrades honestly
  when the hub is old (`hub: {"memory": "http 404"}`), and `--json` reports it.
- 23 pytest + 13 node tests green, including the mount pins (pytest is the
  deploy gate — node tests never run there).

**Next (📋, in the plan's own order):**
1. **File claims** — `POST /api/code/claims {files[], branch, ttl_s}` as soft
   leases (the `task-queue.js` lease-not-lock law), read by `hivv ship`'s
   overlap warning and `hivv board` — today a claim on `yalla` is invisible
   from `ashy`.
2. **Wire coding jobs onto `task-queue.js`** — `coding-routes.js:41`
   `const store = new Map()` loses every job on restart and reimplements a
   weaker version of what `task-queue` already ships (leases, idempotency,
   retry, budget, cancel, Postgres mirror).
3. **Conflict advisory (MERGEWISE v0)** — after `proposal-funnel.js:72`
   `dedupeKey`, compare the changed-file set (`proposal.js:159 classifyPaths`)
   against open proposals' file sets → `conflicts_with: [prop_x]` label. No
   lock, just *visible* before the PR opens.
4. **`hivv board --hub`** — read `GET /api/code/events` so the board shows the
   whole hive (the endpoint exists now).

---

## P1 — Break up the enormous CLI

> **Verdict: confirmed — 30,645 lines — and the split is *designed*, not
> guessed. The blocker is architectural, not size.**

**Measured structure** (`public_html/hivv-cli.py`):

| metric | count |
|---|---|
| lines | **30,645** |
| top-level `def` | 652 (130 public `cmd_*`, 508 helpers) |
| argparse `add_parser` calls | 148 in one `build_parser()` (**810 lines**, `:25361`) |
| places a new command must be registered | **3** — `build_parser()` + `COMMANDS` dict (`:29693`) + `_print_sub_help()` (`:30506`) → three merge conflicts per command |
| hot-file cost | **64 commits/60d** (the plan's own “conflict magnet” table) |

**Why it resists a naive split (the real findings):**
1. **It ships as ONE artifact** — the hub serves `/hivv-cli.py`, `hivv update`
   atomically swaps that file (`_apply_update` `:2115`), `setup-local.sh:279`
   curls it, PyInstaller freezes **that path** into binaries
   (`.github/workflows/build-cli-binaries.yml:4`), and `packaging/check_deps.py`
   gates stdlib-only imports **on that path**. A split changes five things at
   once.
2. **`_resolve_cmds` reads `globals()`** (`:26191`) — move `cmd_*` into a
   module and every command silently becomes `_cmd_stub` (“command
   unavailable in this build”). The missing-name→stub pattern must extend to
   imports.
3. **52 test files import it deeply** — `build_parser` (40 refs), `COMMANDS`
   (30), `STATE_DIR` (18), `_eval_score` (18), `_watch_decide` (19)… A split
   that doesn't keep a **flat facade** (`hivv_cli.py` re-exporting every
   currently-referenced name) changes ~52 files at once.
4. Global mutable state (`HUB` reassigned inside `main()` `:29935`, `_SPIN`,
   `_PM2_MEMO`, `_HUB_MEMO`, …) — 11 `global` statements.

**The designed path 📋** — the module map (line ranges measured, every
boundary shares `http()` / `read_state` / `log,ok,warn,die`):

| module | contents | ~lines |
|---|---|---|
| `hivv_core.py` | config, paths, spinner, state, `http()`, pid, git | 1,200 |
| `hivv_identity.py` | auth token, Ed25519, envelopes/receipts | 750 |
| `hivv_update.py` | update/rollback/link + **upgrade review gate** | 1,700 |
| `hivv_agent.py` | agent daemon, repair, relay, coding jobs | 1,300 |
| `hivv_services.py` | start/stop/status/watch/tools/call | 2,500 |
| `hivv_os.py` | cap/policy/approve/route/mind/exec | 1,050 |
| `hivv_net_nodes.py` | nodes/ask/stats/incidents/guard | 1,750 |
| `hivv_chat.py` | chat, tool profiles, completions | 1,400 |
| `hivv_llm.py` | all `cmd_llm_*` + GGUF registry | 2,900 |
| `hivv_contrib.py` | propose/git/work/ship/event/board/learn/fleet | 3,450 |
| `hivv_security.py` | security/firewall/history/doctor | 1,800 |
| `hivv_parser.py` | `build_parser` + `COMMANDS` + `main()` | 2,000 |

**Sequencing that de-risks it:** (1) extract `hivv_core.py` first and make the
facade re-export — 52 test files unchanged; (2) move ONE low-traffic command
group end-to-end (update transport + `check_deps` + PyInstaller path) as the
proof; (3) then the rest, one module per PR. `public_html/hivv-tools.py` is the
existing template: separate file, separate test loader, HTTP-coupled only, the
CLI merely supervises it.

---

## P1 — Improve migration management

> **Verdict: working by social convention only — no ledger, no lock, one live
> duplicate number, and five renumbering commits in three days.**

**Findings (file:line):**
- **Two runners, different semantics:** `scripts/deploy.sh:147` applies only
  *new* files (`git diff --name-only $old_sha HEAD`); `setup.sh:312`
  re-applies **every** `*.sql` on every run. Neither records anything.
- **No ledger.** `grep schema_migrations` → only `HIVV_BACKLOG.md:353`
  (“there is no `schema_migrations` table”). Applied state is *inferred* from
  git + each file's idempotency.
- **No serialization.** `grep pg_advisory_lock` → 0 hits. Nothing prevents two
  concurrent `deploy.sh`/`setup.sh` runs, or a deploy plus a manual `psql -f`.
- **Numbers collide for real:** `015_node_tps_ping.sql` **and**
  `015_tip_analytics.sql` both exist today (the contiguity test at
  `test_location_independence.py:156` *tolerates* it); renumber commits:
  `d88d91a` (033→034), `946b283`, `db0e26d` (037→038), `d136f5b` (hold 039),
  `dd9b574` (→040) — **five in three days**, plus AGENTS.md's own
  “WHOEVER LANDS SECOND RENUMBERS” note.
- **`ensureSchema()` masks half-applied migrations — 11 sites** (`proposal.js:936`,
  `mind.js:162`, `guard.js:949`, `telemetry.js:758`, `task-queue.js:560`, …).
  That is exactly the **034 incident**: the lib self-created the TABLE, so
  deploy saw no error while the migration's three `CREATE INDEX`es and the
  `source.modify` capability **never ran**. Green deploy over a half schema.
- Already fixed ✅ (previous session): a failing migration now **aborts + rolls
  back the code** (`deploy.sh:170`), pinned by
  `test_deploy_aborts_when_a_migration_fails`. Residual gap: deploy *skips*
  migrations silently when `psql` or a password is absent (`:154`).

**What helps 📋 (ordered):**
1. **`schema_migrations(filename, sha256, applied_at)`** — written in the SAME
   `psql` session that runs the file. Now a red deploy *knows* what landed, and
   `ensureSchema` can stop being the source of truth.
2. **One apply path** — `scripts/apply-migrations.sh` wrapping
   `SELECT pg_advisory_lock(<key>)` + all files + unlock in **one psql
   session** (`ON_ERROR_STOP=1`), called by both `deploy.sh` and `setup.sh`.
   Concurrent runs queue instead of interleaving.
3. **A numbering reservation** — take the advisory lock, then claim the next
   free number in `schema_migrations` at *proposal* time (the funnel already
   runs before merge), so two sessions cannot both write `042`.
4. **Make the contiguity test strict** once the ledger exists (the 015
   duplicate gets a recorded exception instead of a tolerance).

---

## P1 — Make API documentation automatically match implementation

> **Verdict: the docs→code direction was already guarded — and the guard had
> two blind spots, both closed this session. The verb direction was not
> guarded at all.**

**Measured state:** `openapi.yaml` documents **35 paths**; the gateway
registers **~404–410**. Phantom drift: **0** (every documented path resolves —
`tests/test_api_contract.py` has always pinned that). But:

1. **Methods were never compared.** A spec saying `get:` on a route the code
   registers only as `post` is a phantom *at the verb level* — the client sends
   GET, gets 405, and never suspects the doc. → **shipped**: a method test over
   every documented path (mutation-checked: a deliberate wrong verb and a
   deliberate phantom are both caught; the first draft of the test was caught
   *vacuous* by that same negative check — `k.lower() in ("GET",…)` — and fixed).
2. **The scanner walked past inline `require()` mounts:**
   ```js
   // server.js:749  and  :4118 — invisible to app.use('mount', Identifier)
   app.use('/api', require('./routes/tile-routes'));
   app.use('/api/github', require('./routes/github-routes'));
   ```
   `/api/tile/*` and `/api/github/*` were outside the contract entirely — any
   future doc entry for them would have been reported as a false phantom.
   → **shipped** (`_routes_of_file` for inline mounts).
3. **A second, untested inventory existed:** `api.html` hand-lists **15**
   `endpoint-path` spans with curl examples — `grep tests/ api.html` → 0.
   → **shipped**: all 15 now resolve under the same contract discipline
   (`test_api_html_inventory_paths_all_resolve`). `docs.html` is fine
   (Swagger reads the spec — single source by construction).

**Why it helps with specific code:** every integration failure of the
“docs said GET, code says POST” and “docs promised /x, code moved it” family
becomes a red test at the commit that drifted, instead of a partner's bug
report weeks later.

---

## P1 — Improve model evaluation and routing

> **Verdict: the routing *machinery* is excellent — 14 measured factors,
> EWMA telemetry, mode weight tables — and the one factor that decides
> “quality mode” is a hand-typed guess.**

**How routing works today** (`api/lib/route-factors.js`): every candidate
reduces to eleven factors in [0,1], `score = 100·Σ(wᵢfᵢ)/Σ(wᵢ)`, weights are
data (`gateway_config.routing.weights.<mode>`). Latency = **measured** TTFT
EWMA (`perf.js:24`, migration 030) · speed = measured tps · reliability =
measured ok-rate · capacity = heartbeat VRAM. **Quality is not measured:**

```js
// api/lib/router.js:319 — the constructor default
quality_weights: { 'gpt-4': 10, 'o1': 10, claude: 10, gemini: 9,
                   llama: 8, qwen: 8, gemma: 7, mistral: 7, phi: 5 },
// router.js:494 _qualityOf(modelStr) → SUBSTRING match on the model NAME
```
…and `quality` is the **heaviest term in quality mode** (weight **6.0** vs
speed 0.8, `route-factors.js:85`). A model called `qwen3-32b` gets 8 *because
of its name*. The file says it out loud (`:207`): “when `p_wise` ships it
replaces this term wholesale” — **`p_wise` does not exist** (0 hits in `api/`;
`HIVV_ROUTING_PLAN.md:328` flags it as the open half).

**Three measured signals already exist and are thrown away:**
1. `node.quality_score` — collected from heartbeats (`orchestrator.js:532`),
   published (`control-routes.js:179`), used by the brainboard — **0 reads in
   `router.js`/`route-factors.js`**.
2. `hivv eval` — a real golden-prompt bench in the CLI (`hivv-cli.py:23106`,
   6 builtin cases + JSON suites, deterministic scorers, records
   `X-Hivv-Answered-By` per case) — but `cmd_eval_run` (`:23241`) **never POSTs
   results anywhere**; each box's evals live in `STATE_DIR/evals/*.json`,
   uncorrelated, no trend, no hub view. `grep api/ eval_runs` → 0.
3. `degenerate.js` already feeds failures into `perf.record({ok:false})` — so
   the *plumbing* for measured quality exists; only the label is missing.

**What helps 📋 (ordered, each buildable in a day):**
1. ✅ **SHIPPED 2026-12-02** as `POST /api/eval/runs` + `hivv_eval_runs`
   (the door lives at `/api/eval` rather than `/api/code` — it is a
   benchmark ledger, not a code door) with `hivv eval report` and
   `hivv eval run --report` so `cmd_eval_run` reports. The hub side is
   `api/lib/eval-runs.js` (allowlist sanitizer: raw prompts and answers
   are refused at the door) and the board is `api/lib/model-board.js`.
   Evals are now hive-comparable: two live runs are in the ledger and six
   of nine model categories carry measured rows. See SHIPPED.md
   HIVV-EVAL.
2. **Blend instead of replace:** `qualityFactor = tier` (cold-start prior) ×
   `measured` (rolling eval pass-rate / `quality_score` when present, neutral
   1.0 when absent) — keeps the name-table as the prior for new bees, lets
   measurement dominate as data arrives. Never let an *absent* measurement
   score 0 (the `unknown ≠ zero` law the rest of the codebase already keeps).
3. **`p_wise` (plan §2)** — probe-based task-specific quality, as the routing
   plan specifies.

---

## P2 — Introduce event-driven collaboration

> **Verdict: the repo has 42 server-side + 42 client-side timers and exactly
> ONE working push channel. The cheapest wins reuse sockets that already
> exist.**

**Inventory (high points, file:line):**
- Server: roster watches the same heartbeat in **two loops** (`orchestrator.js:1228` 30s + `server.js:420` 60s, which **re-declares the same 180s threshold** as a local `STALE_MS` `:423`), plus honey/guard/pulse/perf/telemetry sweeps, five more 60s `ipLimiter`/sliding-window GCs (`server.js:414`, `mcp-routes.js:55`, `coding-routes.js:72`, `relay-routes.js:37`, `mind-routes.js:66`, `match-routes.js:52`…), and **three overlapping local-LLM probes** (`router.js:1225` 10s real completion · `omni-engine.js:120` 5s GET · `context-manager.js:127` — a **dead file, never required**).
- Client: `control.html:915` fires **11 GETs every 5s = ~55 req/min per open
  tab**; `command-center.html` polls `/api/control/nodes` on **three** timers
  (`:1625` `:1626` `:1627`) and `/api/public/activity` on **two**
  (`:1629` `:1630`); `status.html` runs 4s/3s/12s loops; the nav polls
  `/api/hivv/stats` every 30s on **every page**.
- **The only working server→bee push** is the inbox long-poll
  (`inbox-routes.js:116`, 55s duty) carrying 6 message types (approvals,
  repair, coding jobs, relay, control, update_available). **Server→browser
  push: zero.** `GET /api/hivv/sse` (`hivv-routes.js:1216`) writes `connected`
  and 10s heartbeats **and nothing else** — the dashboard's `onmessage`
  branch (`hivv-dashboard.html:767`) is unreachable code. No WebSocket exists
  (no `ws` dependency — the open backlog item).

**Concrete replacements 📋 (each reuses what exists):**
1. **Make `/api/hivv/sse` a real broadcaster** — an in-process
   `EventEmitter` fed by `requestProvenance.start` (a request IS a provenance
   row) and `orchestrator.updateHeartbeat`; the client's `onmessage` handler
   is already written. Unlocks: `status.html`'s 3s+4s+12s → one stream;
   `command-center`'s five timers → one; the dashboard's 20s poll → 60s safety
   net. (The endpoint currently carries no member data — which is why it
   stayed unauthenticated in the P0 work; the moment it carries events it must
   take the session gate.)
2. **`approval_request` → SSE** — `policy.setNotifier` (`server.js:4289`)
   knows the *millisecond* a grant is minted; the dashboard polls
   `loadApprovals` every 20s waiting for exactly that.
3. **Fix the stacked timers bug while there** 📋 —
   `hivv-dashboard.html:712` **and** `:729` both `setInterval(refreshAllData,
   20000)` and **neither clears it**: a spectator who signs in gets **two
   permanent 20s timers** for the session's life (double DB load).
4. **Dead things to remove instead of convert:** three tables are READ but
   have **no writer and do not exist** — `system_metrics_history`
   (`server.js:3693`, polled 10s by `system.html:419` → CPU chart can never
   update), `activity_log` (`:3707`), `key_pool_stats` (`:3722` → “Pool is
   empty” forever); `system_load_history` has been dead since 2026-09-05;
   `public_html/app.js` is orphaned (only `chat/app.js` is referenced) yet
   carries two timers; `hivv-page.html` is a redirect stub with a 10s timer.

**Shipped ✅ along the way:** the `quotaes` typo —
`control-routes.js:623,624,745` read `orchestrator.quotaes`/`quotae` (real
field: `quotas`), so `/api/control/metrics/throughput` returned **0 forever**
and `control.html:453` dutifully displayed it every 5s.

---

## P2 — Consolidate duplicate infrastructure

> **Verdict: the duplication is real, and in one place it is a correctness
> bug, not just maintenance cost.**

**1. Identity resolution — 14 implementations that DISAGREE** (the sharpest
finding after Root Cause A):

| site | resolution |
|---|---|
| `server.js:596 keyScopesOf` | session → signed cookie → **verified node** — the correct ladder |
| `server.js:624 getVisitorId` | signed cookie → raw header → query → mint |
| `policy-routes.js:45 _principal` | session → cookie → catch: raw header / `'anon'` |
| `policy-routes.js:180,190,202` (before this session) | raw header → **`visitor:<ip>`** — a *different namespace* from grants on the same router; behind NAT two households share one delegation identity (✅ fixed — now `_principal`) |
| `mcp-routes.js:731` | **Bearer first** → cookie → header → `mcp:<ip>` — the same member is `user:7` via `/mcp` and `visitor:x` via `/api/tools` |
| 5 route files (`proposal:85`, `match:61`, `relay:46`, `coding:81`, `mind:75`) | raw header → `req.ip` → `'anon'` |

Consequence beyond confusion: `policy._consumeGrant` (`policy.js:176`) matches
`principal = $1` **exactly** — a standing grant minted under one resolver's
string is invisible to another's, so approvals silently don't reuse.
📋 **one `principalOf(req)` exported from `server.js`, every helper delegates;
delete the byte-copies** (`tool-routes.js:57`, `mcp-routes.js:757`).

**2. HTTP clients** — canonical `ssrf.safeFetch` exists and is used by 10
modules; **28 raw `fetch()` sites in 17 files bypass it** (SSRF gap + drift).
Python: **14 implementations** — the CLI's `http()` plus `_hub_get`
(`:12237`), `_http_get_bytes` (`:2762`), **59 inline `urlopen`s**,
`hivv-tools.py`'s three, `hivv_worker.py`/`update-ip.py` importing `requests`
(a dependency the CLI deliberately avoids). 📋 route the 28 through
`safeFetch`; one stdlib `hivv_http.py` for the Python side.

**3. Stats / “online” predicates — 30+ sites, three different truths.**
Canonical: `orchestrator.isLive()` (`:606` — heartbeat within 3 min). Stragglers:
`server.js:4309` (policy MAYBE pushes to a bee whose heartbeat is days old),
`server.js:4765` (collaboration feed lists dead bees), and client-side
`status === 'online'` counts that **exclude `stressed`** — the Command
Center's headline number (`command-center.html:712`), `control.html:537`,
`partner-routes.js:367` (a stressed bee reports **offline** to partners —
its `isLive` fallback exists but the `status==='online'` list-comprehension
sites don't). Nine endpoints re-implement “online count”; `lyrz-routes.js:101`
re-implements honey totals instead of calling a honey export.

**4. Other duplicates worth one PR each** — two `gateway_config` loaders
(`server.js:367` reloads every 60s but only versions/features;
`router.js:1396 loadConfig` — the **routing weights** — runs **once at boot**,
so editing `gateway_config.routing` needs a restart except via
`prefs-routes.js:206`) · two `ipLimiter` cleanup loops · seven hand-rolled
sliding-window maps against the existing `rate-limiter.js` · three
private-address implementations (`ssrf.js` canonical vs `router.js:614`
inline) · four health endpoints · three restart paths + a watchdog · three
adjacent identity modules with no stated boundary (`identity.js` /
`bee-identity.js` / `node-auth.js`) · **dead files**: `context-manager.js`,
`review-provenance.js`, `node-privacy.js`, `kokoro-tts.js`, root `app.js` —
and `hive-clients.js` + `test-runner` are fully built but **never required by
runtime code**.

**5. Generated inventories** — page nav (one, good), openapi paths, `ai.txt`,
TESTMAP, FILE_INDEX, data catalog, agent card ×2 (deliberate), attestation
contract ×2 (deliberate, cross-site), place-tz data, the OpenCode snippet ×3.
`scripts/refresh-generated.sh` runs three of them; `gen-place-tz.py`,
`gen-agent-card.js` and the OpenCode triple are outside it. 📋 one command for
all generators.

---

## P2 — Introduce continuous performance benchmarking

> **Verdict: measurement infrastructure is strong and passive; nothing
> measures on a schedule, and nothing remembers.**

- `hivv benchmark` (`hivv-cli.py:20018`) is **manual, one-shot, saves
  nothing**: `say hi` with `max_tokens:10`, tokens counted by **word-split**
  (`:20093` — a rough proxy), unreachable nodes fall back to the EWMA. It
  prints “fastest” and forgets. `crontab -l` has no benchmark entry;
  `systemctl list-timers` no hivv timer.
- What exists to build on: `perf.js` EWMA per `node::model::via` (fl every
  30s, seeded 14 days on boot) — but only covers traffic that **happened**
  (an idle model is invisible); `honey.js`'s 60s sweep → `hivv_node_stats`;
  `telemetry.js` histograms/percentiles/SLO burn + `/metrics` (Prometheus);
  `hivv_model_perf` schema (007/009/030).
- The backlog already names the gap (`HIVV_BACKLOG.md:43`): “benchmark-vs-history
  — *ashy is 12% faster than last week*”.

**What helps 📋:**
1. **`scripts/bench-nodes.py` on a 6-hour cron**, reusing the CLI's own probe
   helpers (`_tcp_ok`, `_node_llm_ports`, `_real_model`) but with a
   **deterministic token count** (not word-split), writing
   `telemetry.histogram` rows → percentiles and burn-rate for free, and a
   `series` for trend.
2. **Report evals into the hub** (P1-7 step 1) — the same cron reads
   `hivv_eval_runs` and answers “quality this week vs last week”.
3. **A `--vs` history mode** for `hivv benchmark` that reads its own past
   runs — the backlog's sentence, made executable.

---

## Test evidence for this session

```
pytest (the deploy gate)
  tests/test_codemem.py .................... 23 passed   (CODEMEM: CLI + hub + mount pins)
  tests/test_trust_proxy.py ............... 3 passed    (behavioral: LAN spoof refused, Caddy path alive)
  tests/test_isolation_fixes.py ........... 4 passed    (ownership laws + source pins)
  tests/test_api_contract.py .............. 4 passed    (phantoms + verbs + inline mounts)
  tests/test_testmap.py + test_file_index  24 passed
  targeted diff gate (hivv tests-for --diff → 65 files)  ← run in this session

node --test
  api/tests/code-store.test.js ............ 13 passed
  api/tests/hivv-ownership.test.js ........ 6 passed
  proposal/auth/funnel/fleet suites ....... 104 passed (six files, together)
```

Mutation checks: the API verb test was proven **vacuous** by its own negative
check and fixed; the trust-proxy tests prove *both* directions (Caddy path
alive **and** LAN spoof refused) so the fix cannot be “solved” by tightening
until the proxy breaks.

## Open decisions for the operator

1. ~~**Live-test policy (P0-2)**~~ ✅ **RESOLVED this session:** opt-in
   (`HIVV_LIVE_TESTS=1`) — the deploy gate is hermetic from now on. The
   second gateway (P0-2 step 2) remains the next build.
2. **Bind `:3011` to `127.0.0.1`?** The XFF door is closed, but the listener
   is still LAN-reachable. Nothing we found *requires* LAN access to the
   gateway port (bees use https://hivv.org; local tools use localhost) — but
   confirming that is a 30-second `grep` away from being wrong, so it waits
   for your go.
3. **Migration ledger (P1):** the next migration number is `042` and concurrent
   sessions have collided five times in three days — landing the ledger +
   advisory-lock wrapper *before* the next schema change is the cheap order.

## Suggested next session (in priority order)

1. Root Cause B — `keyScopesOf` at the 10 authorization sites (P0 remainder).
2. H1/H4 — dashboard `SELECT a.*` → column lists; owner predicates on the 7
   write routes (P0 remainder).
3. H5/H6/H8/H9 — link-account, lyrz link, task-queue scoping, `via=node` gate.
4. Test environment decision (above) → then implement.
5. `principalOf` consolidation + `ssrf.safeFetch` sweep (P2-9 items 1–2).
6. `/api/hivv/sse` broadcaster + stacked-timer fix (P2-8).
7. `schema_migrations` + `apply-migrations.sh` (P1-5).
