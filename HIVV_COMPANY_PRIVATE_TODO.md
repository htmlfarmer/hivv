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

- [ ] **A0.9** 🚧 **Audit EVERY outbound call site** and route it through the policy layer.
      Module exists; the audit is not done. Known independent HTTP clients:
      `router.js` · `providers.js` · `hive-clients.js` · `a2a-client.js` · `mcp-client.js`
      · `github-relay.js` · `warmer.js` · `embed.js` · `local-mode.js hiveStatus()`
      · Python `urlopen` calls · the CLI agent's heartbeats
- [ ] **A0.10** ⬜ **OS-level egress profile** (nftables/iptables + systemd `IPAddressDeny`)
      — application policy alone is NOT a guarantee. Documented in `PRIVACY.md `7`, not automated.
- [ ] **A0.11** ⬜ Administrator allowlist from a config file, not just `HIVV_EGRESS_ALLOW` env
- [ ] **A0.12** ⬜ Block DNS-based and IP-based bypasses at the OS layer too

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
- [ ] **A1.12** ⬜ `companies/README.md` · `checksums.txt`
- [ ] **A1.13** ⬜ **Signed release artifacts** + pinned versions + signature verification
      (currently: sha256 when published, warn when not)
- [ ] **A1.14** ⬜ Downloadable **air-gap bundle** actually produced and published
      — **docs no longer advertise a URL that 404s** (they now show how to BUILD
      the bundle from a checkout); publishing signed bundles is still open
- [ ] **A1.15** ⬜ `--with-llm` implemented (flag parses, body not wired)
- [ ] **A1.16** ⬜ Encrypted backups + documented restoration
- [ ] **A1.17** ⬜ **Make `--bind` default loopback in the PUBLIC installer too** —
      `api/server.js` still hard-codes `app.listen(PORT, '0.0.0.0')` (line ~5790).
      Company config sets `HIVV_BIND_HOST`, but **nothing reads it yet.**

## A2 · Database & identity 🚧

- [x] **A2.1** Company edition requires a real PostgreSQL (`HIVV_DB_REQUIRED=1`)
- [x] **A2.2** `GET /api/company/manifest` — instance identity, ownership, endpoints
- [ ] **A2.3** ⬜ **`api/lib/company-instance.js`** — `instance_id`, `company_name`, `data_owner`
- [ ] **A2.4** ⬜ **`HIVV_BIND_HOST` actually honoured by `server.js`** + warn on non-loopback
- [ ] **A2.5** ⬜ Credentials never exposed through API responses (audit the response shapes)
- [ ] **A2.6** ⬜ Separate application DB credentials from administrator credentials
- [ ] **A2.7** ⬜ Automatic, configurable backups
- [ ] **A2.8** ⬜ Encryption at rest (documented OS/storage encryption)
- [ ] **A2.9** ⬜ **User management**: local admin · employee accounts · RBAC · teams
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
- [ ] **A3.6** ⬜ **No automatic model downloads** without administrator approval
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
- [ ] **A4.6** ⬜ **Partner surface describes the installed edition** —
      `/api/partner/manifest` still says `local_first` but not `edition`;
      a company instance must not advertise itself as a global hive participant
- [ ] **A4.7** ⬜ **MCP works cleanly against a local-only node** with no hub connectivity —
      verify, and gate per-tool permissions + the policy verdict
- [ ] **A4.8** ⬜ **A2A works locally** without hivv.org
- [ ] **A4.9** ⬜ **`/api/public/status` must not leak internal company topology**
      when run privately (it currently publishes node/hardware shape)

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
- [ ] **A5.18** ⬜ **`.well-known/agent-card.json`** + **`agent.json`** + **`hive.json`**
      — advertise the private path (they currently only describe the public hive)
- [ ] **A5.19** ⬜ **`companies/quickstart.json`** — machine-readable copy-paste steps
- [ ] **A5.20** ⬜ **`companies/INSTALL.md`** · **`MCP.md`** · **`SECURITY.md`**
- [ ] **A5.21** ⬜ **`/openapi.yaml` auto-generated** from the routes (stops drift)
- [x] **A5.22** ✅ Homepage explore-grid door for `/companies/` (added)

## A6 · Security verification & testing 🚧

- [x] **A6.1** `api/tests/privacy-mode.test.js` — **20 tests**: resolution · every rejection ·
      the clamp · company space · egress · DNS-proof · audit fields · discovery surfaces · installer contract
- [x] **A6.2** `hivv company verify-privacy` — probes the RUNNING gateway, never trusts the config
- [x] **A6.3** `PRIVACY.md` — threat notes, egress matrix, **known limits stated honestly**
- [ ] **A6.4** ⬜ **`api/tests/company-privacy.test.js`** — the network-isolation suite:
      · does not contact hivv.org · GitHub · cloud AI · external embeddings · analytics
      · does not register a node · does not send prompts/documents/memory outward
      · no external model fallback · **keeps operating with NO internet**
      · reports unavailable services rather than silently substituting
- [ ] **A6.5** ⬜ **Database isolation tests** — all company data in the company DB ·
      no public credentials present · none exposed via API · user permissions ·
      employee isolation · document + memory access control · backup restore
- [ ] **A6.6** ⬜ **Deployment matrix** — Ubuntu · Debian · Windows · macOS · Docker · air-gapped
- [ ] **A6.7** ⬜ **Automated privacy acceptance** as a suite (the CLI command exists; wire to CI)
- [ ] **A6.8** ⬜ **Security documentation**: threat model · data-flow diagram · network egress
      matrix · auth model · encryption model · backup/recovery · update procedure ·
      incident response · known limitations

## A7 · CI & release ⬜ all open

- [ ] **A7.1** Company Edition in GitHub Actions
- [ ] **A7.2** Installer tested on Linux / Windows / macOS
- [ ] **A7.3** Strict mode tested **with internet disabled**
- [ ] **A7.4** Strict mode tested **with malicious outbound attempts**
- [ ] **A7.5** Migration tests · upgrade tests · backup/recovery tests
- [ ] **A7.6** API + MCP compatibility tests
- [ ] **A7.7** OpenAPI + company manifest **generated**, not hand-written
- [ ] **A7.8** Published docs verified against the release
- [ ] **A7.9** **No upgrade silently changes privacy settings**
- [ ] **A7.10** Signed release bundles + release notes + migration instructions

## A8 · Acceptance criteria (from the original plan)

- [ ] **A8.1** ✅ One documented command installs the company environment
- [ ] **A8.2** ✅ Creates an independent company instance
- [ ] **A8.3** ✅ Company has its own PostgreSQL
- [ ] **A8.4** ✅ All company data on company-controlled infrastructure
- [ ] **A8.5** 🚧 Local AI models work without internet — *needs an end-to-end air-gap run*
- [ ] **A8.6** 🚧 AI conversations and memory remain local — *needs A3.9–A3.13*
- [ ] **A8.7** ⬜ Company users authenticate and collaborate — *A2.9–A2.13*
- [ ] **A8.8** ⬜ Company projects and tasks work — *A3.14*
- [ ] **A8.9** 🚧 MCP works locally — *A4.7*
- [ ] **A8.10** ⬜ Observatory works locally — *A9*
- [ ] **A8.11** ✅ Global hive disabled
- [ ] **A8.12** ✅ Cloud AI disabled
- [ ] **A8.13** ✅ Telemetry disabled
- [ ] **A8.14** ⬜ **External network access blocked at the OS level** — *A0.10*
- [ ] **A8.15** 🚧 Privacy verification suite passes — *A6.4–A6.7*
- [ ] **A8.16** ⬜ Backups and recovery work — *A2.7*
- [ ] **A8.17** ⬜ Updates do not compromise privacy — *A7.9*
- [ ] **A8.18** ✅ **An external AI can discover and explain the whole install from hivv.org**

> **Definition of success:** he installs HIVV, opens his browser, connects his
> company's AI tools, and starts solving real business problems — **without ever
> creating a public HIVV account, donating an API key, registering a global
> node, or sending company data to our infrastructure.**

## A9 · Company dashboard & observability ⬜ all open

Reuse HIVV-OBSERVATORY. Sections:

- [ ] **A9.1** Overview — status · users · projects · agents · models · workload
- [ ] **A9.2** AI infrastructure — models · throughput · GPU/CPU · RAM/VRAM · context · queue · routing
- [ ] **A9.3** Company memory — size · docs indexed · projects indexed · embedding model · search · storage
- [ ] **A9.4** Projects & tasks — active · assignees · agents working · completed · outstanding · outcomes
- [ ] **A9.5** **Privacy Observatory** (most prominent) — strict ON/OFF · hive BLOCKED/ENABLED ·
      cloud BLOCKED/ENABLED · external requests · **blocked attempts** · local model requests ·
      local DB status · last security verification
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

## C0 · Mesh config (the part that ships first) ⬜

- [ ] **C0.1** ⬜ **`HIVV_MESH_MODE`** — `strict-local` (default) · `private-mesh` · `public-hive`
- [ ] **C0.2** ⬜ **`HIVV_ALLOWED_PEERS`** — explicit allowlist, parsed into the policy
- [ ] **C0.3** ⬜ **Fail closed**: `private-mesh` with an **empty** allowlist = startup REJECTION
- [ ] **C0.4** ⬜ **Fail closed**: `private-mesh` + `HIVV_HIVE_JOIN=1` = REJECTION (a mesh is not the hive)
- [ ] **C0.5** ⬜ **Mandatory mutual/node auth** on every peer connection
- [ ] **C0.6** ⬜ `private_mesh` routing scope: loopback + company space + **allowlisted peers only**
      (relay · free pools · cloud · external APIs all hard-blocked)
- [ ] **C0.7** ⬜ `hivv doctor` / `hivv company` report mesh mode + peer count
- [ ] **C0.8** ⬜ `--private-mesh` + `--peers` flags on `companies/install-hivv.sh`
- [ ] **C0.9** ⬜ Document next to `--company-private` in **SKILL.md · ai.txt · companies/AGENTS.md**

## C1 · HIVV-NET ⬜

- [ ] persistent **Ed25519** node identities · cryptographic fingerprints
- [ ] authenticated peer connections · **prevent unauthenticated peers**
- [ ] investigate **libp2p** · **QUIC** alongside TCP
- [ ] NAT traversal · relay · CGNAT · outbound-only connections
- [ ] private company networks AND public distributed networks
- [ ] capability discovery · network health · revocation · reconnect · graceful shutdown
- [ ] **company-private nodes invisible to public discovery**

## C2 · HIVV-CRYPT ⬜

- [ ] authenticated key exchange · **X25519**
- [ ] **ChaCha20-Poly1305 / AES-256-GCM** · **HKDF-SHA-256** · **Ed25519** signatures
- [ ] **per-task unique keys** · **signed job manifests** · replay protection
- [ ] expiration · revocation · secure secret storage (OS keyring / TPM) · key rotation
- [ ] authenticated result envelopes
- [ ] **encryption happens BEFORE data leaves its owner**
- [ ] **private keys never leave owner-controlled environment**
- [ ] key recovery + backup documented · **interoperability tests**
- [ ] *Use established libraries. Never invent primitives.*

## C3 · HIVV-WORK ⬜

- [ ] jobs → subtasks · ids · dependencies · resource requirements
- [ ] **privacy classification levels 0–3** on every task
- [ ] worker selection · authorized dispatch · execution tracking
- [ ] failures · retries · **result verification** · merge
- [ ] human approval · cancellation · expiration
- [ ] local-only AND distributed execution · cost/resource limits
- [ ] prevent unauthorized task execution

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

## C4 · HIVV-COMPUTE ⬜

- [ ] discover local **and remote-authorized** models
- [ ] measure GPU/CPU · RAM/VRAM · context · throughput · latency
- [ ] capability advertisements · worker health · scheduling
- [ ] whole-model inference first, then investigate **block-sharded inference**
- [ ] session pinning · failover · local fallback
- [ ] **prevent external fallback in company-private mode**
- [ ] resource contribution accounting
- [ ] evaluate exposing prompts/activations/intermediate state to remote providers

## C5 · HIVV-MEMORY NETWORK ⬜ — **RAG stays client/company-side**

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

## C6 · HIVV-TRUST ⬜

- [ ] persistent identities · signed credentials · organization identities
- [ ] verified resources · peer endorsements
- [ ] uptime · successful completion · reliability · failed jobs · malicious reports
- [ ] **local** trust scoring · thresholds · revocation · **private trust lists**
- [ ] **never treat reputation as proof of confidentiality**

## C7 · Control plane / data plane separation ⬜ — *the key idea*

- [ ] **C7.1** ⬜ **Control plane** — nodes · capabilities · performance · trust ·
      availability. **Must never need private documents, prompts or memory.**
- [ ] **C7.2** ⬜ **Data plane** — encrypted payloads · compute · intermediate results ·
      encrypted outputs · storage. **Follows each job's classification.**
- [ ] **C7.3** ⬜ **The public discovery API must never become a backdoor into a
      private company instance** (enforced + tested)
- [ ] **C7.4** ⬜ Control plane may be relatively public; data plane is classified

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

## C9 · Observatory ⬜

[ ] topology · peers · compute · active jobs · task execution · GPU/CPU · RAM/VRAM ·
throughput · peer latency · trust scores · encryption status · key expiry · worker
reliability · job completion · contributions · **privacy violations** · blocked requests
— **live, without transmitting private job payloads**

## C10 · Security testing ⬜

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

**⚠ BOTH of the top two are ALREADY CLAIMED by another session — do not duplicate.**

The `ai-private-plan` branch (worktree `hivv-private-core`, HEAD `6c8f3f0`) is
actively building them, with uncommitted work in flight:

| Item | Their file | State |
|---|---|---|
| **A1.17 / A2.4** — read `HIVV_BIND_HOST` | `api/server.js` (bind + route gate) | uncommitted |
| **A0.9** — outbound audit | `api/lib/egress-guard.js` — patches **http/https/fetch/net/dns before any module opens a socket** | uncommitted |
| route gate + bearer auth | `api/lib/private-mode.js` + `tests/test_private_routes.py` (drift test) | uncommitted |

Their commit is titled *"the two-session reconciliation"* — they have already
seen `privacy-mode.js` / `egress-policy.js` and built these as the **enforcement
layer on top**. Their branch is stale vs `main`; rebasing it is theirs to do.

**So the next actor should take what nobody holds:**

1. **C0.1–C0.9** — the private-mesh config surface (`HIVV_MESH_MODE` ·
   `HIVV_ALLOWED_PEERS` · fail-closed empty allowlist · `private_mesh` routing
   scope · `--private-mesh` flag · docs beside `--company-private`).
   Nothing in any worktree touches this.
2. **A6.4** — `api/tests/company-privacy.test.js`, the network-isolation suite.
3. **A9.5** — the Privacy Observatory panel (makes the posture legible to a human).

**Still open and unclaimed:**

**Then, in order:**

3. **A5.15–A5.18** — `cli.html` · `connect.html` · `index.html` · agent cards
   (finishes the AI-discovery ask; an agent reading those three pages today still
   sees only hive-joining paths)
4. **C0.1–C0.9** — the mesh config surface (small, self-contained, unblocks C1–C11)
5. **A6.4** — `company-privacy.test.js`, the network-isolation suite
6. **A4.6 + A4.9** — partner/status surfaces describe the edition and stop leaking topology
7. **A9.5** — the Privacy Observatory panel (makes the whole thing legible to a human)

---

*Every item above came from this conversation. Nothing is dropped.*
