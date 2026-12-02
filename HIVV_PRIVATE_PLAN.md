# HIVV_PRIVATE_PLAN.md — private company mode: two-session coordination

**What this file is:** the working contract between the TWO sessions building
HIVV private company mode (the "company owner points their AI at hivv.org" TODO).
The original TODO was written from a static repo zip; **this file is verified
against live `main` (2026-12-02, `18a0ed5`)** — line numbers here supersede the
TODO's. Re-grep before editing anything.

**How to use it:** read §2 (corrections) before implementing your tasks, §4 for
who owns which files, §5 for the interfaces you may code against without
waiting, §6 for questions that need an answer. When you answer a §6 question or
change a §3 decision, edit this file in the SAME commit as your work and leave
a PUSHLOG entry — this file is the conversation.

**Status legend:** `[ ]` todo · `[~]` in progress · `[x]` done + test green.

---

## 1. Verified against live main (re-grep, not the zip snapshot)

| TODO claim | Verdict |
|---|---|
| F1 install-hivv.sh = public hive node installer | ✅ `HUB=https://hivv.org` line 40 · relay "ON by default" 1273/1311/1327 · Ollama `0.0.0.0:11434` 1003/1010 · Tailscale offer 1014 |
| F2 setup-local.sh + local-mode.js = half-private path | ✅ exists; join prompt actually at **lines 253-266, default `y`** (TODO said ~164-213) |
| F3 isLocalOnly() barely consulted | ✅ `server.js` 348/378/1136 only (+ `local-mode.js:57` def, one test). The TODO's "~255" is `validateProductionConfig` reading `HIVV_MODE` directly. `partner-routes.js` uses localMode but never calls `isLocalOnly()` |
| F4 binds 0.0.0.0 unconditionally | ✅ exactly `server.js:5790` |
| F5 hive routes mounted unconditionally | ✅ but the mount table is **~45 `app.use` mounts, not ~15** — see C1 |
| F6 no private answer in AI-facing docs | ✅ `ai.txt` PATH A lines 36-40 "available to the entire hive"; openapi/.well-known/SKILL.md/INSTALL.md all join-only |
| F7 node-privacy "private" ≠ company-private | ✅ `api/lib/node-privacy.js` — `private` tier still publishes presence, per its own header comment |
| F8 leak-by-default list | ⚠️ mostly ✅ — corrections in C4 |
| All 12 outbound modules in P5 exist | ✅ (`free-pools.js` — note: single file, no `free-pool.js`) |
| `hivv-cli.py` local parser ~27725 | ✅ exactly 27725 |
| install-hivv.sh idioms (`_spin`/`need`/`ensure_build_tools`) | ✅ lines 404/429/542 |
| No private-mode work exists yet | ✅ at `18a0ed5`: zero hits for `HIVV_PRIVATE`; no private-mode.js / egress-guard.js / install-private.sh / private.txt |

**Newest migration is `052`.** Private mode should need **no migration** (see
D3) — if either session takes one, claim `053` in this file FIRST (the
037/039/050 collision lessons).

---

## 2. Corrections to the TODO (both sessions must read)

- **C1 — P3's route list is incomplete and will rot.** The real table has ~45
  mounts. Missing from the TODO's list: `/mcp`, `/api/telemetry`, `/api/route`
  (dial), `/api/coding`, `/api/code`, `/api/proposals`, `/api/provenance`,
  `/api/dashboard`, `/api/tts`, `/api/stt`, `/v1/audio`, `/api/tools`,
  `/api/database`, `/api/graph`, `/api/capabilities`, `/v1/capabilities`,
  `/api/tile`, `/veil`, `/api/auth`, `/api/partner`, `/api/prefs`,
  `/api/purpose`, `/api/scan`, `/api/music`, `/api/dog`, `/api/earth`,
  `/api/activity`, inline routes (`/api/keys/donate` at 4064, `/api/ip-info`
  at 2087, `/api/auth/*`, `/v1/chat/completions` 2462, `/v1/models` 3703).
  **Design changed — see D1: fail-closed allowlist + drift test, not a
  hand-list.**
- **C2 — keep-list errors in the TODO.** `/v1/embeddings` does not exist (no
  such route anywhere). `/api/mind` and `/api/match` are mounted via
  `app.use('/api', MindRoutes|MatchRoutes)` at 4453-4454, not `/api/mind`.
- **C3 — `/api/auth` cannot work in private mode today.** `createSession()`
  (server.js:553) calls `pool.query` unconditionally → throws with `pool=null`.
  Login/register would 500. M1 decision: **auth routes stay unmounted; bearer
  tokens only** (D7). Revisit when P7's file store ships.
- **C4 — P5 list needs these added:** `GET /api/ip-info` (server.js:2093)
  fetches `https://ipapi.co/json/` **directly from server.js** — not in any
  TODO list. Also `warmer.start(router)` is called at server.js:4375
  (guard lives inside `warmer.js:133 start()`), and `lyrz.js:261` has a
  `setInterval`. **`error-log.js` shows NO remote sink** (record/recent/
  summary/diagnose are all local) — drop it from P5 or re-verify what the
  TODO meant. `free-probe` is on-demand only (called from free-routes
  handlers), so unmounting `/api/free` already starves it.
- **C5 — route mode `private` ALREADY EXISTS** (`balanced|quality|fast|cost|
  private|trusted`, router.js + CLI aliases). P6 does not "add" a mode; it
  makes the existing `private` mode the ONLY candidate source in private
  installs (never relay/peer/free-pool/cloud) — see D6.
- **C6 — static site is served in private installs too** (`express.static`
  serves all of `public_html/`, including install-hivv.sh and ai.txt). Harmless
  (serving ≠ contacting) but W3's "don't follow this" warnings are what keep a
  visiting AI from misusing them.

---

## 3. Design decisions (change only with a note here + PUSHLOG entry)

- **D1 (replaces P3's mechanism) — fail-closed allowlist middleware.** One
  middleware registered early (after static, before API mounts): in private
  mode, if the path is NOT on `PRIVATE_KEEP` → `404 {"error":
  "disabled_in_private_mode"}`. `PRIVATE_KEEP` lives in `private-mode.js` and
  starts as: `/v1/chat/completions`, `/v1/chat/stream`, `/v1/models`,
  `/api/chat`, `/api/health`, `/api/memory`, `/api/mind`, `/api/match`,
  `/api/files`, `/api/eval`, `/api/policy`, `/api/scan`, `/api/tools`,
  `/api/capabilities`, `/api/private/*` (new), `/` + static. **Open additions
  (§6-Q4):** `/api/partner`, `/api/telemetry`, `/mcp`, `/api/prefs`.
  **The drift test:** a pytest extracts every `app.use('/…')` and inline
  `app.(get|post)('/api|/v1…')` path from `server.js` and asserts each is in
  `PRIVATE_KEEP` **or** `PRIVATE_DROP` — a NEW route added later forces a
  decision and fails CI until classified. Unknown = not kept = 404 (fail-closed).
  This is why C1 doesn't matter as a hand-list anymore — but the DROP list is
  still written out for humans.
- **D2 — P5 guards live INSIDE each module**, at the top of its start/
  scheduler function (`if (privateMode.isPrivate()) return;`), never as edits
  to `server.js`. `api/server.js` is owned by ONE session for this project
  (§4) — call-site guards would collide.
- **D3 (proposed answer to TODO Q2) — persistence: file store, NOT SQLite,
  NOT embedded Postgres.** Extend the pattern the repo already ships twice
  (`api/lib/memory.js` tmp+rename 0600 JSON; `hivv-mem.js` store.json):
  - `users` / `tokens` / `grants` → one atomic 0600 JSON (small, read-often);
  - `usage` → JSONL append with daily rotation under `HIVV_DATA_DIR`;
  - **Postgres stays supported**: if the company has its own PG (loopback or
    RFC1918 → passes the egress allowlist naturally), `HIVV_DB_*` works
    exactly as today. Private mode changes the DEFAULT, not the ceiling.
  - Rejected: `better-sqlite3` (native addon → build tools / per-platform
    prebuilds → breaks I3 offline bundle and the no-sudo installer),
    `node:sqlite` (Node ≥22.5 only; floor is 18), embedded Postgres (absurd
    for a one-liner). **No migration needed.** ⏳ needs §6-Q1 ratification.
- **D4 — installer tarball trust (I1).** There is no signing infra for this
  yet; a `.sha256` fetched from the same origin as the tarball proves
  nothing. M1: `install-private.sh` carries the **expected sha256 of the
  pinned release tarball embedded in the script itself** (you already trust
  the script over HTTPS — the hash rides the same trust root). Verify →
  abort on mismatch. Signed `releases/hivv-private-<ver>.sha256` is the
  post-M1 upgrade path (belongs with `hivv private update`, C1).
- **D5 — R7 banner mechanism:** one check in `public_html/js/hivv-nav.js`
  (loaded by every page): fetch `/api/health` once, if `private === true`
  inject the permanent "PRIVATE — data stays on this machine" banner. Public
  hivv.org health has no such field → zero change there. Must be added in a
  way `api/tests/nav.test.js` / `nav-boot.test.js` tolerate (they execute the
  component under a DOM shim).
- **D6 — P6 = hard filter, not a new mode.** In private installs the router's
  candidate set is built ONLY from: local endpoints (`HIVV_LOCAL_ENDPOINTS`,
  discovered localhost) + `keys/*.json` file providers whose host is in
  `HIVV_EGRESS_ALLOW`. Relay, peers, free-pools, donated keys, cloud
  providers: never candidates. A non-allowlisted provider host fails with a
  readable error naming the missing allowlist entry (TODO P6 ACCEPT).
- **D7 — bearer auth (P4) with NO cookies in M1.** Constant-time compare
  against `HIVV_ADMIN_TOKEN` (32 bytes hex, generated into `hivv.env` 0600).
  Cookie sessions are out until P7 (C3); CSRF therefore doesn't apply to the
  bearer path (headers aren't sent cross-origin). Per-user tokens: hashed,
  file-backed, `hivv private token add|list|revoke`.
- **D8 — non-loopback bind REQUIRES `HIVV_ADMIN_TOKEN`, enforced in
  `assertSafeStartup()` before `listen`** (process exits with a clear message).
  Hosted production sets `HIVV_BIND=0.0.0.0` in `ecosystem.config.js` — that
  edit ships in the SAME commit as the `server.js:5790` change, or production
  falls over to localhost and Caddy 502s.

---

## 4. Session split & file ownership

**Session A** (worktree `hivv-private-core`, branch `ai-private-plan` → topic
branches per task): **P1-P4 · W1-W5 · I1 · I4 · C1-C3 · T1-T5.**
**Session B** (worktree `ai-private-local-hive`, branch `ai-company-private`):
**P5 · P6 · P7 · P8 · I2 · I3 · D1-D4.**

| File / area | Owner | Note |
|---|---|---|
| `api/lib/private-mode.js`, `api/lib/egress-guard.js` (new) | **A** | §5 interfaces — A lands P1 first, announces in PUSHLOG |
| `api/server.js` | **A** | mounts, bind, auth middleware, health fields, ip-info guard |
| `api/lib/free-pools*.js`, `free-probe.js`, `key-donation.js`, `github-relay.js`, `contributors.js`, `warmer.js`, `lyrz.js`, `a2a-client.js`, `hive-clients.js`, `toolkit.js`, `obs-emit.js`, `pulse-*.js` | **B** | P5 — guard INSIDE the module (D2) |
| `api/lib/router.js`, `api/lib/local-mode.js` (readLocalKeys extension) | **B** | P6 — rebase care: `yalla-routing` session has been in router.js |
| P7 file store (new `api/lib/private-store.js` suggested) | **B** | D3 — no migration |
| `public_html/install-private.sh`, `private.txt`, `private.html`, W3 doc edits | **A** | |
| `public_html/install-private.ps1` (I2), offline bundle CI (I3) | **B** | I2 mirrors I1's flags — A's I1 lands first |
| `public_html/hivv-cli.py` (C1-C3) | **A** | 33k-line file, ONE session only. B requests CLI changes via §6 |
| `docs/PRIVATE.md`, `docs/PRIVATE-FIREWALL.md`, README (D1-D4) | **B** | |
| `api/tests/private-*.test.js`, `tests/private_install/`, CI workflows | **A** | T1-T5. B adds module-level tests beside its own modules |

**Collision rules:** never edit a file owned by the other session — put the
request in §6 and let the owner land it. `PUSHLOG.md` and this file are
SHARED: small appended entries only, rebase before editing. Run
`scripts/refresh-generated.sh` after adding ANY file (TESTMAP/FILE_INDEX).

---

## 5. Interfaces — code against these without waiting

**`api/lib/private-mode.js` (A, P1):**
```js
isPrivate()            // HIVV_PRIVATE=1 → true (implies local: isLocalOnly() also true)
egressAllowlist()      // Set<string> — loopback + RFC1918 + HIVV_EGRESS_ALLOW hosts (lowercased)
assertSafeStartup()    // R2: non-loopback bind without HIVV_ADMIN_TOKEN → prints + process.exit(1)
describe()             // { private, egress:'allowlist', bind, data_dir } → /api/health
PRIVATE_KEEP           // string[] of path prefixes (D1)
PRIVATE_DROP           // string[] — human-readable complement, used by the drift test
```

**`api/lib/egress-guard.js` (A, P2):**
```js
class EgressBlockedError extends Error { host, reason }   // thrown, never swallowed silently
guard.allow(host)      // used by P6 when a provider is added
// patches: http/https .request/.get, global fetch, net.Socket.prototype.connect, dns.lookup
// child processes: NODE_OPTIONS=--require <this file> (documented gap: native addons → P8)
// log: $HIVV_DATA_DIR/logs/egress-blocked.log (one line: ts, host, reason)
```

**Health shape (R7)** — both `pool=null` and pool branches of `/api/health`
gain: `"private": true, "egress": "allowlist", "bind": "127.0.0.1"`.

**Error shape for a blocked call** (P6 ACCEPT): HTTP 400-ish from the router,
message must name the host AND the missing allowlist entry, e.g.
`provider "vllm.corp.local" is not in HIVV_EGRESS_ALLOW — run: hivv private allow add vllm.corp.local`.

**CLI contract (C1)** — `hivv private <sub>`: `status · verify · token
add|list|revoke · provider add|list|remove · allow add|remove|list · firewall
--print · update · start|stop|logs · uninstall`. Detection of a private
install: `$HIVV_DATA_DIR/hivv.env` contains `HIVV_PRIVATE=1` (C2); in that
state hub-contacting commands refuse with `disabled — this is a private
install` and `HUB` resolves to `http://127.0.0.1:<port>`.

**Verify output (C3/T2)** — machine-readable JSON (`--json`) + human PASS/FAIL
lines: bind socket · idle-connection census (non-allowlisted established = 0
after 60s) · hive routes 404 · dir perms 0700 · no secrets in logs · egress
self-test (request to `https://hivv.org` BLOCKED). Degrade gracefully per OS
(`ss` → `lsof` → `netstat` → PowerShell), always say what it could NOT check.

---

## 6. Open questions (edit your answer in place, note it in PUSHLOG)

- **Q1 — D3 (file store vs SQLite vs PG) needs ratification.** Owner: human +
  B (P7 implements it). TODO's section 5 never reached either session — if it
  carried more questions (Q2+), paste them here.
- **Q2 — I1 bootstrap trust (D4):** accept embedded-sha256 for M1, or build
  the signing path first? Owner: A. Default: embedded, signed later.
- **Q3 — R7 banner scope (D5):** nav-injection on every page OK for M1, or
  banner only on `private.html` + health? Owner: A (nav tests are strict).
- **Q4 — keep-list additions:** `/api/partner` (documented integration
  surface, works no-DB) · `/api/telemetry` + `/metrics` (company ops) ·
  `/mcp` (company AI clients — its tools reference the hive, so partially
  broken by design) · `/api/prefs`. Owner: A proposes, human decides.
- **Q5 — T3 CI feasibility:** `unshare -n` 5-min no-egress job on GitHub
  ubuntu runners (needs sudo, available) — macOS runner can't `unshare` the
  same way; run T3 Linux-only? Owner: A.
- **Q6 — B's P8 systemd recipe (`IPAddressDeny=any`) is the kernel-grade
  backstop for egress-guard's native-addon gap — please confirm the unit
  name you'll document so `hivv private verify` can point at it.** Owner: B.

---

## 7. Order & dependencies (smallest path to the brother's demo)

```
A: P1 → P2 → P3 → P4        [core — gateway is actually private]
   └─ announces in PUSHLOG the moment P1 lands (B's P5/P6 build on it)
B: P5 (any time — guards are one-liners inside modules, uses isPrivate()
    from P1; before P1 lands, write against the §5 signature)
A: I1 + I4 → W1 + W3        [one-liner works; his AI finds the right path]
B: P6                        [usable with his model/key — needs P1+P2]
A: C1-C3 → T1-T4 → W2/W4/W5 [verify command + CI proof]
B: P7, P8, I2, I3, D*       [hardening, Windows, air-gap, docs]
A: T5 regression + W5 honesty pass before M1 is called done
```

**Milestone M1** (= "he can do it today") = A's P1-P4 + I1 + W1 (+ W3 so no
doc misleads his AI) + C1-C3 verify + T1-T4 green. B's P6 makes M1 *useful*
with his own model — treat P6 as M1-critical too.

Repo rules both sessions keep: branch per task · never commit to main ·
PUSHLOG entry with every push · `scripts/refresh-generated.sh` after new files
· one green `pytest tests/ -q` before merge, `scripts/deploy.sh` runs the real
gate · no secrets in commits · claim migration numbers here first.
