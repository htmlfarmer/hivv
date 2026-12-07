# HIVV — MASTER TODO: Private, Company & Mesh (the whole conversation, one list)

**This is the single source of truth for everything in the "private / company /
mesh" workstream.** It consolidates every idea raised from the first message of
this conversation onward. Nothing here is lost; nothing is tracked twice.

| Related plan | What it holds |
|---|---|
| [`HIVV_PRIVATE_MESH_PLAN.md`](HIVV_PRIVATE_MESH_PLAN.md) | the full private-mesh architecture (9 phases, API groups, crypto) |
| `public_html/companies/AGENTS.md` | the AI-facing install guide (ships today) |
| `public_html/companies/PRIVACY.md` | the privacy architecture + egress matrix |

**Status legend**
- ✅ **SHIPPED** — in the code, tested
- 🚧 **PARTIAL** — started, with the gap named
- ⬜ **OPEN** — not started

---

# 🤝 HANDOFF — want to help? → [`HIVV_PRIVATE_HANDOFF.md`](HIVV_PRIVATE_HANDOFF.md)

> The short list of **what is left**, self-contained, each task naming the test
> that closes it — plus the parked list, the laws, and the known loose ends.
> **No permission needed**: branch, test, propose ([`CONTRIBUTING.md`](CONTRIBUTING.md#for-ai-agents)).
> Read and append [`PUSHLOG.md`](PUSHLOG.md) so the next session finds your work.

---

# ⏭ ACTIVE FOCUS (2026-12-06) → [`HIVV_FOCUS_C5_C10.md`](HIVV_FOCUS_C5_C10.md)

> The next stretch of work is **C5 memory network + C10 security testing +
> three vital items** (air-gap run · memory doors · memory ACLs), written as an
> execution list with a test named against every item.
>
> **Everything else in this file is PARKED** — deliberately deferred, with the
> reason recorded in [the parked table](HIVV_FOCUS_C5_C10.md#parked--everything-else-on-hold-with-a-reason).
> Parked ≠ deleted: every item below keeps its full description here, nothing is
> ticked, and the parked table says *why not now* for each one.
>
> This file remains the single source of truth for **every idea ever raised**.
> The focus file **selects** from it; it does not replace it. When a parked item
> is picked up, it moves back into active work here.

---

# ⚡ FINISH PLAN (2026-12-03) — every open item, in waves, nothing dropped

> The waves below are the execution order for "finish this file". Each open
> checkbox appears in EXACTLY one wave (this file's own law: nothing tracked
> twice). Descriptions stay with their items below; this is the order + owner.
> Owner **A** = ai-private-plan session · **M** = mesh session (holds Part C).

## Wave 1 — finish NOW (small, unblocked, high-value) · owner A

> **✅ 13/13 shipped (2026-12-04)** — every item is in a PR: A6.4 · A4.9 ·
> A4.6 · A2.5 → #121 (merged) · A5.18 · A5.19 · A1.12 · C2 → #126 (merged) ·
> I4 · D2 · D3 → #129 (merged) · A0.11 → #130 · P5 → the outbound-guards
> batch. **Wave 1 complete; Wave 2 is next.**

| Item | What | Why first |
|---|---|---|
| **A6.4** | `api/tests/company-privacy.test.js` — network-isolation suite (reuse `scripts/no-egress-check.sh` + the T2 harness: fake hub, no hivv.org/GitHub/cloud, works with NO internet) | PART D's #1 queue item; the proof battery the CLI verify implies |
| **A4.9** | `/api/public/*` topology leak — verify CLOSED by the private route gate (DROP'd) + pin with a test | A leak marked open that may already be shut — pin it either way |
| **A4.6** | `/api/partner/manifest` describes the installed edition (not just `local_first`) | A company must not advertise itself as a global-hive participant |
| **A5.18** | `agent-card.json` + `agent.json` advertise the private path | Discovery chain completeness — ai.txt/hive.json/SKILL done, these two still hive-only |
| **A5.19** | `companies/quickstart.json` — machine-readable copy-paste steps | Agents shouldn't parse prose |
| **A1.12** | `companies/README.md` + `checksums.txt` | The directory has no index or integrity file |
| **A2.5** | Credential-exposure audit test — response shapes never carry key material | Cheap test, closes a security checkbox |
| **A0.11** | Admin egress allowlist from a config FILE (not only the HIVV_EGRESS_ALLOW env) | Editing env files to allow one host is clumsy ops |
| **P5** (= B5 audit outstanding) | Default-off guards inside every outbound module | Enforcement exists (P2); this makes nothing even TRY |
| **C2** | CLI hub-refusal when HIVV_PRIVATE=1 — `hivv start` still heartbeats to hivv.org | 🔴 half the privacy promise |
| **I4** | setup-local.sh private-aware (join prompt default is y) | The clone on-ramp must not talk a private box into joining |
| **D2** | README: two labeled paths (public hive vs private company) | First thing a GitHub visitor reads |
| **D3** | AGENTS.md law: new outbound calls go through egress-guard + isPrivate() | Keeps P2 from eroding one PR at a time |

## Wave 2 — finish NEXT (medium, each its own PR) · owner A

> **✅ Wave 2 COMPLETE (2026-12-05, two sessions).** P6 → #143 · A1.15 →
> #143 · A6.7 → #143 · I3/A1.14 → #144+#145 (bundle published) · A5.20 ·
> A5.21 · A9.5 · A0.10+A0.12+P8 (recipes in `PRIVACY.md` §7 + detection
> `_detect_os_egress_profile`, 13 tests) · A6.6 (`DEPLOYMENT.md`, Docker
> built AND tested) · A7.1–A7.4 (company CI jobs · strict-no-egress ·
> malicious-outbound tests) · A1.13 (attestation + in-CI verify) · A2.8
> (SECURITY.md) · A2.7 (`backup-hivv.sh` + restore round-trip test).
> **RESOLVED 2026-12-06: A4.7/A4.8 shipped — Q4 decided (MCP + A2A KEPT).**

| Item | What |
|---|---|
| **P6** | `hivv company provider add` — 🔴 his second command |
| **I3 / A1.14** | Air-gapped bundle built + published (the guide promises it) |
| **A0.10 + A0.12 + P8** | OS egress profile: nftables/pf/Windows/systemd recipes + verify-privacy points at the unit |
| **A5.20** | companies/INSTALL.md · MCP.md · SECURITY.md |
| **A5.21** | OpenAPI generated from the routes (stops drift) |
| **A6.7** | Privacy-acceptance suite wired to CI |
| **A6.6** | Deployment matrix (Ubuntu · Debian · Windows · macOS · Docker · air-gapped) |
| **A9.5** | Privacy Observatory panel (posture + blocked attempts, legible to a human) |
| **A4.7 / A4.8** | ✅ MCP + A2A verified local-only — **Q4 DECIDED 2026-12-06**: `/mcp` and `/api/a2a` are KEPT. See A4.7 below for the reasoning and A4.8 for the auth finding. |
| **A1.15** | --with-llm wired (flag parses, body doesn't) |
| **A7.1–A7.4** | Company edition in Actions · installer matrix · strict-with-internet-off · malicious-outbound |
| **A2.7 / A2.8** | ✅ Automatic backups + encryption-at-rest — shipped twice over (their `backup-hivv.sh` + my `hivv backup`), roles documented in `BACKUPS.md` |
| **A1.13** | Signed release artifacts (⚠ needs signing accounts — may cap at sha256-pinned) |

## Wave 3 — EPICS (decompose into their own plans; multi-session, not one sitting)

**A2.9–A2.13** identity (users · RBAC · teams · hashing · sessions · audit · recovery · SSO) ·
**A3.5–A3.15** orchestration (LAN model allowlist · no auto-downloads · model metadata · local
failover · **company memory separation** · permissions · retention · local vector DB · provenance ·
the problem-solving system · privacy inheritance) · **A4.5** admin endpoints · **A6.5 / A6.8**
DB-isolation tests + security documentation · **A7.5–A7.10** migration/compat/generated-docs/signed-
release CI · **A8.5–A8.17** acceptance remainder (each maps to a wave-1/2/3 item) · **A9.1–A9.4,
A9.6–A9.7** full dashboard · **A1.16** encrypted backups · **Part C C1–C11** mesh — **owner M**
(mesh session; C0 shipped 2026-12-03, `b527ca5`).

**Claims:** A grabs Wave 1 + Wave 2 (PUSHLOG note on each push); M keeps Part C.
Wave 1 starts immediately after this commit.

---

# PART A — Company Private Edition

## A0 · Foundations ✅ shipped

- [x] **A0.1** `HIVV_EDITION` (`personal | company | global`) — `api/lib/privacy-mode.js`
- [x] **A0.2** `HIVV_PRIVACY_MODE` (`strict | controlled | open`)
- [x] **A0.3** Four profiles resolve: Personal Local · **Company Private** · Company Connected · Global Hive
- [x] **A0.4** **Fail closed** — contradictory config is a STARTUP ERROR, never a warning:
      `company+open` · `global+strict` · `strict + HIVV_HIVE_JOIN=1` · `strict + HIVV_CLOUD_MODE=enabled`
      · `strict + HIVV_TELEMETRY=enabled` · `strict + HIVV_EXTERNAL_TOOLS=enabled` · unknown edition/mode
- [x] **A0.5** **Strict is sticky (L3)** — no individual env var can widen it
- [x] **A0.6** **Company never joins the public hive (L4)** — whatever the mode
- [x] **A0.7** Egress contract: `api/lib/egress-policy.js` — deny-by-default, DNS-proof, content-free audit
- [x] **A0.8** Routing vocabulary: `local_only · company_network · company_private · hive · cloud`

### A0 — open

- [x] **A0.9** ✅ **Audit EVERY outbound call site** — SHIPPED, not by me.
      `api/lib/egress-guard.js` monkey-patches **http/https/fetch/net/dns
      BEFORE any module can open a socket**, and `api/server.js` line 6 calls
      `.install()` at the top of the file so nothing loads first. Plus
      `scripts/no-egress-check.sh` — a kernel-level proof the gateway runs with
      no network and seeks none. Built by the `ai-private-plan` session
      (PRs #105/#107). **This was the item I flagged as highest-value; it is
      closed.**
- [x] **A0.10** ✅ **OS-level egress profile** — SHIPPED 2026-12-05. Two halves:
      **recipes** in `PRIVACY.md` §7 (systemd `IPAddressDeny` · a concrete
      nftables uid-scoped chain that **logs** denials so they are auditable ·
      pf with its honest inbound-only limit · a Windows named egress rule) and
      **detection** in `hivv company verify-privacy` — `_detect_os_egress_profile()`
      probes systemd/nftables/iptables/netsh/socketfilterfw and reports
      **ACTIVE · NOT APPLIED · UNKNOWN** with the evidence behind it. Two
      laws, both tested (`tests/test_os_egress_profile.py`, 13):
      *configured ≠ active* (a unit file nobody started blocks nothing) and
      *layer UNKNOWN never claims layer none* ("we could not read it without
      root" is not "no enforcement exists"). 13 tests cover every platform
      branch through injectable seams, so no branch is merely believed in.
- [x] **A0.11** ✅ Administrator allowlist from a config file — SHIPPED 2026-12-04
      (PR #130): `privacy.json` now reaches the SOCKET guard through ONE
      parser (`private-mode.egressAllowlist` → `egress-guard.allowlistSet`),
      fresh per check so a revoke needs no restart.
- [x] **A0.12** ✅ **DNS-based and IP-based bypasses blocked at the OS layer** —
      SHIPPED 2026-12-05 in `PRIVACY.md` §7: an IP rule does not see a
      *resolver*, so denying IPs still lets a process ask a public DNS and
      dial the answer. The recipe closes both — systemd `DNS=10.0.0.53` +
      `Domains=~.` + `DNSSEC=yes` (route ALL lookups through the company
      resolver, refuse the rest) and an nftables rule permitting port 53 only
      to the company resolver then dropping it for the service uid.
      `IPAddressDeny=any` already covers the packets; this covers the lookup.

## A1 · Installer ✅ shipped (gaps named)

- [x] **A1.1** Dedicated installer **`public_html/companies/install-hivv.sh`**
      — separate from the public `install-hivv.sh` (which JOINS the hive)
- [x] **A1.2** `--company-private` posture is the DEFAULT of that script
- [x] **A1.3** Isolated layout: `/opt/hivv/app` · `/etc/hivv/hivv.env` (0600) · `/var/lib/hivv` (0700)
- [x] **A1.4** Full strict env contract written: edition · mode · db · bind · cloud · telemetry · tools
- [x] **A1.5** **Idempotent** — never drops a database, never overwrites secrets
- [x] **A1.6** **Never dead-ends** — prints the exact OS command if auto-install fails
- [x] **A1.7** **No sudo prompt** (`sudo -n` only) — pinned by test
- [x] **A1.8** **Air-gap ready** — `--bundle PATH` + `HIVV_COMPANY_MIRROR`
- [x] **A1.9** **Summary card distinguishes VERIFIED (probed) from CONFIGURED (written)**
- [x] **A1.10** `--dry-run` · `--uninstall` · `--port` · `--bind` · `--data-dir` · `--company NAME` · `--no-db`

### A1 — open

- [x] **A1.11** ✅ **`public_html/companies/install-hivv.ps1`** — the Windows twin.
      Same strict contract; ACLs instead of chmod, Scheduled Task instead of
      systemd, USER-scope env instead of a service file, same VERIFIED vs
      CONFIGURED checks including the real outbound probe. Pinned by a test
      asserting every installer the docs advertise actually ships.
- [x] **A1.12** ✅ `companies/README.md` · `checksums.txt` — SHIPPED (#126): the
      index lists every file, checksums verified both ways by test
- [x] **A1.13** ✅ **Signed release artifacts** + pinned versions + signature
      verification — SHIPPED 2026-12-05 WITHOUT a signing account (the table's
      ⚠): GitHub artifact attestation signs the bundle, `gh attestation verify`
      runs IN CI as a workflow step (a broken key fails there, not on the
      air-gapped box), sha256 file pins content; published on release v0.3.0
      (currently: sha256 when published, warn when not)
- [x] **A1.14** ✅ Downloadable **air-gap bundle** actually produced and published —
      SHIPPED 2026-12-05: `build-company-bundle.yml` (npm ci --omit=dev →
      `hivv-company-<tag>.tar.gz` + .sha256 + GitHub attestation + release
      assets on publish=true). The PROOF is `tests/test_airgap_bundle.py`:
      installs the bundle under `unshare -rn` (loopback only) with the
      gateway booting and all privacy verification passing — and it found
      three real bugs on the way (the dev-checkout fallback silently
      ignoring --bundle, tar chown EINVAL under a user namespace, and
      npm ci deleting a vendored tree).
      — **docs no longer advertise a URL that 404s** (they now show how to BUILD
      the bundle from a checkout); publishing signed bundles is still open
- [x] **A1.15** ✅ `--with-llm` wired — SHIPPED 2026-12-04: the prompt's
      default flips 3 (No) → 1 (llama.cpp) when the flag is set, so a
      scripted `curl … | bash -s -- --with-llm` actually installs (the
      offer still appears interactively — the help line says so).
- [x] **A1.16** ✅ **Encrypted backups + documented restoration** — SHIPPED
      2026-12-06: `hivv backup --passphrase-file` wraps the archive in
      **AES-256-CBC + PBKDF2 via openssl** (established, never hand-rolled),
      passphrase on **stdin** never argv (argv is world-readable in /proc).
      Restoration documented in `companies/BACKUPS.md` end-to-end. 7 tests,
      and the encryption ones are the point: the `.enc` contains **no
      plaintext** (grep-proven), a wrong passphrase **refuses and writes
      nothing**, and no passphrase refuses rather than guessing — encryption
      theatre would pass a weaker test than this.
- [x] **A1.17** ✅ **`HIVV_BIND_HOST` reaches the socket** — SHIPPED by the
      `ai-private-plan` session (`2c677de fix(private): bind truth`), and it is
      IN PRODUCTION: `server.js` now reads `HIVV_BIND_HOST` and the posture
      reports the EFFECTIVE bind rather than the configured one. The public
      installer's own default is still their call to make.

## A2 · Database & identity 🚧

- [x] **A2.1** Company edition requires a real PostgreSQL (`HIVV_DB_REQUIRED=1`)
- [x] **A2.2** `GET /api/company/manifest` — instance identity, ownership, endpoints
- [x] **A2.3** ✅ **`api/lib/company-instance.js`** — `instance_id`,
      `company_name`, `data_owner` — SHIPPED 2026-12-05. **The gap was
      half-wired config**: both installers already write `HIVV_COMPANY_NAME`
      into `hivv.env` (`--company` / `-CompanyName`) and **nothing in the
      gateway ever read it** — the operator named the company and the
      manifest reported nothing; `data_owner` was hardcoded `'self'` at the
      one call site, so it could never say anything else. The module is now
      the single reader, with three laws pinned by 7 tests:
      **I1 absent is NULL** (never a placeholder that reads as set) ·
      **I2 read-only** (no env mutation, and the posture file stays
      byte-identical after a read — the other side of A7.9) ·
      **I3 identity only** (`describe()` returns exactly three keys and
      carries no credential even when one is in the env). Manifest now
      reports `instance_id` + `company_name` + `data_owner` from the module;
      a source pin fails if `'self'` is hardcoded again. Verified:
      company-privacy 10/10 · plane 9/9 · privacy docs 38.
- [x] **A2.4** ✅ **`HIVV_BIND_HOST` honoured by `server.js`** + posture reports
      the effective bind — shipped in `2c677de`, live in production
- [x] **A2.5** ✅ Credentials never exposed through API responses — SHIPPED
      (#121): A6.4's battery sweeps every kept door's response for credential
      shapes (placeholder law inherited from scan_secrets)
- [ ] **A2.6** ⬜ Separate application DB credentials from administrator credentials
- [x] **A2.7** ✅ **Automatic, configurable backups** — TWO implementations
      landed a day apart and BOTH are kept, because they are complementary
      rather than duplicate (roles documented in `companies/BACKUPS.md`):
      **`companies/backup-hivv.sh`** (2026-12-05, another session) —
      standalone shell, runs before the CLI exists (air-gap bootstrap):
      files + `pg_dump` + **sha256 manifest** with a restore hint, LOCAL-ONLY
      (no outbound call — a backup that needs the internet is not one),
      `--dest`/`--keep` retention (default 14, oldest pruned), tested by
      `tests/test_company_backups.py`.
      **`hivv backup`** (2026-12-06) — the operator's day-to-day command:
      create · restore · list, **posture file first**, excludes `logs/` and
      `backups/`, **refuses a non-empty destination without `--force`**, and
      **encrypts** with `--passphrase-file` (that is A1.16), tested by
      `tests/test_backup.py` against a real round-trip.
      *Automatic* = the systemd timer in `BACKUPS.md` — a backup that only
      exists when someone remembers does not exist.
- [x] **A2.8** ✅ **Encryption at rest (documented OS/storage encryption)** —
      shipped twice over, in the two places an operator looks:
      `companies/SECURITY.md` "Encryption at rest" table (AES-256-GCM key
      material · LUKS · fscrypt · FileVault · BitLocker · cloud volumes ·
      backup targets + the honest boundary of what disk encryption does NOT
      protect) and `companies/BACKUPS.md` §*Encryption at rest* (the
      per-platform commands — `lsblk` · `fdesetup status` ·
      `manage-bde -status` — because a control nobody checks is a wish).- [ ] **A2.9** ⬜ **User management**: local admin · employee accounts · RBAC · teams
- [ ] **A2.10** ⬜ Modern password hashing · session expiry/revocation · scoped API tokens
- [ ] **A2.11** ⬜ Audit trail for admin changes
- [ ] **A2.12** ⬜ Recovery that does NOT require hivv.org
- [ ] **A2.13** ⬜ Optional company SSO — **disabled until explicitly configured**

## A3 · Private AI orchestration 🚧

- [x] **A3.1** **Routing `company_private`** with hard target filter + relay gate
- [x] **A3.2** **The clamp** — `any`/`hive` → `company_private`; tighter stays tighter
- [x] **A3.3** **No silent fallback** → `LOCAL_ONLY_VIOLATION` (503) naming what is missing
- [x] **A3.4** **Remote model discovery off** under strict
- [ ] **A3.5** 🚧 Local model discovery — existing probe covers localhost ports;
      **approved company LAN addresses** not yet an explicit allowlist
- [x] **A3.6** ✅ **No automatic model downloads** without administrator
      approval — VERIFIED + PINNED 2026-12-06, `tests/test_no_auto_download.py`
      (4 tests). Every path was traced, not assumed: `setup.sh` defaults
      `WITH_LLM=0` and only ever **hints** (`print_hint`) at an `ollama pull`;
      `--with-llm` flips the *prompt default*, it does not bypass the prompt;
      and `hivv llm setup` gates the fetch behind `_confirm("download … now?")`
      which **refuses a non-TTY without `--yes`** (the code's own law,
      L13614: every expensive step asks a human or demands --yes). The
      behavioural test runs the real command with stdin closed **and
      `https_proxy` pointed at a dead port**, so even a broken guard cannot
      pull 3 GB — a refusal means it held, anything else fails with no
      download having happened. One correction en route: the `[2/3]` step
      header prints *before* the ask, so its presence proves nothing — only
      "model not downloaded" + "download failed" absent do.
- [ ] **A3.7** ⬜ Show model name · quantization · context window · RAM/VRAM · throughput
- [ ] **A3.8** ⬜ Local model **failover without external fallback** (multi-model, intelligent routing)
- [ ] **A3.9** ⬜ **Company AI memory separation**:
      personal · team · department · project · company-wide · agent · operational
- [ ] **A3.10** ⬜ Permission-check EVERY memory read/write; employee isolation
- [ ] **A3.11** ⬜ Deletion · retention · export policies
- [ ] **A3.12** ⬜ Local vector DB + **local embedding models**
- [ ] **A3.13** ⬜ Memory inspection + provenance
- [ ] **A3.14** ⬜ **The problem-solving system**: identify problems · organise projects ·
      research internal info · analyse documents · generate proposals · assign tasks ·
      coordinate agents · measure progress · review outcomes · preserve knowledge
- [ ] **A3.15** ⬜ HIVV-MEMORY / MIND / MATCH / NET / GUARD / OBSERVATORY all inherit the privacy policy

## A4 · API separation 🚧

- [x] **A4.1** `GET /api/privacy/status` · `/api/privacy/egress` · `/api/privacy/audit`
- [x] **A4.2** `GET /api/company/manifest`
- [x] **A4.3** `/api/health` carries a compact `privacy` block
- [x] **A4.4** OpenAPI documents all four + a private-install section
- [ ] **A4.5** ⬜ `GET /api/company/{config,users,storage,backup/status,models,agents,projects}`
      (admin-authenticated)
- [x] **A4.6** ✅ **Partner surface describes the installed edition** — SHIPPED
      (#121): the manifest carries `edition` + `privacy_mode` from the one
      resolver (unknown on failed posture, never a guess) + two stable feature
      keys; contrast-tested personal-vs-company
- [x] **A4.7** ✅ **MCP works cleanly against a local-only node** — SHIPPED
      2026-12-06, and **the Q4 decision is made**: `/mcp` moved from
      `PRIVATE_DROP` to `PRIVATE_KEEP`. It was dropped for *"its tools
      reference the hive"*, but a local-only node needs MCP to be useful at
      all, and the protections already existed rather than being hoped for:
      the private bearer gate does **not** apply (`/mcp` is not `/api/*`), so
      MCP carries its own auth — no key = **anonymous visitor tier** (works
      with no database), a key with no backend = honest 503; every tool call
      runs `policy.gate` (strict refuses hive-shaped tools, allows local
      ones); the default bind is loopback. A tool that needs the hub FAILS
      with a reason — never a silent cloud substitution. Pinned by a LIVE
      test (POST against a real company gateway, the A9.5 lesson: a route
      list saying "kept" executes nothing) plus the counter-test that the
      hive doors around it still 404. 14/14 in company-privacy.
      (was: open, blocked on Q4 — the per-tool permission gating it asked
      for is `policy.gate`, already in front of every MCP tool call)
- [x] **A4.8** ✅ **A2A works locally** without hivv.org — SHIPPED
      2026-12-06, same call as A4.7: `/api/a2a` + the agent cards moved from
      `PRIVATE_DROP` to `PRIVATE_KEEP`. The wording that blocked it
      ("agent-to-agent federation") described the HIVE use; the door's
      purpose is agents talking to each other, which is exactly what a
      company box needs. **The auth finding is better than expected**: the
      private bearer gate DOES apply (`/api/a2a` starts with `/api/`), so a
      company install returns **401 without the bearer** — kept AND
      protected, rather than the anonymous-visitor tier A2A otherwise
      offers. Pinned live: no bearer → 401 (never `disabled_in_private_mode`),
      with bearer → the JSON-RPC endpoint answers; plus the agent card
      answering (it was route-only and 404ing, while its `.well-known`
      twin is static and served before the gate — a partition that listed
      the card as dropped while the door was kept would lie about itself).
- [x] **A4.9** ✅ **`/api/public/status` must not leak internal company topology**
      — SHIPPED (#121): closed by the private route gate (DROP → 404
      disabled_in_private_mode) and PINNED by A6.4's dropped-doors test

## A5 · Website & AI discovery 🚧 — the "point your AI at it" ask

### Shipped ✅

- [x] **A5.1** `public_html/companies/index.html` — the human page, added to the nav
- [x] **A5.2** `public_html/companies/AGENTS.md` — **the full guide an AI fetches**
- [x] **A5.3** `public_html/companies/PRIVACY.md` — egress matrix, layers, known limits
- [x] **A5.4** `public_html/companies/ARCHITECTURE.md` · `API.md` · `manifest.json`
- [x] **A5.5** **`ai.txt`** — `private_install` block at the TOP + config + guarantees + verify
- [x] **A5.6** **`.well-known/skills/hivv/SKILL.md`** — *"★ 100% Local & Private Company Setup — READ FIRST"*
- [x] **A5.7** **`.opencode/skills/hivv/SKILL.md`** — same section (repo-local skill)
- [x] **A5.8** **`.well-known/hivv.json`** — `private_install` block
- [x] **A5.9** **`.well-known/hivv-company.json`** — new dedicated discovery file
- [x] **A5.10** **`openapi.yaml`** — private-install description + 4 new paths + `Privacy` tag
- [x] **A5.11** **`api.html`** — *`6 Private / Company Install* with the two-installer warning
- [x] **A5.12** **`hivv company`** CLI — `status` · `privacy` · `verify-privacy` · `doctor`
- [x] **A5.13** Every surface **names both installers and says which is which**
- [x] **A5.14** Every surface says **never point company inference at `https://hivv.org/v1`**

### Open

- [x] **A5.15** ✅ **`cli.html`** — §5 now carries an amber callout: *this page is
      about JOINING the hive*, with the private installer + guarantees beside it
- [x] **A5.16** ✅ **`connect.html`** — 🔒 card: a private company instance never
      registers, heartbeats or bridges
- [x] **A5.17** ✅ **`index.html`** — 🔒 *Private Company HIVV* card in the explore grid
      (the homepage currently offers only hive-joining paths)
- [x] **A5.18** ✅ **`.well-known/agent-card.json`** + **`agent.json`** (another session) +
      **`hive.json`** (mine — `private_install` block: installer · config ·
      guarantees · verify · *"NEVER hivv.org/v1 for company data"*). All three
      now advertise the private path.
      — advertise the private path (they currently only describe the public hive)
- [x] **A5.19** ✅ **`companies/quickstart.json`** — landed by another session; now linked
      from `/companies/` and `AGENTS.md`
- [x] **A5.20** ✅ **`companies/INSTALL.md`** · **`MCP.md`** · **`SECURITY.md`** — all three
      shipped, linked from the page and the agent guide, and covered by a
      dead-link guard that now scans **all** of `public_html` (the two dead
      links found earlier both lived in files nobody had listed)
- [x] **A5.21** ✅ **drift stopped — but as a PIN, not a generator, and here is
      why.** Measured 2026-12-04: **504 registered routes, 39 documented,
      465 undocumented, 0 phantoms.** `openapi.yaml` is a curated PUBLIC
      surface (its own docstring: *"not an inventory"*). Generating all 504
      would explode a 39-path surface, bury the endpoints an integrator
      needs, and contradict `test_api_contract.py`, which asserts
      documented ⇒ registered *precisely because the spec is a subset*. The
      reverse direction is no better: *"documented or exempt"* needs a
      **465-entry exemption list** — unmaintainable by construction and
      rubber-stamped on every PR.
      **What actually rots silently is neither direction — it is SHRINKAGE:**
      an endpoint quietly dropped while the code still serves it, so an
      integrator following yesterday's docs gets a 404 and nobody notices.
      Shipped `tests/test_openapi_drift.py` + `tests/openapi_pin.py` (3 tests,
      canaried): the documented set is an explicit, reviewable pin; changing
      it must be a deliberate diff. Plus a subset guard (≤25% of routes) that
      fails loudly if anyone mistakes the spec for an inventory.
      **If the team ever WANTS full generation**, that is a design decision to
      make deliberately — not a drive-by.
- [x] **A5.22** ✅ Homepage explore-grid door for `/companies/` (added)

## A6 · Security verification & testing 🚧

- [x] **A6.1** `api/tests/privacy-mode.test.js` — **20 tests**: resolution · every rejection ·
      the clamp · company space · egress · DNS-proof · audit fields · discovery surfaces · installer contract
- [x] **A6.2** `hivv company verify-privacy` — probes the RUNNING gateway, never trusts the config
- [x] **A6.3** `PRIVACY.md` — threat notes, egress matrix, **known limits stated honestly**
- [x] **A6.4** ✅ **`api/tests/company-privacy.test.js`** — the network-isolation
      suite — SHIPPED (#121): spawns real gateways (company + forced-join +
      personal contrast), zero fake-hub connections across the whole battery,
      empty egress log, bearer matrix, runs in every CI cycle. Original:
      · does not contact hivv.org · GitHub · cloud AI · external embeddings · analytics
      · does not register a node · does not send prompts/documents/memory outward
      · no external model fallback · **keeps operating with NO internet**
      · reports unavailable services rather than silently substituting
- [ ] **A6.5** 🚧 **Database isolation tests** — the TESTABLE HALF shipped
      2026-12-06 in `tests/test_db_isolation.py` (3, skips honestly with no
      PostgreSQL per the local-first law): **the `pg_dump` path of
      `hivv backup` had never actually run** — every earlier test used
      `--no-db`, so the database half of a backup was unproven; it now dumps
      the real 161 MB database and the test asserts the archive carries a
      valid `db.sql` (`PostgreSQL database dump` + `CREATE TABLE` — a dump
      with no schema would restore to nothing). Plus the **clear-text
      footgun** found while writing it: an unencrypted archive contains
      `hivv.env`, which carries `HIVV_DB_PASSWORD` and `HIVV_ADMIN_TOKEN` —
      the command now WARNs in place, naming what is exposed and how to fix
      it, and the encrypted path deliberately does **not** warn (crying wolf
      trains people to ignore the warning).
      **Still open, and blocked honestly:** user permissions · employee
      isolation · document + memory access control — those need **A2.9**
      (user management) and **A3.10** (memory permissions), which are epics
      not yet built. "No public credentials present" needs a company DB to
      assert against (this box runs the public hive's).
- [x] **A6.6** ✅ **Deployment matrix** — SHIPPED 2026-12-05 as
      `companies/DEPLOYMENT.md`: six platforms with **what CI proves** kept
      separate from **what is documented** (a matrix with six earned ticks it
      never ran is worse than one with four honest ones). Air-gapped column
      rides I3's bundle (another session's PR #144). **Docker column is
      built AND tested, not claimed**: a `Dockerfile` at the repo root bakes
      the posture into ENV so a container that starts is already strict, and
      it was run — `HEALTH 200` in ~2s with **no** `HIVV_EGRESS_ALLOW`,
      reporting `edition=company · privacy=strict · hive=False · cloud=False`.
      Publish is `127.0.0.1` only; non-loopback needs a 32+ char
      `HIVV_ADMIN_TOKEN` or the gateway **refuses to start** (verified:
      bare run exits 1 with the exact fix message — fails closed, not open).
      Honest limits stated in the doc: no Debian runner (inferred from the
      ubuntu job), Docker Desktop paths untested, image CI job not wired yet.

- [x] **BUG FOUND BY BUILDING IT (2026-12-05)** — the egress-guard blocked
      the gateway's own **bind**. Node resolves a BIND host through the same
      `dns.lookup` the guard patches, and `isPrivateIp('0.0.0.0')` returned
      false — so a private gateway with `HIVV_BIND=0.0.0.0` (the Docker
      image, and any `--bind` install) logged *"running on 0.0.0.0:3011"*,
      fired the listen callback, and then **served nothing — no error, no
      crash**. A guard that blocks the socket it protects is worse than no
      guard: it fails silently behind a healthy-looking start.
      **Fixed** in `egress-guard.js`: `0.0.0.0/8` ("this network", RFC 1122)
      and `::` cannot leave the host, so they are not egress — as a connect
      target `0.0.0.0` means localhost. 3 new tests (23/23 green) incl. the
      regression itself (a server must LISTEN on 0.0.0.0 under the guard) and
      the anti-hole check (`1.1.1.1` still throws). The workaround
      `HIVV_EGRESS_ALLOW=0.0.0.0` was a config crutch for a wrong answer.
- [x] **A6.7** ✅ **Automated privacy acceptance wired to CI** — SHIPPED
      2026-12-04: `tests/private_install` has NO test_* functions, so
      pytest collected NOTHING from it — it is now INVOKED by a named
      CI step (local-install.yml, Linux), and the harness gained §11b:
      a CLEAN second company spawn (the main one carries HIVV_HIVE_JOIN=1
      ON PURPOSE, so its posture is rightly FAILED) runs
      `hivv company verify-privacy` — which exits 1 on any FAIL. The
      CLI's env-file search gained $HIVV_DATA_DIR/hivv.env (where
      setup-local.sh writes it), so a data-dir install verifies too.
- [x] **A6.8** ✅ **Security documentation**: threat model · data-flow diagram ·
      network egress — SHIPPED 2026-12-06 in `companies/SECURITY.md`. Threat
      model and network egress (§3 deny-by-default + the OS-level recipes)
      already existed; **the data-flow diagram was the missing third** and is
      now a section of its own: one ASCII diagram separating *solid = stays
      on the box* from *dashed = leaves only through an administrator's
      door*, with five reading rules — prompts never reach a non-local
      model (and a missing one fails honestly rather than substituting),
      memory/docs have **no outbound arrow at all**, what leaves is only the
      explicit allowlist, backups leave by hand, and the dashed lines are the
      entire attack surface. It names the three files that ENFORCE it
      (egress-guard · privacy-mode · the router's fallback refusal) so the
      diagram is a claim with its proof attached, not a drawing.
      matrix · auth model · encryption model · backup/recovery · update procedure ·
      incident response · known limitations

## A7 · CI & release 🚧 (A7.1–A7.4 shipped 2026-12-05)

- [x] **A7.1** Company Edition in GitHub Actions — `tests/private_install`
      (the company harness + `hivv company verify-privacy`) runs as a named
      step in `local-install.yml:189` (that was A6.7; it is also this).
- [x] **A7.2** Installer tested on Linux / Windows / macOS — the **company**
      installer now has its own jobs. `installers.yml` only ever exercised
      the PUBLIC pair (`install-hivv.sh`/`.ps1`); **nothing ran
      `companies/install-hivv.sh` in any workflow** — verified by grep before
      claiming. Added `company-unix` (ubuntu + macos) and
      `company-windows`, both `--dry-run`/`-DryRun` so they are changeless
      while still running every detection branch, asserting the **POSTURE**
      (COMPANY · STRICT · hive/cloud DISABLED · LOCAL ONLY) so a script that
      silently reported the public hive's defaults goes red. Unix assertions
      run-verified locally; the Windows job's flags come from the `.ps1`
      header and its own source — **first CI run is its first real test**.
- [x] **A7.3** Strict mode tested **with internet disabled** —
      `scripts/no-egress-check.sh` now exports `HIVV_EDITION=company`
      `HIVV_PRIVACY_MODE=strict` alongside the existing `HIVV_PRIVATE=1`,
      so the run proves a **strict** gateway starts and serves inside a
      network namespace with no network (the air-gapped shape). `HIVE_JOIN=1`
      stays on purpose: privacy-mode reports the contradiction in the posture
      while the box still serves — exactly the accidental-override case L3
      exists to catch. Verified locally: **PASS, rc=0**.
- [x] **A7.4** Strict mode tested **with malicious outbound attempts** —
      `api/tests/company-privacy.test.js` gains a test that **deliberately
      tries** to make a strict gateway fetch `api.openai.com` through the
      tool door: asserts it is refused, that `egress-blocked.log` RECORDS it
      (an unlogged block is indistinguishable from a quiet network), and that
      the log line carries host+reason only — never the payload it blocked.
      Uses its **own spawn** so A6.4's "empty egress log" law keeps holding
      for the main box. 10/10 suite green.
- [x] **A7.5** ✅ Migration tests · upgrade tests · backup/recovery tests —
      VERIFIED 2026-12-06 rather than assumed: **migrations** →
      `.github/workflows/migrations.yml` applies every migration to a fresh
      database and verifies (`scripts/check-migrations.sh`); **upgrades** →
      `tests/test_upgrade_review.py` (the upgrade-gate FP/FN canaries) +
      `tests/test_upgrade_privacy.py` (A7.9, below); **backup/recovery** →
      `tests/test_backup.py` round-trips a real archive and
      `tests/test_db_isolation.py` dumps a real 161 MB database and checks
      the dump has a schema (a dump with no schema restores to nothing).
- [x] **A7.6** ✅ API + MCP compatibility tests — SHIPPED 2026-12-06.
      **API** → `tests/test_api_contract.py` (5: no phantom doors, no
      undocumented drift). **MCP, end to end** → two new LIVE tests in
      `api/tests/company-privacy.test.js`: a real `initialize` →
      `tools/list` round-trip against a running gateway (every tool carries
      a name and an `inputSchema`, because that is what a client renders
      from), and the **spec refusal** — a client that forgets
      `Accept: application/json, text/event-stream` gets a JSON-RPC
      `-32000 Not Acceptable`, never an HTML 500. Plus the pieces that
      already existed: `mcp-tool-registration.test.js` (the server
      registers without throwing) and `interop.test.js` (our client parses,
      and A2A/bridge/blnq states map onto ours). 16/16.
- [ ] **A7.7** OpenAPI + company manifest **generated**, not hand-written
- [ ] **A7.8** Published docs verified against the release
- [x] **A7.9** ✅ **No upgrade silently changes privacy settings** —
      SHIPPED 2026-12-05, `tests/test_upgrade_privacy.py` (4 tests). Three
      pins, strongest first: the CLI has **no write path** to `hivv.env`
      (no write-mode open anywhere in 30k lines); `cmd_update` touches only
      the CLI binary itself (never `hivv.env` / `privacy.json` /
      `gateway_config`); and **no code path ASSIGNS** any of the nine posture
      vars — an upgrade cannot change what the CLI never sets. Plus the
      behavioural proof: the real reader runs against a real company env and
      the file is **byte-identical** afterwards, while still reporting
      edition=company, strict, join=0 (a reader that writes is an upgrade
      that can rewrite the posture).
- [ ] **A7.10** Signed release bundles + release notes + migration instructions

## A8 · Acceptance criteria (from the original plan)

> **Two marks, two meanings (the convention this section was quietly using but
> never stated):** the inline ✅/🚧/⬜ is the *component's* status — has the
> underlying work shipped? The **checkbox** is the *acceptance criterion* — has
> this row been **verified end-to-end**? A row can therefore carry an inline ✅
> and stay unticked, and that is correct, not an inconsistency. Every row below
> now says which it is and why.

- [x] **A8.1** ✅ One documented command installs the company environment —
      **VERIFIED 2026-12-06**: `.github/workflows/installers.yml` runs
      `companies/install-hivv.sh` non-interactively on the `company-unix`
      matrix **and** `companies/install-hivv.ps1` on `windows-latest`, both
      asserting the PRIVATE posture comes back. The criterion is "one documented
      command" — CI runs exactly that one.
- [ ] **A8.2** ✅ Creates an independent company instance — component shipped
      (`api/lib/company-instance.js` + 8 tests: identity read back verbatim,
      `describe()` never touches `hivv.env`, carries identity only and never
      key material). **Still open because** no test asserts two instances on one
      box stay independent — that needs A2.6 (separate DB credentials), parked.
- [ ] **A8.3** ✅ Company has its own PostgreSQL — component shipped
      (installer provisions it; A6.5 proved a real 161 MB dump has a schema).
      **Still open because** "its own" is a *separation* claim and the test that
      proves company rows cannot be read through the public hive's connection
      does not exist yet (A2.6, parked).
- [ ] **A8.4** ✅ All company data on company-controlled infrastructure —
      component shipped (local-first: `pool` is null or the company DB, and
      A6.4 proves zero hub connections). **Still open because** "all" includes
      backups and logs, and no test has walked every data path to confirm none
      writes off-box — that walk is **C10.6** in the focus file.
- [x] **A8.5** ✅ Local AI models work without internet — **THE AIR-GAP RUN
      HAPPENED 2026-12-06.** New `scripts/airgap-e2e.sh` does the full
      LIFECYCLE inside `unshare -rn` (kernel refuses outbound connections,
      asserted before anything starts): boot → **write a memory** → stop →
      **backup cold** → **restore into a clean dir** → boot the restored
      install → **read that memory back byte-for-byte** → idle → assert the
      egress log was empty in BOTH phases. **19/19 PASS, zero egress.**
      Wired into `.github/workflows/no-egress.yml` beside the boot check.
      **It found two real bugs on its first run**: (1) `no-egress-check.sh`
      still listed `/mcp` as a door that must 404, but Q4 moved it to
      PRIVATE_KEEP — a kept door answering 405 to a GET is correct, and the
      script was calling correct behaviour a failure; (2) the archive check
      grepped the OUTER wrapper for `hivv-mem/store.json`, which only exists
      in the inner `data.tar.gz` — so it reported "the memory would be lost"
      while the restore was quietly succeeding. Both fixed, both pinned by
      `tests/test_airgap_scripts.py` (5), **both canary-proven red-and-green**
      — the first version of that pin could not fail, which the canary caught.
- [ ] **A8.6** 🚧 AI conversations and memory remain local — *needs A3.9–A3.13*
- [ ] **A8.7** ⬜ Company users authenticate and collaborate — *A2.9–A2.13*
- [ ] **A8.8** ⬜ Company projects and tasks work — *A3.14*
- [x] **A8.9** ✅ MCP works locally — *A4.7 + A7.6* — **VERIFIED 2026-12-06**:
      A4.7 pins that `/mcp` **answers** on a company install rather than 404,
      and A7.6 goes further with a live `initialize` → `tools/list` round-trip
      (23 tools, every one carrying a name and an `inputSchema`) plus the spec
      refusal when a client forgets the `Accept` header. Not-404 alone would
      not have been enough to tick this.
- [ ] **A8.10** ⬜ Observatory works locally — *A9*
- [x] **A8.11** ✅ Global hive disabled — **VERIFIED 2026-12-06 at three
      layers**: config (`test_company_privacy.py` asserts `hive.enabled is
      False` for Company Private **and** that `company+hive-join` is *rejected*,
      not silently downgraded) · doors (A6.4: `/api/nodes/register`,
      `/api/keys/donate`, `/api/relay/jobs`, `/api/partner/manifest` all 404
      `disabled_in_private_mode`) · network (A6.4's zero-connection assertion
      with an empty egress log).
- [x] **A8.12** ✅ Cloud AI disabled — **VERIFIED 2026-12-06 at three
      layers**: config (`cloud.enabled is False`, and `strict+cloud` is a
      *rejected* combination) · route (`api/tests/cloud-tier.test.js` — the
      privacy gate refuses the cloud tier and never even *builds* cloud
      candidates when privacy is not `any`) · runtime (`LOCAL_ONLY_VIOLATION`
      / 503 covered in three files: when no local model answers, HIVV **says
      so** rather than silently reaching for another AI — the original
      requirement, and the reason this row matters more than the other two).
- [x] **A8.13** ✅ Telemetry disabled — **VERIFIED 2026-12-06 at two
      layers**: config (`telemetry.enabled is False`, and `strict+telemetry`
      is rejected) · door (A6.4: `/api/telemetry/overview` → 404
      `disabled_in_private_mode`). **Honest limit:** this proves the *door* is
      closed, not that no background task emits — that is C10.6's log scan.
- [ ] **A8.14** 🚧 **External network access blocked at the OS level** — *A0.10*
      **shipped 2026-12-05** (recipes for systemd/nftables/pf/Windows + the
      DNS-bypass close, and `verify-privacy` now REPORTS Layer 2 as
      ACTIVE/NOT APPLIED/UNKNOWN with evidence). The criterion itself stays
      open on purpose: PRIVACY.md 9.5 says the installer does **not** apply
      firewall rules — that is the administrator's decision at deployment.
      Tick this when a real install has Layer 2 applied and
      `verify-privacy` reports **ACTIVE**.
- [ ] **A8.15** 🚧 Privacy verification suite passes — *A6.4–A6.7*
      **A6.4 ✅ · A6.7 ✅** (both shipped, suite green in CI). **A6.5 open**
      (database-isolation tests) — so the criterion is not yet met, and this
      stays open rather than riding the two that are done.
- [x] **A8.16** ✅ Backups and recovery work — *A2.7 + A1.16* —
      **VERIFIED 2026-12-06**: `tests/test_backup.py` (9 tests) round-trips a
      real archive including restore, rejects a wrong passphrase, and warns on a
      clear-text archive that holds `HIVV_DB_PASSWORD`/`HIVV_ADMIN_TOKEN`.
      `companies/BACKUPS.md` covers the systemd timer and OS-at-rest.
      **What this does NOT cover:** restoring on *different* hardware, and the
      corrupted-backup path — both are **C10.8's drill** in the focus file.
- [x] **A8.17** ✅ Updates do not compromise privacy — *A7.9* shipped
      2026-12-05: the update path has no write to the posture file and no
      assignment to a privacy var, pinned by 4 tests.
- [x] **A8.18** ✅ **An external AI can discover and explain the whole install
      from hivv.org** — **VERIFIED LIVE 2026-12-06, probed not assumed**:
      `/ai.txt` answers with a `★ PRIVATE / COMPANY INSTALL — READ THIS FIRST
      IF DATA MUST NOT LEAVE` section that carries the original question
      verbatim (*"How do I set up a local HIVV for my company that is
      private?"*), names the company installer and **explicitly warns that the
      public installer heartbeats to hivv.org and is wrong for a company**.
      `/companies/quickstart.json` → 200 (machine-readable steps, A5.19) and
      `/companies/AGENTS.md` → 200. This was the original ask, closed.

> **Definition of success:** he installs HIVV, opens his browser, connects his
> company's AI tools, and starts solving real business problems — **without ever
> creating a public HIVV account, donating an API key, registering a global
> node, or sending company data to our infrastructure.**

## A9 · Company dashboard & observability 🚧 (A9.5 shipped 2026-12-04)

Reuse HIVV-OBSERVATORY. Sections:

- [ ] **A9.1** Overview — status · users · projects · agents · models · workload
- [ ] **A9.2** AI infrastructure — models · throughput · GPU/CPU · RAM/VRAM · context · queue · routing
- [ ] **A9.3** Company memory — size · docs indexed · projects indexed · embedding model · search · storage
- [ ] **A9.4** Projects & tasks — active · assignees · agents working · completed · outstanding · outcomes
- [x] **A9.5** ✅ **Privacy Observatory** — SHIPPED 2026-12-04 (live, verified):
      `GET /api/observatory/privacy` assembles from libs (never HTTP
      self-fetch) and the 🔒 PRIVACY tab on `/observatory/` renders verdict ·
      gates · destinations · blocked attempts. The verdict is `locked_down`
      only when **strict AND every gate closed** — 'no cloud' alone is not
      locked down. Destinations are asked of the REAL classifier so the panel
      cannot drift from the code that enforces it. Blocked attempts carry
      host + purpose + category + time and **say what they omit**. Every claim
      carries an evidence field naming the resolver. C9 later added the 🔑
      CRYPTO tab beside it (encryption status + key expiry).
- [ ] **A9.6** System health — PostgreSQL · Redis · API · MCP · workers · disk · backups · uptime
- [ ] **A9.7** All collected and displayed **locally**

---

# PART B — The five hardening fixes (from the audit)

| # | Finding | Status |
|---|---|---|
| B1 | **Installer confusion** — `install-hivv.sh` installs the hive-joining agent | ✅ `companies/install-hivv.sh` + every doc warns |
| B2 | **Database** — local mode can run without Postgres | ✅ company requires it |
| B3 | **Network binding** — `server.js` listens on `0.0.0.0` | 🚧 config written, **not yet read** → **A1.17 / A2.4** |
| B4 | **Privacy routing** — `private` route mode could include hive peers | ✅ `company_private` + clamp |
| B5 | **Network isolation** — many independent HTTP clients | 🚧 module built, **audit outstanding** → **A0.9 / A0.10** |

---

# PART C — PRIVATE MESH (the newest architecture)

Full detail: [`HIVV_PRIVATE_MESH_PLAN.md`](HIVV_PRIVATE_MESH_PLAN.md).

**Config surface (ships first):**

```ini
HIVV_MESH_MODE=private-mesh      # strict-local | private-mesh | public-hive
HIVV_ALLOWED_PEERS=node2.corp,node3.corp,10.0.0.5,node:9f3a…
```

| Subsystem | Responsibility | Status |
|---|---|---|
| **HIVV-NET** | connect computers and organizations | ⬜ Phase 1 |
| **HIVV-WORK** | distribute and coordinate jobs | ⬜ Phase 3 |
| **HIVV-CRYPT** | encrypt, authenticate and authorize work | ⬜ Phase 2 |
| **HIVV-MEMORY** | private knowledge and distributed memory | ⬜ Phase 5 |
| **HIVV-TRUST** | node identity, reputation and permissions | ⬜ Phase 6 |

## C0 · Mesh config (the part that ships first) ✅ shipped 2026-12-03 — all 9 ticked

- [x] **C0.1** ✅ **`HIVV_MESH_MODE`** — `strict-local` (default) · `private-mesh` · `public-hive`
- [x] **C0.2** ✅ **`HIVV_ALLOWED_PEERS`** — parsed once in `privacy-mode.js`, lowercased, deduped
- [x] **C0.3** ✅ **Fail closed**: `private-mesh` with an **empty** allowlist = startup REJECTION
- [x] **C0.4** ✅ **Fail closed**: `private-mesh` + `HIVV_HIVE_JOIN=1` = REJECTION (a mesh is not the hive)
- [x] **C0.5** ✅ **Mandatory mutual/node auth** — `mesh.mutual_auth` asserted true
- [x] **C0.6** ✅ `private_mesh` routing scope: loopback + company space + **allowlisted peers only**
      (relay · free pools · cloud · external APIs all `false` in `mesh.allows`)
      (relay · free pools · cloud · external APIs all hard-blocked)
- [x] **C0.7** ✅ `hivv company status` + `/api/privacy/status` report mesh, peer count, mutual auth
- [x] **C0.8** ✅ `--private-mesh` + `--peers` on `companies/install-hivv.sh`, refusing early with the reason
- [x] **C0.9** ✅ Documented beside `--company-private` in **SKILL.md (both) · ai.txt · companies/AGENTS.md**

## C1 · HIVV-NET 🚧 (peer auth shipped 2026-12-04)

> **Note for session M (the header reserves Part C for you):** the peer-auth
> module below is SHIPPED, not merely reserved. api/lib/network/ did not exist
> on main and no other worktree held it — verified before building. Build ON
> it rather than beside it.

- [x] **authenticated peer connections · prevent unauthenticated peers** —
      api/lib/network/peer-authentication.js: three-message mutual
      challenge/response (hello → challenge → proof), each signature covering
      BOTH nonces and BOTH principals so sessions cannot be spliced
- [x] **allowlist is part of the gate, not a separate check** —
      isAllowedPeer() reads the SAME HIVV_ALLOWED_PEERS the router enforces;
      a peer must prove who it is AND be listed
- [x] **replay + freshness** — single-use nonce ring (bounded 4096), 120s hello window
- [x] persistent **Ed25519** identities — already existed in api/lib/identity.js
      (bee↔hub); this module reuses the attest canonicalisation so both live
      in one verifiable namespace
- [ ] investigate **libp2p** · **QUIC** alongside TCP
- [ ] NAT traversal · relay · CGNAT · outbound-only connections
- [ ] private company networks AND public distributed networks
- [ ] capability discovery · network health · revocation · reconnect · graceful shutdown
- [x] **company-private nodes invisible to public discovery** — built and
      pinned (verified 2026-12-04, `tests/test_cli_private_refusal.py` 9/9):
      **the belt** — a private install rewrites `HUB` to
      `http://127.0.0.1:<port>`, so every hub-facing call lands on THIS
      box's kept-or-404'd doors and nothing reaches hivv.org even on a path
      that forgets the refusal; **the braces** — `_HIVE_ONLY_COMMANDS`
      refuses `start`/`restart` (the agent that registers + heartbeats),
      `volunteer`, `nodes`, `support`, `update` with exit 3 and a reason
      ("this install runs the gateway as a service — no agent, no
      heartbeat"). The company installer starts `server.js` as its systemd
      unit — never the agent. A control test proves a non-private install is
      untouched. Detection reads BOTH contracts (`HIVV_PRIVATE=1` or
      `HIVV_EDITION=company`) from the env file, and exports the file's
      `HIVV_*` so every reader sees one truth.

## C2 · HIVV-CRYPT 🚧 (job envelope shipped 2026-12-04)

> **Note for session M:** api/lib/crypto/job-envelope.js is SHIPPED. Built on
> the repo's existing attest / identity.js helpers rather than duplicating
> them — signatures use the same canonicalisation, so a job envelope and a
> bee identity verify in one place.

- [x] **AES-256-GCM** payloads · **HKDF-SHA-256** derivation · **Ed25519** signatures
      (the plan allows ChaCha20-Poly1305 OR AES-256-GCM — chose GCM: it is in
      Node's built-in crypto, so no new dependency, and its auth tag makes
      tampering a refusal rather than silent garbage)
- [x] **per-task unique keys** — HKDF over (job_id, task_id): a leaked task key
      cannot decrypt its siblings
- [x] **signed job manifests** · replay protection · **expiration**
- [x] **authenticated result envelopes** — the worker signs the RESULT hash
- [x] **encryption happens BEFORE data leaves its owner** · **private keys never leave**
- [x] **authenticated key exchange · X25519** — SHIPPED in `api/lib/crypto/key-exchange.js`:
      X25519 ECDH, HKDF-SHA-256 spread into **per-direction** keys, RFC 8410 DER
      wrapping (Node rejects a bare JWK on this runtime), refuse on an all-zero
      peer point. **9 tests, canaried.** The ordering law: peer-auth must run
      FIRST — an unauthenticated key exchange is a textbook MITM.
- [x] **revocation** — already shipped in `identity.js` (verifySelfRevocation
      · revokeByOperator, both exported); **key rotation** — already shipped
      (Phase 2: the current bound key signs its successor, freshness FATAL so
      a replayed rotation can never roll a node backwards; hw_id/secret stays
      the lost-key recovery path). Verified before building: 19 revoke
      mentions + 17 rotation test mentions already in tree.
- [x] **secure secret storage** — `api/lib/crypto/secret-store.js`:
      keyring-first (OS's own CLIs — secret-tool / macOS security, zero new
      dependencies) with the 0600 atomic file floor beneath. **S1 is the law:
      never claim a store that isn't holding the key** — a refused/crashing
      keyring falls back to the file AND RECORDS the reason per-key
      (`meta()`), `HIVV_SECRET_STORE=keyring` with no CLI refuses to pretend
      at config time, and reports carry backends+reasons never values (S4).
      `del()` clears BOTH stores. 13 tests via an injectable CLI runner —
      the real detection/fallback logic runs in CI with no keyring present.
- [ ] *wiring*: `identity.js:hubSigningKey()` still reads/writes
      `.keys/identity-key` DIRECTLY (L338/L344), bypassing secret-store —
      the one key that most deserves the keyring. Not done in the same pass
      ON PURPOSE: the store's floor is `$HIVV_DATA_DIR/secrets.json`, so
      wiring it needs a **read-legacy-then-migrate** path (existing installs
      hold the seed at the old path; a naive switch orphans it and mints a
      NEW identity, breaking every receipt chain that trusted the old key).
      Own commit, identity.test.js green, migration tested both directions.
- [x] **key recovery + backup documented** — `companies/SECURITY.md` §5 now
      carries: where keys actually live (keyring-first + file floor, with the
      honest-reporting rule), a backup table (bearer token · keystore file ·
      keyring-held keys — keyrings are NOT in file backups, said out loud),
      and the **three recovery paths in order**: (1) rotation — current key
      signs successor, freshness fatal; (2) rebind — node secret + hw_id, the
      same legacy credentials authorisation already trusts; (3) revoke-first
      when compromised. Plus the honest fourth case: all three impossible →
      no backdoor by design, re-enrol as new. Also fixed §6's now-stale
      claim that `/api/privacy/*` is blanket-exempt (C7 wiring: posture
      doors answer, `/api/privacy/audit` demands the bearer). checksums.txt
      re-signed; test_private_docs 21/21.
- [x] *Use established libraries. Never invent primitives.* ✅ Node crypto
      only (Ed25519/X25519/HKDF/AES-GCM) + the OS's own keyring CLIs —
      credential storage is never hand-rolled.
- [x] **encryption happens BEFORE data leaves its owner** — job-envelope
      seals before dispatch; peer payloads sealed by X25519 session keys.
- [x] **private keys never leave owner-controlled environment** —
      `establish()` exports only per-direction session keys; the identity
      seed never appears in any response (pinned by A2.5 credential-shape
      scans + the S4 no-value-in-reports test).
- [ ] **interoperability tests** — cross-language: a Python client must
      verify a Node-signed envelope (the HMAC canonical-parity pin exists;
      a full envelope round-trip does not yet)

## C3 · HIVV-WORK 🚧 (engine + dispatch shipped 2026-12-04)

> **Note for session M:** api/lib/work/{job-manager,task-dispatcher}.js are
> SHIPPED. They are built ON C1 (peer-authentication) and C2 (job-envelope)
> rather than beside them — dispatch applies the allowlist, the encryption and
> the signature in one order that cannot be skipped. Build the API layer (C8)
> on top of these.

- [x] **jobs → subtasks · ids · dependencies** — api/lib/work/job-manager.js;
      ids must be 64 hex (enforced at PLAN time, where the id is created, not
      three layers later inside crypto)
- [x] **privacy classification levels 0–3** on every task, and **W1: a job is
      as private as its most exposed task** (max, not min — nine level-0 tasks
      cannot launder one level-2 task)
- [x] **authorized dispatch** — api/lib/work/task-dispatcher.js applies three
      gates IN ORDER: W2 (level 0 never leaves) → P2 (peer on the allowlist)
      → W1 (task not above the job) → then encrypt, then sign
- [x] **result verification** — the worker signs the RESULT hash; a swapped
      body fails
- [x] **prevent unauthorized task execution** — malformed input is a refusal,
      never a crash
- [ ] worker selection · execution tracking · **failures · retries · merge**
- [ ] human approval — the one piece of this line still open
- [x] **cancellation · expiration** — SHIPPED 2026-12-06. `canceled` and
      `expired` join STATES as TERMINAL states (additive: every pre-existing
      transition unchanged, so W4 forward-only still holds and old serialized
      jobs still parse). Cancellation works from EITHER live state — queued
      or running — and needs **no result** (there is no outcome to record,
      only a reason); a fully-cancelled job reports `canceled`, never
      `done`, because a machine that calls stopped work done is lying.
      **The real bug this fixed: `expires_at` was written by createJob and
      NEVER READ** — a job's ttl was decorative and a stale job would
      dispatch forever. `readyTasks(job, now)` now returns `[]` past the
      deadline (non-mutating half) and `expireIfYet(job, now)` records WHY
      (the mutating half, idempotent — terminal states are terminal).
      7 new tests → work-dispatch 18/18.
- [ ] local-only AND distributed execution · cost/resource limits

### The four levels of distributed work

| Level | What leaves the company? | Privacy |
|---|---|---|
| **0. Local** | **Nothing** | Highest |
| **1. Sanitized** | a redacted, non-sensitive task | High — re-identification risk |
| **2. Encrypted storage** | encrypted data + searchable representations | depends on encryption **and metadata exposed** |
| **3. Confidential compute** | inside a protected execution environment | depends on hardware, attestation, verification |

> **Level 3 needs a TEE.** Ordinary encrypted connections protect the pipe,
> **not the computation** — a worker that needs plaintext to run inference can
> inspect it. Never advertise distributed inference as confidential because
> the transport is encrypted.

## C4 · HIVV-COMPUTE 🚧 (the privacy half shipped 2026-12-04)

> **Note for session M:** `api/lib/compute.js` is SHIPPED. The insight it
> encodes: **an endpoint list is attacker-influenced input.** Point
> `HIVV_LOCAL_ENDPOINTS` at a public host and a naive discovery pass connects
> to it, announcing which models this box was looking for. Discovery is
> egress, so it is governed like egress — do not add a probe that skips
> `classifyTarget()`.

- [x] **discover local AND remote-authorized models** — `allowedEndpoints()`
      FILTERS `HIVV_LOCAL_ENDPOINTS` through `egress-policy` before anything
      is dialled. Loopback and company LAN pass; cloud and unknown public
      hosts are refused with a category and a reason.
- [x] **prevent external fallback in company-private mode** —
      `assertNoExternalFallback()` is the single place a company request stops
      being a company request, and its refusal names what the CALLER sees
      (`LOCAL_ONLY_VIOLATION`), not merely that we said no. A public hive
      instance keeps its fallback — that is what it is for.
- [x] **capability advertisements** — `capabilitiesFor()` describes CAPACITY
      only (D4: capability is not authorisation — no allow/grant/permission
      word may appear in a capability).
- [x] **scheduling** — `orderBackends()` puts allowed first, then measured
      throughput; a forbidden-but-fast backend sorts LAST. A weight must never
      buy back a gate.
- [x] **resource contribution accounting** — `createLedger()` is a LOCAL
      ledger with **no send/report/flush/post/publish/upload method at all**
      (D3). A usage counter that reports outward is telemetry with extra steps.
- [x] **measure GPU/CPU · RAM/VRAM · throughput · latency** —
      `capacity()` joins the two sticks that ALREADY measure (perf.js EWMA
      + system-metrics rowFor) in one call; `orderBackends()` now reads
      `perf.ranking()` by default so scheduling orders on EVIDENCE, not a
      config claim. Two laws, both pinned: **D6 measured-beats-claimed with
      the join on its own key** (a node-named backend NEVER borrows a
      sibling's row — the sibling-borrowing bug the router already learned;
      every weaker join is labelled `model` / `model_fragment`) and
      **D7 capacity reports null, never zero** (GPU probe throws →
      `available:false` with a reason, never utilization 0; empty
      measurements carry a note). Input rows are never mutated. 9 new
      tests → compute suite 16/16.
- [ ] **context window** per model — not wired: neither stick records it
      (perf measures speed, system-metrics measures the BOX). Needs a
      source decision (model registry? probe?) before it can be honest.
- [ ] whole-model inference first, then investigate **block-sharded inference**
- [ ] session pinning · failover · local fallback
- [ ] worker health checks
- [ ] evaluate exposing prompts/activations/intermediate state to remote providers

## C5 · HIVV-MEMORY NETWORK ⬜ — **RAG stays client/company-side**

> **▶ Now the active focus** — decomposed into waves M1–M4 with a test per item
> in [`HIVV_FOCUS_C5_C10.md`](HIVV_FOCUS_C5_C10.md#part-1--c5--hivv-memory-network).
> Audited 2026-12-06: local embedding, read-permission choke-point, access
> grants and delete/export **already exist** — the real gaps are a vector index
> for memory, encryption at rest, a tenant-isolation proof, and a log scan.

- [ ] **local** ingestion · **local** embedding · **local** vector search
- [ ] independently owned vaults · tenant isolation · private storage providers
- [ ] encrypted storage · encrypted backup
- [ ] **if sharding vector/graph indices across internal company nodes: encrypt each
      chunk/shard client-side (AES-256-GCM or XChaCha20-Poly1305) with keys held
      ONLY by the querying company client**
- [ ] investigate **partially homomorphic encryption** for vector search
- [ ] prevent unauthorized retrieval · deletion · retention · selective sharing
- [ ] **original documents stay with their owners · company memory local by default**
- [ ] evaluate real leakage properties of any searchable-encryption scheme before shipping

## C6 · HIVV-TRUST 🚧 (much already built — verified before claiming)

> **Honest inventory (2026-12-04):** most of C6 predates this plan. Verify,
> don't re-build — and don't tick what isn't there.

- [x] persistent identities · signed credentials — `identity.js` (Ed25519,
      statement + signature, verifyStandalone/verifyIncoming)
- [x] peer endorsements — `identity.js` Phase 4 `verifyEndorsement`
      (23 test mentions already in tree)
- [x] uptime · completion · reliability · failed jobs — GUARD's seven
      detectors + `hivv_guard_trust` (Welford/EWMA baselines, hub-observed
      evidence only, `trust:null/unproven` when no data)
- [x] **local** trust scoring · thresholds · revocation — `trust.js`
      (computeTrust + five dimensions + routerTrustScore demote-only) ·
      revocation via `identity.js` (key-level, does not delete the node)
- [x] **never treat reputation as proof of confidentiality** — pinned TWICE:
      the law in `guard.js` header + `guard.test.js`, AND structurally:
      `policy.js` requires neither guard nor honey (the policy gate reads
      nothing from reputation — enforced, not conventional)
- [x] **private trust lists** (org-scoped allow/deny the operator owns) —
      SHIPPED 2026-12-06 as `api/lib/trust-list.js` + `$HIVV_DATA_DIR/trust.json`
      (same shape and place as the admin egress allowlist — one file
      convention, not two). **deny** filters routing candidates right beside
      GUARD's quarantine with the same fail-open law; **allow** cancels a
      guard *demotion* and nothing else (it returns `base`, never a bonus).
      Five laws, all pinned by 8 tests: **T1 trust only, never
      authorization** — proven by a SOURCE PIN that `policy.js` never
      requires this module or reads that file, because that is the one claim
      a unit test of the file itself cannot make · **T2 fail-open with a
      reason** (malformed JSON → empty list + reason, never deny-all — a
      typo must not lock the hive out of its own work) · **T3 read fresh per
      call** (edit = no restart) · **T4 nothing leaves** (no door publishes a
      peer list — that is topology) · **T5 a filter that would empty the
      list does not apply** (routing to the worst bee beats routing to
      nobody). Existing trust+guard suites still 42/42.
      genuinely missing: nothing in `trust.js` reads an operator-maintained
      list, and no door writes one. This is C6's real remainder.
- [ ] organization identities (an org principal above a single bee's key)

## C7 · Control plane / data plane separation ✅ shipped 2026-12-04 — *the key idea*

> **Note for session M:** `api/lib/plane.js` is SHIPPED. It is a pure
> classifier with a safe default — wire it into any door that needs to know
> which side of the line it sits on, rather than writing a second classifier.

- [x] **C7.1 Control plane** — nodes · capabilities · performance · trust ·
      availability. **Must never need private documents, prompts or memory** —
      enforced by `assertNoPrivateContent()`: a control handler that touches
      memory/prompt/document/embedding/secret/key/credential is REFUSED with a
      message saying it is misclassified.
- [x] **C7.2 Data plane** — classified per job. `classify()` returns
      `control` or `data` for any path; content-carrying routes are data by
      rule, not by convention.
- [x] **C7.3 The public discovery API must never become a backdoor into a
      private company instance** — pinned as an invariant: *no data-plane path
      is ever public-safe*. Canary-proved: reclassifying `/v1/` as control
      fails two tests immediately.
- [x] **C7.4 Control plane may be relatively public; data plane is classified**
      — and **P1: unknown ⇒ data**, because the person adding the next route
      has not read this file. Defaulting to "probably public" is the choice
      that leaks.
- [x] **P4: a company instance is not a hive node** — discovery must never
      advertise membership of a network the box deliberately did not join.
- [x] *wiring* — **shipped 2026-12-04**: the private-mode bearer exemption
      now consults `plane.classify(req.path).publicSafe`. The gap was real:
      `AUTH_EXEMPT` matched by **prefix**, and `/api/privacy/*` covers four
      doors of which `/api/privacy/audit` is DATA by rule (a behavioural log
      of attempted destinations) — served **tokenless** to anyone who could
      reach the socket. The prefix is now a filter; classify() is the
      exemption (can only tighten: publicSafe is a subset of the prefix set).
      Also fixed the map: `/api/company/{status,egress,manifest}` are the
      SAME handlers as their `/api/privacy/*` twins, so they are control
      under either prefix.
      Proof: `api/tests/company-privacy.test.js` (real spawned gateway —
      control doors 200 tokenless · audit tokenless **401** · audit+bearer
      200) + source pin in `tests/test_private_routes.py` + plane lists.

## C8 · Work API groups ⬜

- [ ] `/v1/network/{nodes,capabilities,trust,status}` — control plane
- [ ] `/v1/work/{jobs,tasks,dispatch,results,verify}` — data plane
- [ ] `/v1/crypto/{keys,identities,exchange,policies}`
- [ ] `/v1/memory/{vaults,share,search}`
- [ ] `/v1/observatory/{network,work}`
- [ ] **auth + authorization + tenant boundaries on every private endpoint**
- [ ] envelope validation · reject unauthorized destinations · enforce classification
- [ ] rate-limit job creation · replay prevention · local audit · versioning
- [ ] OpenAPI generated

## C9 · Observatory 🚧 (every signal mapped; encryption/key-expiry shipped 2026-12-04)

- [x] **the signals, mapped and verified (2026-12-04)** — every C9 item now has
      a live home, and each was checked rather than assumed:
      topology/peers/worker-reliability → `/network` · compute/GPU/CPU/RAM/VRAM
      → `/system` (29 RAM mentions) · throughput/latency → `/measure` (18) ·
      trust → `/understand` (11) · active jobs/task execution/completion →
      `/workflow` · contributions → `/see` · **privacy violations + blocked
      requests → `/privacy`** (23/7) · **encryption status + key expiry →
      `/crypto` (NEW)**.
- [x] **encryption status · key expiry** — the only two with no home, now
      `GET /api/observatory/crypto` + a CRYPTO tab. Fills the actual gap
      rather than re-reporting what exists. Three laws, all pinned by LIVE
      tests (the A9.5 lesson: a door read but never called can be broken
      indefinitely — all three call it over HTTP):
      **law 6** — `identity.hubKeyInfo()` is NOT called unconditionally
      because `hubSigningKey()` **generates and writes** a key when absent;
      the door checks existence read-only first, and a test asserts calling
      it does not mint a key · **S4** — reports backend + COUNTS, never key
      names/paths/material, and a test greps the response for a path and a
      64-hex value · **S1 inherited** — a keyring that refused a write is
      *counted as a fallback, never hidden*.
      Also states the honest model: **keys rotate, they do not expire** —
      freshness is fatal (±300s), only signed *artifacts* carry `expires_at`.
      Saying "no expiry" alone would read as "no control".
- [ ] *drill-down*: the tab renders backend/counts/algorithms/rotation — a
      per-key list is deliberately absent (S4); the CLI is where an operator
      asks "which key fell back?"

## C10 · Security testing ⬜

> **▶ Now the active focus** — each bullet below is mapped to the test file
> that closes it in [`HIVV_FOCUS_C5_C10.md`](HIVV_FOCUS_C5_C10.md#part-2--c10--security-testing).
> Audited 2026-12-06: replay and signature are already pinned; the two real
> holes are **no-sensitive-info-in-logs (never tested)** and **unauthorized
> workers at the work/memory doors**.

[ ] peer identity · encrypted transport · signature validation · replay
[ ] unauthorized workers cannot access jobs · company memory isolation
[ ] **company-private installs cannot join the global network**
[ ] **external fallback disabled** · private keys never transmitted
[ ] key rotation · worker revocation · deleted tasks unreachable via app interfaces
[ ] **no sensitive information in logs**
[ ] malicious workers · network interruption · corrupted results · duplicate delivery
[ ] compromised peer credentials · storage-node compromise · backup and recovery

## C11 · The work exchange ⬜

- [ ] capability-based requests (not machine-based):

```json
{
  "intent": "solve_problem",
  "capabilities": ["mathematical_reasoning", "document_analysis", "llm_inference"],
  "minimum_trust": "verified",
  "privacy_level": "sanitized",
  "max_cost": 0,
  "require_encrypted_transport": true
}
```

- [ ] **the company chooses which work to share** · results return to it
- [ ] **nobody automatically gets access to its private memory**

---

# PART D — Suggested order (if only one session)

## ✅ STATUS 2026-12-03 — the three top items are ALL CLOSED

| Item | Landed as | State |
|---|---|---|
| **A1.17 / A2.4** — read `HIVV_BIND_HOST` | `2c677de fix(private): bind truth` | ✅ **in production** — posture reports the EFFECTIVE bind |
| **A0.9** — outbound egress audit | `api/lib/egress-guard.js`, `.install()` at `server.js:6` + `scripts/no-egress-check.sh` | ✅ **in production** — patches http/https/fetch/net/dns before any module opens a socket |
| **C0.1–C0.9** — private mesh | `b527ca5 feat(mesh)` | ✅ **in production** — `HIVV_MESH_MODE` · `HIVV_ALLOWED_PEERS` · fail-closed · `private_mesh` scope · `--private-mesh` · docs |

The first two were built by the `ai-private-plan` session (PRs #105/#107); the
mesh was mine. Their commit is titled *"the two-session reconciliation"* — they
saw `privacy-mode.js` / `egress-policy.js` and built the enforcement layer on
top rather than duplicating them. Verified rather than assumed: all three are
present in the deployed tree, and `deploy: OK — 0151b5d` with the gate green.

**What nobody holds — the real remaining queue:**

1. **A6.4** — `api/tests/company-privacy.test.js`, the network-isolation suite
   (proves the gateway never contacts hivv.org / GitHub / cloud AI, and keeps
   working with no internet).
2. **A9.5** — the Privacy Observatory panel (makes the posture legible to a human).
3. **A5.18–A5.21** — agent cards · `quickstart.json` · `INSTALL/MCP/SECURITY.md`
   · generated OpenAPI.

**Still open and unclaimed:**

**Then, in order:**

3. **A5.15–A5.18** — `cli.html` · `connect.html` · `index.html` · agent cards
   (finishes the AI-discovery ask; an agent reading those three pages today still
   sees only hive-joining paths)
4. ~~**C0.1–C0.9** — the mesh config surface~~ ✅ **DONE 2026-12-03** (`b527ca5`, in production). C1–C11 (HIVV-NET/WORK/CRYPT/MEMORY/TRUST) remain open.
5. **A6.4** — `company-privacy.test.js`, the network-isolation suite
6. **A4.6 + A4.9** — partner/status surfaces describe the edition and stop leaking topology
7. **A9.5** — the Privacy Observatory panel (makes the whole thing legible to a human)

---

*Every item above came from this conversation. Nothing is dropped.*
