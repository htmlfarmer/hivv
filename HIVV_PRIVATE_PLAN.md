# HIVV_PRIVATE_PLAN.md — private company mode: two-session coordination

**What this file is:** the working contract between the TWO sessions building
HIVV private/company mode. Task ledger = **`HIVV_COMPANY_PRIVATE_TODO.md`**
(session B's file, "single source of truth" — do not fork a third TODO).
This file = decisions, corrections, ownership, integration seams.

**Status:** RECONCILED 2026-12-02 after session A discovered session B's
uncommitted parallel build. Two human decisions landed — see §0.
Verified against live `main` (`18a0ed5`); line numbers here supersede the
original zip-snapshot TODO. Re-grep before editing.

---

## 0. Reconciliation (read FIRST)

**What happened:** while A wrote this plan from the user's TODO copy, B built
a parallel implementation in worktree `ai-private-local-hive` from a NEWER
copy of the TODO (`HIVV_COMPANY_PRIVATE_TODO.md`, A0/A1 marked shipped).
Both sessions were about to build the same things under different names.

**B has (uncommitted, in their worktree):**
`api/lib/privacy-mode.js` (edition+mode resolver, 6 laws, 342-line test) ·
`api/lib/egress-policy.js` (classification library + guardedFetch — NOT
wired as a monkey-patch) · `api/routes/privacy-routes.js` (/api/privacy/*
+ /api/company/manifest) · server.js: privacyPosture() in /api/health,
mounts for /api/privacy + /api/company · router.js: _clampPrivacy (route
mode `private` used to map to privacy `hive` — a real bug, fixed) ·
`hivv company` CLI subcommand · `public_html/companies/` (installer
companies/install-hivv.sh, AGENTS.md, API.md, PRIVACY.md, manifest) ·
W3 doc edits (ai.txt, openapi.yaml, SKILL.md, .well-known/hivv.json +
new hivv-company.json) · nav.js +1.

**B has NOT done (these are A's, per human decision):**
- **P2** the egress MONKEY-PATCH — egress-policy.js is a library; nothing
  patches http/https/fetch/net/dns. Their own audit lists every outbound
  module but no enforcement exists yet.
- **P3** route unmounting / fail-closed 404 — all ~45 mounts still active.
- **P4** the bind — server.js still `app.listen(PORT, '0.0.0.0')` (their
  line 5823) and there is NO bearer-token middleware anywhere.
- **T1–T5** the private-mode/egress/route tests + install harness + CI.

**HUMAN DECISIONS (2026-12-02):**
1. **B's evolved contract is canonical.** `HIVV_EDITION=company` +
   `HIVV_PRIVACY_MODE=strict`, `companies/*` surfaces, `hivv company`
   CLI. **`HIVV_PRIVATE=1` survives as an ALIAS** the resolver honors
   (sugar for company+strict) — see D9. The original TODO's exact strings
   (`private.txt` one-liner etc.) are NOT built as a second surface; if a
   redirect stub helps discovery it is one file, not a fork.
2. **A fills B's gaps: P2 · P3 · P4 · T1–T5.** B keeps installer, CLI,
   docs (W-series), privacy-mode/egress-policy, router clamp, P5–P8.

**Land order (avoids the collision):** B lands their current batch FIRST
(it touches more files and is further along), **then A rebases P2–P4 on
top.** A's local commits already exist (see §8) — they wait for B's push.
Both sessions: PUSHLOG entry with every push; edit this file in the same
commit when your decisions change.

---

## 1. Verified against live main (re-grep, not the zip snapshot)

| Original TODO claim | Verdict |
|---|---|
| F1 install-hivv.sh = public hive installer | ✅ `HUB=https://hivv.org` L40 · relay "ON by default" 1273/1311/1327 · Ollama `0.0.0.0:11434` 1003/1010 · Tailscale 1014 |
| F2 setup-local.sh = half-private path | ✅ join prompt actually at **253-266, default `y`** (zip said ~164-213) |
| F3 isLocalOnly() barely consulted | ✅ server.js 348/378/1136 only; "~255" is validateProductionConfig; partner-routes uses localMode but never isLocalOnly() |
| F4 binds 0.0.0.0 unconditionally | ✅ exactly server.js:5790 on main (**5823 in B's tree**) |
| F5 hive routes mounted unconditionally | ✅ ~45 `app.use` mounts, not ~15 — see C1 |
| F6 no private answer in AI docs | ✅ but B's W3 batch now fixes this (ai.txt/openapi/SKILL/well-known) |
| F7 node-visibility "private" ≠ company-private | ✅ node-privacy.js header says so itself |
| F8 leak-by-default list | ⚠️ mostly ✅ — corrections in C4 |
| P5's 12 outbound modules exist | ✅ (single `free-pools.js`, no `free-pool.js`) |
| CLI local parser ~27725 · installer idioms | ✅ exactly 27725 · _spin/need/ensure_build_tools at 404/429/542 |
| No private-mode work existed | ✅ at plan-writing time; **B's uncommitted work arrived during §0** |

Newest migration on main = **052**. Private mode needs **no migration**;
if one is ever claimed, claim 053 HERE first (037/039/050 lessons).

---

## 2. Corrections to the original TODO (both sessions)

- **C1 — P3's route list was incomplete and rots.** ~45 app.use mounts —
  and **148 unique path registrations** once inline app.get/post handlers
  are counted (extraction: python3 tests/test_private_routes.py). The
  zip's list missed: /mcp, /api/telemetry, /api/route, /api/coding,
  /api/code, /api/proposals, /api/provenance, /api/dashboard, /api/tts,
  /api/stt, /v1/audio, /api/tools, /api/database, /api/graph,
  /api/capabilities, /v1/capabilities, /api/tile, /veil, /api/auth,
  /api/partner, /api/prefs, /api/purpose, /api/scan, /api/music, /api/dog,
  /api/earth, /api/activity + inline routes (/api/keys/donate @4064,
  /api/ip-info @2087, /api/auth/*, /v1/chat/completions 2462,
  /v1/models 3703) + ~65 more (admin/nodes/public/system/errors/bee/...).
  **All 148 are now classified (40 KEEP · rest DROP · 2 NEUTRAL) — D1's
  fail-closed allowlist + drift test shipped as tests/test_private_routes.py
  (11 tests, green).**
- **C2 — keep-list errors:** /v1/embeddings does not exist; /api/mind and
  /api/match mount via `app.use('/api', …)` at 4453-4454.
- **C3 — /api/auth cannot work without a DB:** createSession() (server.js
  :553) calls pool.query unconditionally → throws at pool=null. Bearer-only
  in M1 (D7); their A2 (Postgres for company) makes real auth possible
  later.
- **C4 — P5 list additions:** GET /api/ip-info (server.js:2093) fetches
  https://ipapi.co/json/ directly from server.js; warmer.start called at
  4375 (guard belongs inside warmer.js:133); lyrz.js:261 setInterval;
  **error-log.js has NO remote sink** (drop it from P5); free-probe is
  on-demand only (unmounting /api/free starves it).
- **C5 — route mode `private` already existed** and mapped to privacy
  `hive` ("no cloud" ≠ "no network") — B's router clamp fixes this; A's
  P6-era assumptions should read B's _clampPrivacy first.
- **C6 — static site still serves everything** (express.static, all of
  public_html, incl. install-hivv.sh + ai.txt). Serving ≠ contacting; the
  doc warnings (B's W3) are what stop a visiting AI from misusing them.- **C7 — TTS/STT are LOOPBACK, not external.** tts-routes.js /
  stt-routes.js / transcriptions-routes.js all proxy to **127.0.0.1:3013**
  — they moved from the zip's implicit DROP to KEEP (voice chat works in
  private mode; egress-guard allows loopback anyway).
- **C8 — express.static does NOT serve dotfiles** (verified live: 404).
  Production gets /.well-known/* from **Caddy**; a private install has no
  Caddy, so .well-known/hive.json etc. 404 through the gateway — only the
  explicit agent-card routes answer. **B's W4 note:** if
  hivv-company.json must be readable FROM the private box (not just from
  hivv.org), it needs an explicit route or dotfiles:'allow' — otherwise
  fine, since agents read it from hivv.org's Caddy.
- **C9 — startup/DB noise in private mode (partly fixed, one left for B):**
  [AUTH] bridge/bearer lookup warnings per request → **fixed by A**
  (server.js skips the DB principal lookup when private — the gate already
  validated the token; verified 0 lines after 2 requests). [GEO] hub
  location lookup failed: ip-api.com blocked fires ONCE at startup from
  **router.js:1147** — the egress guard catches it (no leak, lands in
  egress-blocked.log) but P5 should guard the call site — **DISCHARGED**
  2026-12-03 by A: detectHubLocation() now skips when the privacy posture
  has no public hive OR has failed (plan C9/T3).
- **C11 — DEPLOYS MUST BE SERIALIZED (found live 2026-12-03).** Two
  sessions ran scripts/deploy.sh on the same box concurrently: the second
  session's `git reset` made `.github/workflows/no-egress.yml` vanish
  MID-TEST, so the first deploy's gate failed with a FileNotFoundError it
  did not cause, rolled back, and its rollback health-poll raced the
  other session's restart ("ROLLBACK DID NOT RESTORE HEALTH"). The
  reflog told the whole story (merge → reset → reset → merge). The gate
  itself was otherwise green. **Before starting a deploy: `ps aux | grep
  deploy.sh` must show only yours.** scripts/deploy.sh has no lock —
  flagging here rather than editing a PROTECTED path.
- **C10 — sendFile 404s from any dot-directory path (found via T2,
  pre-existing).** `send`'s containsDotFile() checks EVERY segment of the
  ABSOLUTE path — a gateway run from `~/.local/...` (or any path with a
  dot-dir) 404s ALL sendFile pages (/docs, /dashboard, /status,
  /account, /connect, and even 404.html) because `.local` reads as a
  dotfile and dotfiles:'ignore' is the default. express.static escapes it
  (it feeds RELATIVE url parts), which is why static pages worked while
  the pretty-URL routes died — and why pristine-from-/tmp passed while
  this worktree failed (misattributed to P3+P4 until the stack pointed at
  send/index.js:468). **Fixed in server.js: all 10 sendFile calls pass
  `{ dotfiles: 'allow' }`** — safe because every path is a fixed internal
  constant (no user input; send's `..` traversal check still applies).
  **Follow-up DISCHARGED 2026-12-03:** grepped the whole api/ tree —
  there is NO sendFile outside server.js (files-routes serves buffers/
  text via res.send, no path walk). The bug was confined to the 10
  server.js calls, all fixed. No other module needs the option.

---

## 3. Design decisions (change only with a note here + PUSHLOG entry)

- **D1 (P3 mechanism, A) — fail-closed allowlist middleware**, registered
  after static, before API mounts: private ⇒ path not on `PRIVATE_KEEP`
  ⇒ `404 {"error":"disabled_in_private_mode"}`. `PRIVATE_KEEP` starts:
  `/v1/chat/completions`, `/v1/chat/stream`, `/v1/models`, `/api/chat`,
  `/api/health`, `/api/privacy`, `/api/company`, `/api/memory`,
  `/api/mind`, `/api/match`, `/api/files`, `/api/eval`, `/api/policy`,
  `/api/scan`, `/api/tools`, `/api/capabilities`, `/api/private/*`,
  `/` + static. **Drift test:** extract every route registration from
  server.js, assert each is classified KEEP or DROP — a new route forces a
  decision or CI fails. Unknown = not kept (fail-closed).
- **D2 (P5, B) — guards live INSIDE each module** (`if (company) return;`
  at the top of its start/scheduler fn), never as server.js edits. The
  egress patch (A's P2) makes leaks impossible; these make them quiet.
- **D3 — persistence: SUPERSEDED by B's A2 decision.** Their TODO records
  *"company requires Postgres"* and their installer ships "its own
  PostgreSQL on company hardware". **Postgres it is** — the original
  TODO's Q2 (SQLite vs embedded PG) is thereby answered: neither.
  (A's earlier file-store proposal is dropped; `hivv-mem.js`'s file store
  still covers law-5 local mode where pool=null.)
- **D4 — installer tarball trust (B's A1):** no signing infra yet; a
  `.sha256` from the same origin as the tarball proves nothing. Embed the
  expected tarball sha256 IN the script (same trust root as the HTTPS
  script itself). Signed releases/ + `hivv private update`-style diff view
  is post-M1.
- **D5 — R7 banner:** one check in `js/hivv-nav.js` (loaded by every
  page): fetch health once, `privacy.ok && edition==='company'` ⇒ inject
  "PRIVATE — data stays on this machine". Public hivv.org reports edition
  `global` ⇒ zero change there. Must survive nav.test.js / nav-boot.test.js
  (they execute the component under a DOM shim). **Owner: B** (their nav.js
  edit already exists).
- **D6 (P6-era, B) — clamp, don't new-mode:** B's _clampPrivacy already
  does this: requested privacy is clamped to the edition ceiling, never
  widened; strict box ⇒ every request ends `company_private`.
- **D7 (P4, A) — bearer auth, NO cookies in M1.** Constant-time compare vs
  `HIVV_ADMIN_TOKEN` (32B hex, generated into hivv.env 0600). Cookie
  sessions arrive with B's A2 Postgres work; CSRF doesn't apply to bearer
  (headers aren't sent cross-origin). Exemptions: static files + dropped
  paths (404 before auth) + `GET /api/health` (liveness must answer for
  the installer's verify; it leaks nothing a token would protect — it
  reports posture, not data).
- **D8 — non-loopback bind REQUIRES `HIVV_ADMIN_TOKEN`** in
  `assertSafeStartup()` before listen (exit with a clear message).
  Hosted `ecosystem.config.js` sets `HIVV_BIND=0.0.0.0` in the SAME
  commit as the listen-line change or Caddy 502s behind localhost.
- **D9 (new, human decision 1) — naming integration.** B's
  `privacy-mode.js` is THE resolver (their L1: one reader of the env).
  **B adds the alias:** `HIVV_PRIVATE=1` ⇒ edition=company,
  privacy_mode=strict inside `resolve()`. A's `private-mode.js` keeps ONLY
  the enforcement annex their module doesn't have — `PRIVATE_KEEP`/
  `PRIVATE_DROP`/`isKeptPath()` (D1) + `assertSafeStartup()` (D8) +
  `egressAllowlist()` parsing — and its `isPrivate()` delegates to
  `privacy-mode.current()` once B's module is on main (fallback: the env
  read, so A's tests stay green pre-merge). **Never two resolvers.**
- **D10 — health shape defers to B.** Their `privacyPosture()` already
  reports edition/privacy_mode/bind/external_egress/public_hive/cloud_ai/
  telemetry in every /api/health branch — that SATISFIES R7. A does NOT
  add `private/egress/bind` fields (avoids the merge conflict on lines
  1103-1168). `hivv company verify-privacy` reads `privacy.*`.
- **D11 — egress layering, two modules on purpose.** `egress-policy.js`
  (B) = classification vocabulary (E1-E5: names the refusal — `blocked:
  cloud_ai` — and keeps content out of logs). `egress-guard.js` (A) = the
  ENFORCEMENT patch (monkey-patch, first require in server.js) which
  consults egress-policy for the verdict/reason when both are on main
  (A's guard already implements the same laws standalone: fail-closed,
  loopback+RFC1918+allowlist, async-error-never-sync-throw, local
  0600 log of host+reason only). One decision point, two layers: policy
  classifies, guard enforces.

---

## 4. Session split & file ownership (RECONCILED — supersedes the pre-§0 split)

**Session A** (worktree `hivv-private-core`, branch `ai-private-plan`):
**P2 · P3 · P4 · T1–T5.** — the enforcement B does not have.
**Session B** (worktree `ai-private-local-hive`, branch `ai-company-private`):
**installer (I1-I3) · CLI (C1-C3, `hivv company`) · docs (W1-W5) ·
privacy-mode.js · egress-policy.js · privacy-routes · router clamp ·
P5 (module guards) · P6-P8 · D1-D4 · health posture · D5 banner.**
Their task ledger: `HIVV_COMPANY_PRIVATE_TODO.md`.

| File / area | Owner | Note |
|---|---|---|
| `api/lib/egress-guard.js` (new, exists) | **A** | P2 — lands AFTER B's push (rebase) |
| `api/lib/private-mode.js` (new, exists) | **A** | enforcement annex only — D9 |
| route gate middleware + drift test (server.js ~334) | **A** | P3 — one insertion, after B rebases |
| bind + assertSafeStartup + bearer middleware (server.js 5823 + new) | **A** | P4 — D7/D8; health stays B's (D10) |
| `api/lib/local-mode.js` (isPrivate implies local + hive-join off) | **A** | already edited; 2-line change, low conflict |
| `api/lib/privacy-mode.js`, `egress-policy.js`, `router.js`, `routes/privacy-routes.js` | **B** | A never edits; reads them |
| `api/server.js` health block + /api/privacy|company mounts | **B** | A touches only: 1st require, gate @~334, listen @5823, auth |
| `public_html/companies/**`, `hivv-cli.py` (33k lines!) | **B** | A NEVER edits hivv-cli.py |
| `ai.txt`, `openapi.yaml`, `.well-known/*`, SKILL.md, nav.js | **B** | their W3 batch |
| `api/tests/private-mode.test.js`, `egress-guard.test.js` (exist, green) | **A** | 11/11 + 15/15 |
| `tests/private_install/`, CI workflows | **A** | T2/T3 target B's companies/install-hivv.sh |

**Collision rules:** never edit a file the other owns — request it in §6.
`PUSHLOG.md` and this file are SHARED (append-only, rebase before edit).
Run `scripts/refresh-generated.sh` after adding ANY file — and **`git add`
new tests BEFORE regenerating`** (gen_testmap uses `git ls-files`; an
untracked test is invisible to the map, which is how A's fresh index went
red twice).

---

## 5. Interfaces — code against these without waiting

**B's `api/lib/privacy-mode.js` (canonical resolver):**
`resolve()` / `current()` → `{ edition, privacyMode, profile, egress:{mode},
hive:{enabled}, cloud:{enabled}, telemetry:{enabled}, bind:{host}, failed?,
error? }` · `status()` for /api/privacy/status · laws L1-L6 in their
header (ONE resolver · fail closed · strict is sticky · company never
joins · deny by default · reported not asserted). **After D9:** also
honors `HIVV_PRIVATE=1`.

**A's `api/lib/egress-guard.js` (P2, tested 15/15):**
`EgressBlockedError{host,reason}` · `install()` (idempotent, inert
unless company-mode) · `checkHost(host)` (true | Promise, sync-throw only
for literal public IPs at the decision layer — the PATCH never throws
sync) · `allow(host)` (P6 seam) · `isPrivateIp` · `stats()` →
`{installed, private, blocked, allowed_extra}` · patch set: http/https
`.request/.get`, `globalThis.fetch`, `net.Socket.prototype.connect`
(handles the normalized `[{port,host},cb]` array form — found live when
`net.connect(443,'1.1.1.1')` CONNECTED), `dns.*` (callback+promise
styles; guard resolves via a PRISTINE captured `dns.lookup` — calling the
patched one recursed). Log: `$HIVV_DATA_DIR/logs/egress-blocked.log`
0600, host+reason only. **Next step (D11):** consult egress-policy.classify
for the reason when both modules are on main.

**A's `api/lib/private-mode.js` (enforcement annex, tested 11/11):**
`isPrivate()` (→ delegates to privacy-mode after merge, D9) ·
`PRIVATE_KEEP` / `PRIVATE_DROP` / `isKeptPath()` (fail-closed, D1) ·
`assertSafeStartup()` (D8 — loopback always ok, non-loopback needs 32+char
token, no-op when not private) · `egressAllowlist()` (Set, lowercase,
`*.suffix` wildcards) · `bindsLoopbackOnly()`.

**Health (B's, do not duplicate):** `privacy: privacyPosture()` in all
three /api/health branches.

**Error shapes:** blocked call ⇒ readable message naming the host AND the
missing allowlist entry (e.g. `provider "vllm.corp.local" is not in
HIVV_EGRESS_ALLOW — run: hivv company …`). Route gate ⇒ 404
`{"error":"disabled_in_private_mode"}`. Auth ⇒ 401 (constant-time).

---

## 6. Open questions (edit your answer in place, note it in PUSHLOG)

> **The prioritized REMAINING-WORK table now lives in `HIVV_BACKLOG.md`
> §P** (P5–P8 · I3 · I4 · C2 · D2 · D3 · A6.4/A6.7 — with owners, why-
> vital, and the pointers into B's A-numbers). This section keeps only the
> decision-level questions.

- ~~Q1 — D9 alias~~ ✅ **DONE 2026-12-03** (A, at the merge):
  `HIVV_PRIVATE=1` → company+strict inside `resolve()` — injected when the
  mode is unset, contradictions rejected L2-style, edition injected when
  unset so controlled works; 4 tests (privacy-mode 27/27).
- ~~Q2 — B lands first~~ ✅ **DONE**: B pushed and merged to origin/main;
  A merged it into `ai-private-plan` (server.js auto-merged; PUSHLOG
  reconciled date-descending; generated files regenerated).
- **Q3 — T2 target:** A writes `tests/private_install/` against
  `public_html/companies/install-hivv.sh` (not a fork). If B renames it,
  note here. Owner: A.
- **Q4 — P5 module guards** (free-pools, key-donation, warmer, lyrz,
  a2a/hive-clients, toolkit, github-relay, contributors + the ip-info
  fetch at server.js:2093): still B's per the split; A's P2 makes them
  belt-and-braces. Owner: B (or ask A).
- **Q5 — T3 CI feasibility:** `unshare -n` 5-min no-egress job on GitHub
  ubuntu runners (sudo available); macOS runner can't → Linux-only job?
  Owner: A.
- **Q6 — P8 systemd unit name** (`IPAddressDeny=any`) — B documents it,
  then `hivv company verify-privacy` should point at it. Owner: B.
- **Q7 — original section 5 of the user's TODO never reached either
  session.** Its Q2 is now answered by D3 (Postgres). If more questions
  surface, paste them here. Owner: human.

---

## 7. Order & dependencies

```
B: land current batch (privacy-mode, egress-policy, router clamp,
   health posture, installer, CLI, docs) → PUSHLOG "landing"
A: rebase → P2 wiring (egress-guard 1st require + D11 consult) →
   P3 route gate + drift test → P4 bind + assertSafeStartup + bearer →
   local-mode already done → T1 (3 test files, extend existing) →
   T2 harness on B's installer → T3 no-egress CI → T4 eval of B's
   AI-facing doc → T5 regression (public installer + hosted unchanged)
B: P5 module guards (quiet) · P6 provider UX · D5 banner · P7/P8, I2/I3
Both: M1 = A's enforcement + B's installer/CLI/docs, all green
```

**M1 ("brother can do it today") = B's installer+CLI+docs + A's P2-P4 +
T1-T5.** Repo rules both keep: branch per task · never commit to main ·
PUSHLOG every push · refresh-generated after new files (git add first!) ·
one green `pytest tests/ -q` before merge (deploy.sh runs the real gate) ·
claim migration numbers here first · no secrets.

## 8. A's local commits (held for B's landing)

`ai-private-plan` branch, worktree `hivv-private-core`:
1. `498b57b` docs(plan): this file + PUSHLOG + regenerated indexes.
2. `6c8f3f0` P1+P2: private-mode.js, egress-guard.js, local-mode
   implication, 2 test files (11/11 + 15/15 green) — PUSHED (branch only).
3. (pending) P3+P4 — DONE, evidence below; committing next:
   - route gate + bearer auth after express.static (D1/D7), veil self-
     declines, egress-guard installed as the FIRST require, listen line
     uses HIVV_BIND with private→127.0.0.1 default + assertSafeStartup
     before listen (D8), DB principal lookup skipped when private (C9).
   - tests/test_private_routes.py — 11 tests: all 148 server.js route
     registrations classified (40 KEEP / 106 DROP / 2 NEUTRAL), auth-
     exemption pin, gate-order pin, bind pin, first-require pin, D9 pin.
   - LIVE SMOKE (private gateway, tmp data dir):
       LAN bind without token → exit 1 + FATAL message ✓
       listen socket 127.0.0.1 only; LAN IP refused ✓
       /api/health 200 no token · /api/relay|hive|keys/donate|nodes|
       ip-info|/mcp|/veil/space-hook → 404 ✓ · static / → 200 ✓
       POST /v1/chat/completions: no-token 401 · wrong-token 401 ·
       correct-token passes auth (503 = no model configured, honest) ✓
       fetch('https://hivv.org') → EgressBlockedError ✓, egress-blocked.log 0600 ✓
       [AUTH] per-request warnings: 0 after fix ✓
   - gates: mapped pytest 606 passed / 9 skipped · node 65/65 ·
     drift 11/11 · refresh-generated applied.
4. `b5af29f` T2 harness (all green) + sendFile dotfiles fix (C10).
5. `b18861d` **MERGE of B's batch** (server.js auto-merged; PUSHLOG
   date-descending; generated files regenerated).
6. `d32e596` D9 alias in privacy-mode.resolve() + T4 discovery contract
   (tests/test_private_docs.py 11/11) + W3 gaps (ai.txt PATH A/C
   warnings, INSTALL.md private section, sitemap /companies/).
7. `2ba6c01` T3 no-egress script + CI workflow + the last [GEO] guard
   (router.js detectHubLocation skips on failed posture too — C9).

**A's slice status (P2-P4 + T1-T5): ALL DONE.** Evidence: node
1293/1293 · drift 11/11 · T2 all green · T3 local PASS (kernel namespace,
empty egress log) · T4 11/11 · T5 local_install 49/49 · full pytest
2570 passed / 0 failed on the merge state · one final full gate runs on
the final tree before merge-to-main + deploy.
