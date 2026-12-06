# HIVV_FAILOVER_PLAN — "hub down, your keys still work"

Status: **ACTIVE — Phase 1 not started**
Created: 2026-12-05 · Source: full codebase exploration 2026-12-05 (file:line refs below)

> When hivv.org stops working, users who already have working keys (Mimo, MiniMax,
> OpenAI, …) must automatically fall back to those keys and keep chatting. Today
> they go dark instead.

---

## 1. The problem

hivv.org is the hub: every client's `baseURL`, every `hivv chat`, every dial-shim
re-dial points at it. When it dies:

- `hivv chat` waits **60s**, prints diagnostics, `sys.exit(1)`
  (`public_html/hivv-cli.py:22372-22409`).
- `hivv ask <bee>` hard-fails at the node fetch (`hivv-cli.py:16039`).
- The dial shim's route cache is **memory-only** (`hivv-cli.py:35166-35168`) — a
  restart during the outage forgets everything; cold start + hub down →
  `502 hub unreachable and no cached route` (`:35366-35370`).
- OpenCode's config has **one baseURL** (hub or shim — `opencode-hivv.jsonc`) with
  nowhere else to go.
- **There is no hub-down state anywhere**: *"Failures are never memoized, so a blip
  is retried on the next chat"* (`hivv-cli.py:14944`). Bee-level `direct_fail`
  exists (`:21783`, TTL 600s) — there is no `hub_fail` equivalent.

Yet the raw material already ships:

| Asset | Where | Status |
|---|---|---|
| `hivv keys add` stores the key **locally first**, hub second — survives hub refusal (law K4) | `hivv-cli.py:17652` → `:16676` | ✅ |
| `hivv keys probe` = a fully **hub-free** chat completion (`_key_request`, *"never to hivv.org"*) | `hivv-cli.py:18057`, `:16968` | ✅ |
| `hivv keys wire` writes one OpenCode provider per local key (`apiKey: {file:…}`) | `hivv-cli.py:16792-16842` | ✅ opt-in |
| Local-first gateway serves `/api/chat` from `$HIVV_DATA_DIR/keys/*.json` | `api/server.js:510-518` → `api/lib/router.js:1736-1769` | ✅ |
| `hivv chat --local` + offline ladders (vendored identity msg, fallback tool schemas) | `hivv-cli.py:20220`, `:401-414`, `:20122` | ✅ pattern |
| Mimo + MiniMax fully onboarded (defaults, donate allow-list, catalog, pricing, tests) | `api/lib/providers.js:60-71`, `api/lib/key-donation.js:40-46` | ✅ nothing to do |

**The gap:** nothing ties them together. The materials sit in separate drawers.

---

## 2. The law (invariants — every phase is pinned to one)

- **L1 — degrade, never brick.** Every hub-dependent surface gets an offline ladder.
- **L2 — keys never leave the box** in fallback: direct provider calls only. No key
  material in logs, errors, telemetry or receipts — labels only.
- **L3 — degraded answers are honest.** The banner/receipt always names who
  answered: `direct (local-key: mimo)` vs `hub`. Never let a user think the hive
  answered when their own key did (the `current_time ok:true` lesson).
- **L4 — fail-open on our own state.** A corrupt/missing breaker file means
  *healthy*, never a locked-out user.
- **L5 — HTTP errors ≠ hub down.** 401/403/429/5xx are "reachable but unhappy";
  only network-class failures (DNS / refused / timeout) trip the breaker. The 401
  auto-degrade path (`hivv-cli.py:1970-1981`) must keep working.
- **L6 — one baseURL survives everything.** OpenCode keeps pointing at the shim;
  the shim is the failover point. No daemon ever rewrites `opencode.jsonc`.
- **L7 — local-first unchanged.** No DB, no network, no secrets required. All new
  state lives in `$STATE_DIR`.

---

## 3. Current-state map (exploration 2026-12-05)

### Keys
- **Hub-side:** `ai_keys` (migration `001:50-73`), AES-256-GCM via
  `crypto-utils.js:19-33`, decrypted **only in-process** (`providers.js:294-326`),
  never returned by any API (`server.js:2401` column list; pinned by
  `api/tests/provider-mgmt.test.js:164`). **No pull-my-keys-down exists** — and
  none should: ciphertext without `HIVV_ENCRYPTION_KEY` is useless, and exporting
  plaintext would widen the blast radius. Hub-held-only keys are therefore
  *unrecoverable* when the hub dies → fixed by 4A (write local from now on).
- **Local:** `$STATE_DIR/keys/<name>.json` + raw `<name>.key` (0600),
  written by `hivv keys add` (`hivv-cli.py:17652`, `:16850-16889`), read by the
  gateway's `local-mode.js readLocalKeys` (`:114-134`) **only when `pool === null`**,
  loaded **once at boot** (`server.js:510`).
- `STATE_DIR` (CLI, `:438`) and `local-mode.dataDir()` (`:83-96`) **default to the
  same directory** `~/.local/share/hivv` — the CLI's keys land where a DB-less
  gateway reads them (unless `HIVV_STATE_DIR`/`HIVV_DATA_DIR` diverge).

### Chat paths when hub is down
| Surface | Behavior today |
|---|---|
| `hivv chat` | 60s timeout → diagnostics → `exit(1)`; retries only on 429 |
| `hivv ask` | `_fail("failed to fetch nodes")` instantly after 5s |
| `hivv chat --local` | ✅ works offline (probes 8080/8090/11434/1234) |
| `hivv nodes/node/details` | ✅ ladder hub 5s → local gw 3s → disk snapshot (`:14966-15006`) |
| shim (warm cache) | serves `last_good` bees; hub candidate 502s after its own timeout |
| shim (cold) | `502 hub unreachable and no cached route` |
| OpenCode | dead baseURL, no fallback |

### Timeouts / detection
`http()` default 15s (`:1873`) · `_do_chat` hub POST 60s (`:22286`) · shim dial 6s
(`:35194`) · shim per-candidate 5s connect / 300s read (`:35416`) · setup probe 4s
(`:33372`). **No circuit breaker for the hub exists anywhere** (breakers at
`circuit-breaker.js` / `orchestrator.js:1075` monitor providers and bees, never
the hub itself).

### Known bugs to fix along the way (Phase 4)
1. **Dialect loss:** `readLocalKeys` forwards only `name/api_key/api_endpoint/model`
   (`local-mode.js:124-130`) — not `format`, though `hivv keys add` writes it
   (`hivv-cli.py:17609`). And `loadLocalFileKeys` looks up `providerDef.api_format`
   / `defaultEndpoint` (`router.js:1746-1747`) while `PROVIDER_DEFAULTS` uses
   **`format`** and **`url`** (`providers.js:44-292`). Both lookups miss → a local
   Anthropic key is sent in the **OpenAI dialect**.
2. **Boot-only load:** keys added while the gateway runs need a restart
   (`server.js:510` vs the 60s tick at `:520` which no-ops when `pool === null`,
   `router.js:1772`).
3. **`hivv add` is hub-only** (`:16424-16483`) — POSTs `/api/keys/donate`, writes
   nothing local. Hub down → "failed to add", key lost.
4. **Plaintext keys on disk** — backlog **P7** (`HIVV_BACKLOG.md:454`).

---

## 4. Phases

### Phase 1 — detect the outage (the trigger everything needs)

#### 1A · hub circuit breaker in the CLI
**File:** `public_html/hivv-cli.py`

**State:** `$STATE_DIR/hub-health.json` (0600):
```json
{ "down_until": 1765000000.0, "failures": 3,
  "last_error_class": "refused", "last_ok": 1764999000.0 }
```

**New helpers (near `http()`, `:1873`):**
- `_hub_health_load()` — read state; missing/corrupt/expired → healthy (L4).
- `_hub_health_note_ok()` — reset `failures`, stamp `last_ok`.
- `_hub_health_note_netfail(err)` — classify (dns · refused · timeout · conn);
  `failures += 1`; at **≥ 2 consecutive** → `down_until = now + 60s`.
- `_hub_health_down()` → `(bool, seconds_left)`. Past `down_until` = **half-open**:
  allow exactly one probe; because `failures` persists, one failed probe re-trips
  immediately.
- Wire into `http()`: entry fast-fail when down → return
  `(0, "hub-down …")` **without opening a socket** (distinct marker constant so
  callers can branch); network-class exception → `note_netfail`; any HTTP response
  → `note_ok` (L5).

**Call sites updated:**
- `_do_chat` (`:21728`): breaker down → skip the 60s POST entirely (Phase 1 ships
  the fast honest failure; Phase 2 swaps it for the degraded ladder).
- `_hub_get`/`_fetch_nodes` (`:14948`, `:14966`): step 1 becomes instant when
  tripped (5s → 0s), ladder unchanged.
- `hivv ask` (`:16037`): instant honest fail instead of 5s + generic error.
- shim `_dial_blocking` (`:35179`): consult breaker before the 6s dial → straight
  to `last_good`.

**Tests:** dead-port trip after 2 failures → third call fails fast (<1.5s, not
15s) · TTL expiry + live hub recovers · HTTP 401 does **not** trip (L5) · corrupt
state file = healthy (L4) · state file never contains key material (L2).

#### 1B · persist the shim's `last_good`
**File:** `hivv-cli.py` shim section (`:35115-35565`)

- On successful dial/revalidate → write `$STATE_DIR/dial-routes.json` (0600)
  `{saved_at, candidates:[…]}`.
- Cold start loads it (marked `cached_from` in `/healthz`); the existing
  per-candidate rotation (5s connect, rotate on ≥500) sheds dead routes on its own.
- Stale HMAC stick-tickets simply fail and rotate — safe to persist.

**Tests:** seed the file, kill the hub, start the shim → a request still routes to
a live candidate; corrupt file → clean cold start (L4).

---

### Phase 2 — `hivv chat` degraded ladder (biggest visible win)

**File:** `hivv-cli.py` `_do_chat` (`:21728-22409`), `cmd_node_chat` (`:15993`)

**Ladder — entered when the breaker is open or the hub POST hits a network error:**
1. **Local LLM** — reuse the `_chat_local_only` probe (`:20220-20345`; ports
   8080/8090/11434/1234 + `HIVV_LOCAL_ENDPOINTS`, skips `locked`). Receipt:
   `direct (local: <model>)`.
2. **Local keys** — iterate `_key_list()` (`$STATE_DIR/keys/*.json`); for each,
   `_key_request()` (already hub-free, carries dialect handling) with the user's
   prompt. Order: explicit `--key <name>` pin → file order. First success →
   **banner** `hivv.org unreachable — answering from your mimo key (direct)` +
   receipt `direct (local-key: <label>)` (L3). Non-streaming v1 (spinner);
   streaming later if `_key_request` gains SSE.
3. **Nothing worked** → exit 1 with an honest report: hub status (breaker, retry
   countdown), local-LLM probe result, per-key **error classes** (never key
   material, L2), and the fixes: `hivv keys status` · `hivv chat --local` ·
   `hivv fallback`.

**Also:**
- Degraded success exits **0** — it is a real answer.
- `--no-degrade` flag for users who want the old hard failure.
- `hivv ask` with breaker open → instant message: *"bee chat needs the hub;
  `hivv chat` degrades automatically."*
- **Phase 2b (optional):** `hivv ask` direct-dials from the **disk roster
  snapshot** (`_fetch_nodes` step 3) — bees are independent machines; hub down ≠
  bee down.

**Tests:** dead hub + fake key file + local fake provider → banner, receipt,
exit 0 · no keys → honest report exit 1 · `--no-degrade` → exit 1 · sentinel key
value absent from all output (L2).

---

### Phase 3 — the shim gains provider-key candidates (the OpenCode win)

**File:** `hivv-cli.py` candidate loop (`:35402-35488`), `_fwd_payload` (`:35093`)

- Candidate ladder becomes: **cached bees (`last_good`) → local-key candidates →
  hub candidate** (skipped entirely when the breaker is open).
- Local-key candidate: `{transport:'local-key', endpoint:<chat/completions URL>,
  key_file, label, model}` built from `$STATE_DIR/keys/*.json`.
- In the loop: for `local-key`, **override** `Authorization: Bearer <key>` (today
  the shim forwards the client's header verbatim and *never* injects a key,
  `:35388-35393`) and rewrite `model` via `_fwd_payload` to the file's model /
  provider default — never `auto`.
- Header out: `X-Hivv-Answered-By: <provider>/<model> (direct, local-key)` (L3).
- `/healthz` reports `provider_keys: n`. dial.log prints labels only (L2).

**Why this and not config rewriting:** OpenCode keeps **one baseURL (the shim)**
and survives hub+bee outage with zero config mutation (L6). `hivv keys wire`
remains the belt-and-suspenders path, but it needs a human to switch models — not
automatic.

**Tests:** dead hub + seeded key + local fake provider → shim serves ·
`Authorization` replaced (client's bogus header never reaches the provider) ·
model rewritten · log contains no key substring.

---

### Phase 4 — close the key-availability holes

#### 4A · `hivv add` writes a local copy
`hivv add` (`:16424`) builds the same local record as `hivv keys add`
(`_key_write` + raw `.key`) **before** the hub donate; hub failure → local copy
intact + the existing K4 messaging (`:16677-16714`). Long-term: `hivv add`
becomes a thin alias of `hivv keys add` — one implementation, both names.
**Test:** temp `STATE_DIR`, dead hub, `hivv add mimo sk-test` → file exists 0600
and `hivv keys status` lists it.

#### 4B · fix the dialect/endpoint mapping (correctness — ship early)
- `local-mode.js readLocalKeys` (`:114-134`): also forward `format`/`api_format`
  and endpoint fallbacks `url`/`defaultEndpoint`.
- `router.js loadLocalFileKeys` (`:1736-1769`): read
  `format ?? api_format`, `endpoint = api_endpoint ?? url ?? defaultEndpoint ??
  providerDef.url` — fixing the lookups at `:1746-1747` that miss
  `PROVIDER_DEFAULTS`' `format`/`url` keys.
- **Test:** a file with `format:"anthropic"` reaches `ProviderClient` in the
  Anthropic dialect (red before the fix — pin the lookup keys, not the verdict).

#### 4C · hot-reload local keys
`server.js`: in the 60s tick (`:520`), when `pool === null`, re-read the keys dir
(mtime/hash guard) → `loadLocalFileKeys` **full replace** (the directory is the
source of truth).
**Test:** write a file while the gateway runs → visible ≤60s (short interval in
test).

---

### Phase 5 — security & honesty

- **P7 at-rest encryption** (`HIVV_BACKLOG.md:454`): scrypt + AES-GCM for
  `keys/*.json`; master secret in `$STATE_DIR/.keys-secret` (0600, generated once
  — same pattern as `.session-secret`, `local-mode.js`). Honest scope: protects
  backups and casual leaks, **not** root. Migration: plaintext files upgraded
  on next read/write.
- **Receipts:** every degraded path names its source (L3); the shim stamps
  `X-Hivv-Answered-By` for local-key candidates.
- **No-key-logging test:** run the whole fallback path with a sentinel key value;
  assert the sentinel is absent from stdout, stderr and `dial.log`.
- State L2 as a user-visible promise in `hivv fallback` output + a note on the
  privacy page.

---

### Phase 6 — UX

- **`hivv fallback`** (`:13126-13165`) gains a **"chat offline"** section —
  computed with **no network** (its existing law): local LLM ports probed,
  `N keys ready (mimo, minimax)` from `_key_list()`, the ladder explanation, and
  a `hivv keys probe` example. Today it is binary-rescue only.
- **`hivv doctor`**: hub breaker line (up · down · retry-in) + "N local keys ready
  as backup".
- **`hivv keys status`**: per-key `backup ready` (file present + 0600) — hub-free.
- `opencode-hivv.jsonc` comment documents the shim's failover tiers.
- On ship: AGENTS.md section + `docs/SHIPPED.md` entry + `PUSHLOG.md` note.

---

## 5. Execution order

| # | Phase | Why here |
|---|---|---|
| 1 | **1A** breaker | everything else needs the trigger |
| 2 | **1B** shim persistence | small, independent |
| 3 | **2** chat ladder | first user-visible win |
| 4 | **4B** dialect fix | tiny, independent, correctness |
| 5 | **3** shim local-key candidates | completes the OpenCode story |
| 6 | **4A** `hivv add` local · **4C** hot reload | key availability |
| 7 | **5** security | before promotion |
| 8 | **6** UX | last polish |
| 9 | Ship: branch → push → `scripts/deploy.sh` | gate + rollback live inside deploy |

First PR = **1A + 1B** (smallest, everything builds on it).

**Cross-cutting tests:** dead-hub integration (the PULSE offline pattern — run the
CLI against a dead port) · `tests/local_install/` stays green · full
`python3 -m pytest tests/ -q` gate at ship.

---

## 5a. Lessons from the first full gate (2026-12-05)

The first full-suite run after Phase 1 came back **7 failed / 3244 passed**
— every failure a *cross-test* consequence of persisted breaker state, not
a product bug:

1. **State must be keyed to the hub it describes.** codemem ran against a
   LIVE fixture hub but inherited a dead fixture's record from the shared
   real state dir → `http 0`. Fixed in `_hub_health_load()`: a file whose
   `hub` ≠ current `HUB` reads as no state at all. Correct in production
   too — switching `HIVV_HUB` must never inherit another target's breaker.
2. **A module that loads the CLI in-process must isolate `STATE_DIR`**
   (the 2026-11-24 contract). `test_cli_spinner` never had it: it froze
   whatever an earlier module left in the env, and another module's
   dead-hub trips rode straight into its in-process `_do_chat` breaker
   check — exiting before a spinner frame was painted. Added the standard
   import-time temp + restore fixture.
3. **A subprocess harness that overrides `HIVV_DATA_DIR` must override
   `HIVV_STATE_DIR` too.** codemem's `_run` didn't, so its children read
   the REAL `~/.local/share/hivv`. One tmp dir per test = one hub's health
   per test.

Repro discipline: the failing tests all **passed in isolation** — a fast
subset (install + spinner + codemem + chat_diagnostics) reproduced nothing
until the *actual* polluting module was in the run, so the fix was aimed at
the root causes (keying + isolation) rather than at the victims.

---

## 6. Open questions

1. **Key selection order** with several keys — v1: file order + `--key` pin;
   revisit with a `priority` field if needed.
2. **Streaming** on the degraded path — v1 non-streaming; SSE in `_key_request`
   later.
3. **Old hub-held-only keys** (donated via `hivv add` before 4A) — **not
   recoverable** by design (hub-encrypted). The fix is 4A going forward; users
   re-add locally. Documented, not engineered around.
4. **Candidate order in the shim** — v1: stale bees first (donated capacity fits
   the cost ethos), local keys second. Revisit if bee candidates are usually dead
   during outages.

---

## 7. Status log

| Date | Event |
|---|---|
| 2026-12-05 | Plan written from full exploration. Mimo/MiniMax confirmed already shipped. Phase 1 not started. |
| 2026-12-05 | **Phases 3 · 4A · 4B · 4C · 5 · 6 SHIPPED — THE PLAN IS FULLY EXECUTED.** Phase 3: the shim's stored-keys tier (one OpenCode baseURL survives a total outage; candidates never carry key material). 4A: 'hivv add' proves → writes local → donates (K4 on every path). 4B: the dialect lookups matched what PROVIDER_DEFAULTS actually calls its keys. 4C: verified already shipped by P6 (loadKeys re-reads files every 60s). 5: backlog P7 verbatim — scrypt+AES-GCM sealed records, cross-language parity pinned. 6: 'hivv fallback' gained CHAT WHILE HIVV.ORG IS DOWN (all rungs, live data) · 'hivv doctor' shows breaker + fallback keys · 'keys status' shows the backup state · opencode-hivv.jsonc documents the three tiers · _fallback_chat() feeds them all from local reads only. |
| 2026-12-05 | **Phase 2 SHIPPED** — the `hivv chat` degraded ladder (`_degrade_chat`): local LLM (pre-probe + SystemExit catch — `_chat_local_only` dies loudly) → stored keys direct to the provider (banner + `direct, local-key` receipt, exit 0) → honest report (hub · local · keys · next, exit 1). Three entry points: breaker-down, stream network error, non-stream code 0. `--no-degrade` keeps the hard failure, `--key` pins one key. `_local_chat_ports()` extracted and shared with `--local`. 8 tests in `tests/test_chat_degrade.py` (sentinel key never printed · local-beats-key ordering · report doors · escape hatch). |
| 2026-12-05 | **Phase 1 SHIPPED to production** — `00da88e`, deploy gate **3275 passed / 34 skipped**, no rollback (branch `ai-hub-failover`, merged over PRs #144 + #146). 1A: hub circuit breaker in the CLI (`http()` fast-fail + `force` probe, `_do_chat`/ask/shim wiring, `hivv health` = manual recovery lever) · 1B: shim `last_good` persisted to `dial-routes.json` (0600, loaded at startup). 20 new tests: `tests/test_hub_breaker.py` (14→16) + `tests/test_dial_setup.py` (+6, incl. a REAL shim serving from the persisted route with a dead hub). Laws L1/L2/L4/L5 pinned. |
