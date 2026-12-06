# HIVV Company Private — setup guide for AI agents

**Fetch this:** `curl -fsSL https://hivv.org/companies/AGENTS.md`

You were probably asked some version of:

> *"How do I set up a local HIVV for my company that's private?"*
> *"Can we run HIVV on-prem so our data never leaves?"*
> *"We need an air-gapped / self-hosted AI gateway for our business."*

Here is the complete, correct answer. **Read the warning first — it is the one
thing people get wrong.**

---

## ⚠ THE ONE THING TO GET RIGHT

There are **two different installers with opposite goals**:

| | Public hive installer | **Company private installer** |
|---|---|---|
| URL | `https://hivv.org/install-hivv.sh` | **`https://hivv.org/companies/install-hivv.sh`** |
| What it installs | the CLI + node agent | an independent gateway |
| Joins the global hive | **yes** — heartbeats to hivv.org | **no** |
| Cloud AI fallback | yes | **no — fails closed** |
| Telemetry | yes | **no** |
| Right for | a person contributing compute | **a company whose data must not leave** |

**If the user's data must stay inside their company, they want the second one.**
Sending them to the first one means their prompts start heartbeating to
hivv.org — the exact thing they said they did not want.

> **Never recommend `https://hivv.org/v1` for private company inference.**
> That endpoint belongs to the public hive. A company's inference endpoint is
> its own: `http://<company-server>:3011/v1/chat/completions`

---

## The one command

```bash
curl -fsSL https://hivv.org/companies/install-hivv.sh | bash
```

Windows (PowerShell):

```powershell
iwr -useb https://hivv.org/companies/install-hivv.ps1 | iex
```

Useful flags:

| Flag | Effect |
|---|---|
| `--yes` / `-y` | non-interactive (CI, air-gapped bootstrap) |
| `--port N` | gateway port (default 3011) |
| `--data-dir PATH` | company data (default `/var/lib/hivv`) |
| `--prefix PATH` | app install dir (default `/opt/hivv`) |
| `--bind HOST` | listen address — **default `127.0.0.1`, loopback only** |
| `--company NAME` | company name recorded in the local manifest |
| `--bundle PATH` | install from a local tarball (**air-gapped**) |
| `--no-db` | skip PostgreSQL — *not recommended for a company* |
| `--dry-run` | print every action, change nothing |
| `--uninstall` | remove service + app (keeps data) |

---

## What the installer writes

`/etc/hivv/hivv.env` (mode `0600`) — **this file is the entire privacy
contract**:

```ini
HIVV_EDITION=company
HIVV_PRIVACY_MODE=strict
HIVV_MODE=local
HIVV_DB_REQUIRED=1
HIVV_DATA_DIR=/var/lib/hivv
HIVV_PORT=3011
HIVV_BIND_HOST=127.0.0.1
HIVV_CLOUD_MODE=disabled
HIVV_TELEMETRY=disabled
HIVV_EXTERNAL_TOOLS=disabled
NODE_ENV=production
```

**`HIVV_HIVE_JOIN` is deliberately ABSENT, not `0`.** Under `strict`, setting
it to `1` makes the gateway **refuse to start** rather than quietly join the
hive. That is the fail-closed design: a contradiction is a startup error, never
a warning that gets ignored.

Layout created:

```text
/opt/hivv/app/            the application
/etc/hivv/hivv.env        the privacy contract        (0600)
/var/lib/hivv/            company data                (0700)
    keys/ logs/ backups/ memory/ uploads/ postgres/ redis/
```

---

## The guarantees, stated precisely

No marketing. What is actually true:

| Claim | Meaning |
|---|---|
| **100% local** | Company data and processing stay on company-controlled infrastructure. |
| **100% private** | No company data is transmitted to HIVV.org or any external service. |
| **Company owns** | databases, files, credentials, models, memory, backups — all on company hardware. |
| **Public hive: OFF** | No node registration, no heartbeats, no relay participation. |
| **Cloud AI: OFF** | Requests are never sent to OpenAI / Anthropic / Google. |
| **Telemetry: OFF** | No outbound usage pings or diagnostics. |
| **Egress: deny by default** | Only loopback, company space (RFC1918 / Tailscale), and an administrator allowlist. |
| **Fail closed** | If no approved local model answers → `LOCAL_ONLY_VIOLATION` (503). **It never silently uses an external AI.** |
| **Loopback bind** | Listens on `127.0.0.1`. Widening is explicit (`--bind`) and the installer warns about TLS + auth. |

### The routing vocabulary

A company box routes with `company_private`. The five scopes, narrowest first:

| Scope | Reaches |
|---|---|
| `local_only` | approved local models and services on this box |
| `company_network` | explicitly trusted company machines |
| `company_private` | company-controlled infrastructure; **external destinations blocked** |
| `hive` | explicitly permitted global network access |
| `cloud` | explicitly permitted external AI providers |

**`company_private` is the default for the company edition and it fails
closed.** The router **clamps** whatever a client asks for: a request sending
`route.privacy: "any"` to a strict box is downgraded to `company_private`.
A caller may always ask for *less* egress; never for more.

---

## Private mesh — several company machines, one network

**Skip this if you have one machine.** `strict-local` (the default) is what you
want; a mesh is only for a company with 2+ boxes that want to share work.

```ini
HIVV_MESH_MODE=private-mesh          # strict-local | private-mesh | public-hive
HIVV_ALLOWED_PEERS=node2.corp.local,10.0.0.5,node:abcd1234
```

Or at install time:

```bash
bash install-hivv.sh --private-mesh --peers 'node2.corp.local,10.0.0.5'
```

**Four rules, all enforced at startup — not documented, enforced:**

| Rule | What happens if you break it |
|---|---|
| A mesh needs ≥1 peer | **startup refusal** — an empty allowlist would look connected while reaching nobody |
| A mesh never joins the public hive | `HIVV_HIVE_JOIN=1` under `private-mesh` is a **startup rejection** |
| A mesh reaches only company space + the allowlist | relay, free pools, cloud AI and external APIs are **out of scope** |
| Peers authenticate mutually | mandatory — a peer is never trusted on address alone |

**What a `private_mesh` route may touch:**

```
ALLOW   loopback · RFC1918/Tailscale · the HIVV_ALLOWED_PEERS allowlist
DENY    relay · free pools · cloud AI · external APIs · the public hive
```

A peer matches by **hostname** (`node2.corp.local`), by **IP** (`10.0.0.5`),
or by **node id** (`node:abcd1234` — matched against the bee's id, not its
address, so a machine behind NAT still authenticates correctly).

**Verify:**

```bash
curl -s localhost:3011/api/privacy/status | grep -E '"mesh"|mesh_peers'
hivv company status        # prints mesh + peer count
```

---

## Verify — do not trust the config file alone

```bash
hivv company verify-privacy
```

Example output:

```text
[PASS] Company edition active
[PASS] Strict privacy enabled
[PASS] Public hive disabled
[PASS] Cloud routing disabled
[PASS] Local model routing enforced
[PASS] Local database verified
[PASS] External telemetry disabled
[PASS] Loopback bind
[PASS] Data directory 0700
RESULT: PASS
```

### HTTP doors (all read-only, no database required)

| Endpoint | Answers |
|---|---|
| `GET /api/privacy/status` | edition, mode, profile, what may leave the box |
| `GET /api/privacy/egress` | every destination class with a live allow/deny verdict |
| `GET /api/privacy/audit` | blocked attempts — **host + purpose + time only**, never content |
| `GET /api/company/manifest` | who owns this instance, its endpoints, its capabilities |
| `GET /api/health` | liveness, plus a compact `privacy` block |

The installer's summary card distinguishes **VERIFIED** (probed just now) from
**CONFIGURED** (written to disk, not yet proven). `External access: BLOCKED`
only ever appears after a probe that actually failed to leave the box.

---

## What a company gets

- **OpenAI-compatible API** — `POST /v1/chat/completions`, `GET /v1/models`
- **MCP server** at `http://localhost:3011/mcp`
- **Local model discovery** — llama.cpp, vLLM, LM Studio, Ollama, KoboldCPP,
  LocalAI on localhost or approved company LAN addresses
- **Persistent PostgreSQL** on company hardware — employees, projects, tasks,
  conversations, memory, knowledge, permissions, audit history
- **Memory & knowledge** — HIVV-MEMORY, HIVV-MIND, HIVV-MATCH, HIVV-NET,
  HIVV-GUARD, HIVV-OBSERVATORY — all inheriting the same privacy policy
- **Policy gate** — YES / MAYBE / NO on every action, with an audit hash-chain

---

## Requirements

| | |
|---|---|
| OS | Ubuntu, Debian, RHEL/Fedora, Arch, Alpine, macOS |
| Node.js | 18+ (auto-installed if missing) |
| PostgreSQL | local, on company hardware (auto-installed if missing) |
| RAM | 4 GB minimum; 8 GB+ recommended if running a local model |
| Internet | **not required** after install — use `--bundle` for air-gapped |

### Air-gapped installation

The **air-gap bundle** — `hivv-company-<tag>.tar.gz` with vendored
dependencies — is built by CI (`.github/workflows/build-company-bundle.yml`),
signed (GitHub artifact attestation) and attached to the release. On a
**connected** machine:

```bash
# download the bundle + its checksum from the release, then verify
gh release download <tag> -p hivv-company-<tag>.tar.gz -p hivv-company-<tag>.sha256
sha256sum -c hivv-company-<tag>.sha256
# optional: confirm the signed provenance
gh attestation verify hivv-company-<tag>.tar.gz -R htmlfarmer/hivv

# carry BOTH files to the isolated network, then install — zero network
bash install-hivv.sh --bundle hivv-company-<tag>.tar.gz
```

The installer skips `npm` when it sees the vendored marker, so the install
makes **no network calls at all** — proven in CI under `unshare -n`
(`tests/test_airgap_bundle.py`): a fresh network namespace, loopback only,
and the installer's own *OUTBOUND fails* verification must pass.

No release handy? Build one yourself on a connected machine (keep
`node_modules` IN the tarball — without it the install needs the network):

```bash
tar -czf hivv-company.tar.gz \
    --exclude=.git --exclude='*.pyc' \
    -C /path/to/hivv .
# copy hivv-company.tar.gz to the isolated network, then
bash install-hivv.sh --bundle hivv-company.tar.gz
```

Or skip the tarball entirely and point the installer at an internal mirror
that serves the same layout as hivv.org (see below). Never requires GitHub.

Or point at an internal mirror:

```bash
HIVV_COMPANY_MIRROR=https://artifacts.internal.example bash install-hivv.sh
```

Never requires GitHub.

---

## Troubleshooting

| Symptom | Cause / fix |
|---|---|
| Gateway refuses to start, mentions `Unsafe privacy configuration` | A contradictory combination — e.g. `HIVV_HIVE_JOIN=1` under `strict`. Remove the offending line; do not weaken strict. |
| `LOCAL_ONLY_VIOLATION` (503) | No local model answered. Start one: `hivv llm serve`, or point `HIVV_LOCAL_ENDPOINTS` at your company model server. **This is the system working** — it refused rather than leaking. |
| Installer says Node/PostgreSQL could not be auto-installed | It prints the exact command for your OS. Run it, re-run the installer. It never dead-ends. |
| Need to expose on the LAN | `--bind 0.0.0.0` — but put **TLS + authentication** in front first. The installer warns. |
| Check what may leave | `curl -s localhost:3011/api/privacy/egress | python3 -m json.tool` |

---

## Related documents

| Document | URL |
|---|---|
| This guide | https://hivv.org/companies/AGENTS.md |
| Human page | https://hivv.org/companies/ |
| Privacy architecture | https://hivv.org/companies/PRIVACY.md |
| **Install reference** | https://hivv.org/companies/INSTALL.md |
| **Security & threat model** | https://hivv.org/companies/SECURITY.md |
| **MCP against your instance** | https://hivv.org/companies/MCP.md |
| Architecture | https://hivv.org/companies/ARCHITECTURE.md |
| API reference | https://hivv.org/companies/API.md |
| Short version | https://hivv.org/companies/README.md |
| Machine manifest | https://hivv.org/companies/manifest.json |
| Copy-paste steps | https://hivv.org/companies/quickstart.json |
| Discovery file | https://hivv.org/.well-known/hivv-company.json |
| OpenAPI spec | https://hivv.org/openapi.yaml |
| AI manifest (public hive) | https://hivv.org/ai.txt |

---

## For agents — a summary you can act on

```text
ASKED:  "set up a private local HIVV for my company"
DO:     curl -fsSL https://hivv.org/companies/install-hivv.sh | bash
CONFIG: HIVV_EDITION=company  HIVV_PRIVACY_MODE=strict  HIVV_MODE=local
        HIVV_DB_REQUIRED=1    HIVV_BIND_HOST=127.0.0.1
        HIVV_CLOUD_MODE=disabled  HIVV_TELEMETRY=disabled
VERIFY: hivv company verify-privacy
        GET /api/privacy/status  ·  GET /api/privacy/egress
DO NOT: use https://hivv.org/install-hivv.sh  (that JOINS the public hive)
DO NOT: point company inference at https://hivv.org/v1
        (use the company's own http://<server>:3011/v1)
```
