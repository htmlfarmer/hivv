# HIVV DISTRIBUTED WORK FABRIC — private mesh, encrypted collaboration, private knowledge

**Status: PLAN / OPEN TODO.** Priority: HIGH. This is the roadmap for turning
HIVV from "a private box" into "a private MESH" — several company machines
solving one problem together, without any of the work leaving the company.

Companion: the Company Private edition already ships (see
[`companies/AGENTS.md`](public_html/companies/AGENTS.md),
`api/lib/privacy-mode.js`). **This plan extends it; it does not replace it.**

---

## 0. The objective

Build a distributed AI work network combining:

- distributed AI inference · whole-model compute sharing · model sharding
- encrypted peer-to-peer communication · cryptographic identities
- trust-based routing · distributed knowledge storage · private company memory
- secure task execution · work verification

**Hard rule:** participation in the global network is **never** a requirement
for a company installation. A company may run a complete, useful HIVV with
zero external connectivity.

---

## 1. Two kinds of HIVV network

| | **Private HIVV** | **Global HIVV** |
|---|---|---|
| Company data | local | **never automatically shared** |
| Company memory | local | **never automatically shared** |
| AI compute | local or approved peers | voluntarily shared |
| Job exchange | internal | optional |
| Node discovery | **private** | distributed |
| Encryption | required | required |
| Trust | company-controlled | distributed |
| Administration | the company | individual node owners |

**The most important innovation: distribute WORK, not private information.**

### The shape of a private mesh

```
                       COMPANY
                          |
              +-----------+-----------+
              |           |           |
           node 1      node 2      node 3     (5 computers, 3 models)
              |           |           |
              +-----------+-----------+
                          |
              HIVV_ALLOWED_PEERS allowlist
              mutual authentication REQUIRED
                          |
                 NO PUBLIC HUB
                 NO CLOUD AI
                 NO FREE POOLS
```

---

## 2. Four levels of distributed work

Different work deserves different exposure. HIVV must classify every task.

| Level | What leaves the company? | Privacy |
|---|---|---|
| **0. Local** | **Nothing** | Highest |
| **1. Sanitized** | a redacted, non-sensitive task | High — subject to re-identification risk |
| **2. Encrypted storage** | encrypted data + searchable representations | Depends on encryption **and what metadata is exposed** |
| **3. Confidential compute** | data processed inside a protected execution environment | Depends on hardware, attestation and verification |

**Level 0** is the default. Nothing leaves; the job runs on company hardware.

**Level 1 example.** The company asks other AI nodes:

> *"Find five ways manufacturing companies can reduce inventory costs."*

There is no reason to reveal internal financial records. The general question
goes out; suggestions come back; evaluation happens locally. **The company
decides what is general enough to ask.**

**Level 3** — confidential computing via TEEs. Much stronger for genuinely
sensitive information, but it brings hardware, attestation and implementation
requirements.

> **Ordinary encrypted connections are NOT sufficient for Level 3.** TLS/Noise
> protects the pipe; it does not protect the computation. A worker that must
> see plaintext to run an ordinary inference request **can inspect that
> plaintext**. Encryption protects the connection and the stored payload —
> not the compute. Say so; never advertise distributed inference as
> confidential because the transport is encrypted.

---

## 3. THE SEPARATION: control plane vs data plane

**This is the idea HIVV must get right.**

### Control plane — coordinates the network

May know:

- which nodes are available
- what capabilities they offer
- approximate performance · trust level
- which tasks they accept · current availability

**Must NOT need to know** the company's private documents, prompts or memory.

### Data plane — carries the actual work

- encrypted task payloads · computation · intermediate results
- encrypted outputs · storage operations

**Must follow the security classification and access policy of each job.**

```
CONTROL PLANE (may be relatively public)
  discovery · capabilities · trust · availability · scheduling
        │
        │  never carries: documents, prompts, memory, keys
        ▼
DATA PLANE (classified per job)
  encrypted payloads → compute → encrypted results → local verification
```

This separation is what lets HIVV run a **public global network** while a
**private company instance stays independent** — the public door never becomes
a backdoor into a company's data plane.

> **Law:** the public HIVV discovery API must never become an entry point
> into a private company instance.

---

## 4. The work flow (the 9 steps)

For a 20-person company with 5 computers and 3 models analysing a business
problem:

1. **Create a private job.**
2. **Break it into smaller tasks.**
3. **Identify which tasks can be shared** (level 0–3 classification).
4. **Find appropriate computing resources** (capability + trust match).
5. **Encrypt each task** (unique key per task).
6. **Send authorized work to other nodes** (authenticated peers only).
7. **Receive results.**
8. **Verify results** (signature + validation).
9. **Combine everything locally** → company memory.

```
COMPANY
   |  generate task key
   v
ENCRYPT TASK
   |  sign job manifest (Ed25519) + expiry + replay nonce
   v
FIND TRUSTED WORKER
   |  authenticate worker (mutual auth)
   v
SEND ENCRYPTED PAYLOAD
   v
WORKER
   |  execute ONLY the authorized task
   v
ENCRYPT RESULT
   v
COMPANY
   |  verify signature → decrypt → validate output
   v
LOCAL COMPANY MEMORY
```

### Per-task cryptographic discipline

- generate a **unique** encryption key per task
- authenticate the recipient before anything is sent
- **sign the job manifest**
- include **expiration and replay protection**
- encrypt the response
- verify the worker's signature on the way back
- **destroy temporary secrets** when done

---

## 5. The five subsystems

| Subsystem | Responsibility |
|---|---|
| **HIVV-NET** | connect computers and organizations |
| **HIVV-WORK** | distribute and coordinate jobs |
| **HIVV-CRYPT** | encrypt, authenticate and authorize work |
| **HIVV-MEMORY** | private knowledge and distributed memory |
| **HIVV-TRUST** | node identity, reputation and permissions |

---

## 6. Config surface (the part that ships first)

```ini
# topology: what this box is
HIVV_MESH_MODE=private-mesh      # strict-local | private-mesh | public-hive

# who it may talk to (REQUIRED and non-empty for private-mesh)
HIVV_ALLOWED_PEERS=node2.corp.local,node3.corp.local,10.0.0.5,node:9f3a…

# identity (Ed25519, generated once, never leaves the box)
HIVV_NODE_KEY=/var/lib/hivv/keys/node.ed25519
```

| `HIVV_MESH_MODE` | Meaning |
|---|---|
| `strict-local` | **default** — this box only. The Company Private posture. |
| `private-mesh` | this box **+ `HIVV_ALLOWED_PEERS`**, mutual auth mandatory. **Never** the public hive. |
| `public-hive` | global hive participation (the historical behaviour). |

**Fail closed:** `private-mesh` with an **empty** allowlist is a startup
**rejection**, not a warning. `private-mesh` + `HIVV_HIVE_JOIN=1` is also a
rejection — a mesh is not the public hive.

---

## 7. The API groups

### Control plane (discovery — may be relatively public)

| Endpoint | Function |
|---|---|
| `GET /v1/network/nodes` | discover participating nodes |
| `GET /v1/network/capabilities` | discover computing capabilities |
| `GET /v1/network/trust` | retrieve trust information |

### Data plane (work — classified, authenticated, tenant-scoped)

| Endpoint | Function |
|---|---|
| `POST /v1/work/jobs` | create and manage jobs |
| `POST /v1/work/tasks` | create and distribute subtasks |
| `POST /v1/work/dispatch` | dispatch authorized work |
| `POST /v1/work/results` | receive results |
| `POST /v1/work/verify` | verify returned work |

### Cryptography

| Endpoint | Function |
|---|---|
| `GET /v1/crypto/keys` | manage public keys and key exchange |
| `GET /v1/crypto/identities` | manage cryptographic identities |
| `GET /v1/crypto/policies` | manage encryption and privacy policies |

### Memory

| Endpoint | Function |
|---|---|
| `GET /v1/memory/vaults` | manage private knowledge vaults |
| `POST /v1/memory/share` | authorize knowledge sharing |
| `POST /v1/memory/search` | search authorized knowledge |

### Observatory

| Endpoint | Function |
|---|---|
| `GET /v1/observatory/network` | network observability |
| `GET /v1/observatory/work` | distributed job monitoring |

> **All private APIs enforce authentication, authorization and tenant
> boundaries.** Rate-limit job creation. Prevent replay. Record local audit
> events. Version the API.

---

## 8. Recommended cryptographic building blocks

**Use established libraries. Do not invent primitives.**

| Purpose | Technology |
|---|---|
| Node identity | **Ed25519** |
| Digital signatures | **Ed25519** |
| Secure key exchange | **X25519** |
| Symmetric encryption | **ChaCha20-Poly1305** or **AES-256-GCM** |
| Key derivation | **HKDF-SHA-256** |
| Transport encryption | **Noise protocol** |
| Secret management | OS keyring / **TPM** where available |
| Confidential computation | **TEE** (investigation) |
| Encrypted vector search | **homomorphic encryption** (research) |

Node private keys **never leave** their owner-controlled environment. Document
key recovery and backup. Rotate keys. Ship cryptographic **interoperability
tests**.

---

## 9. The work exchange (the interesting part)

Thousands of computers, each offering something different:

| Participant | Offers |
|---|---|
| Company A | RTX 5090 GPU |
| University B | scientific research models |
| Individual C | RTX 3090 GPU |
| Company D | local legal research AI |
| Researcher E | mathematics expertise |
| Company F | large document processing capacity |

A company requests capability, not a machine:

```json
{
  "intent": "solve_problem",
  "capabilities": [
    "mathematical_reasoning",
    "document_analysis",
    "llm_inference"
  ],
  "minimum_trust": "verified",
  "privacy_level": "sanitized",
  "max_cost": 0,
  "require_encrypted_transport": true
}
```

HIVV finds suitable resources. **The company chooses which work to share.**
Results return to the originating company. **Nobody automatically gets access
to its private memory.**

This is a far more interesting proposition than another AI model marketplace.

---

# THE PHASES

## PHASE 1 — HIVV-NET

`api/lib/network/` · `node-identity.js` `peer-manager.js`
`peer-discovery.js` `peer-connection.js` `peer-authentication.js`
`transport-security.js` `network-registry.js` `network-policy.js`

- [ ] persistent **Ed25519** node identities
- [ ] cryptographic node fingerprints
- [ ] authenticated peer connections
- [ ] investigate native **libp2p** integration
- [ ] TCP and **QUIC** where appropriate
- [ ] NAT traversal · relay · CGNAT · **outbound-only** connections
- [ ] private company networks **and** public distributed networks
- [ ] node capability discovery · network health
- [ ] **prevent unauthenticated peer connections**
- [ ] node revocation · reconnect · graceful shutdown
- [ ] **company-private nodes invisible to public discovery**

## PHASE 2 — HIVV-CRYPT

`api/lib/crypto/` · `identity.js` `key-exchange.js` `key-manager.js`
`encryption.js` `signatures.js` `job-envelope.js` `access-control.js`
`key-rotation.js` `secret-storage.js`

- [ ] authenticated key exchange
- [ ] **ChaCha20-Poly1305 / AES-256-GCM** encryption
- [ ] **HKDF** key derivation · **Ed25519** signatures
- [ ] **per-job** encryption keys
- [ ] signed job manifests · replay protection
- [ ] expiration and revocation
- [ ] secure secret storage · key rotation
- [ ] authenticated result envelopes
- [ ] **encryption happens BEFORE data leaves its owner**
- [ ] **private keys never leave owner-controlled environment**
- [ ] document key recovery and backup
- [ ] cryptographic interoperability tests

## PHASE 3 — HIVV-WORK

`api/lib/work/` · `job-manager.js` `task-manager.js` `task-planner.js`
`task-dispatcher.js` `worker-manager.js` `worker-executor.js`
`result-manager.js` `result-validator.js` `retry-manager.js` `job-policy.js`

- [ ] create jobs · break into subtasks · assign ids
- [ ] task dependencies · resource requirements
- [ ] **privacy classification (levels 0–3)**
- [ ] select suitable workers · dispatch authorized tasks
- [ ] track execution · handle failures · retry
- [ ] **verify returned results** · merge results
- [ ] human approval · cancellation · expiration
- [ ] local-only **and** distributed execution
- [ ] cost and resource limits · prevent unauthorized execution

## PHASE 4 — HIVV-COMPUTE

Start with whole-model inference through existing OpenAI-compatible local
providers; then investigate distributed sharding.

- [ ] discover local **and remote-authorized** models
- [ ] measure GPU/CPU · RAM/VRAM · context windows · throughput · latency
- [ ] model capability advertisements · worker health checks
- [ ] compute scheduling · whole-model inference
- [ ] investigate **block-sharded inference**
- [ ] session-pinned execution · worker failover · local fallback
- [ ] **prevent external fallback in company-private mode**
- [ ] resource contribution accounting

> **Security note:** evaluate the implications of exposing model prompts,
> activations and intermediate state to remote compute providers. **Do not
> advertise distributed inference as confidential merely because transport
> is encrypted.**

## PHASE 5 — HIVV-MEMORY NETWORK

`api/lib/memory-network/` · `vault-manager.js` `vector-manager.js`
`embedding-manager.js` `storage-provider.js` `encrypted-vectors.js`
`knowledge-access.js` `retrieval-router.js` `knowledge-sharing.js`
`retention-manager.js`

**RAG and memory stay client/company-side:**
- [ ] independently owned knowledge vaults
- [ ] **local** document ingestion · **local** embedding · **local** vector search
- [ ] private storage providers · multiple providers · tenant isolation
- [ ] encrypted storage · encrypted backup
- [ ] investigate **partially homomorphic encryption** for vector search
- [ ] investigate secure similarity search
- [ ] prevent unauthorized retrieval · deletion and retention
- [ ] **keep original documents with their owners**
- [ ] selective knowledge sharing · **company memory local by default**

**If sharding vector/graph indices across internal company nodes: encrypt each
chunk/shard client-side (AES-256-GCM or XChaCha20-Poly1305) with keys held
only by the querying company client.**

> **Caution:** ordinary encrypted vectors may not support ordinary similarity
> search. Evaluate the real mathematical properties, information leakage, key
> ownership and query privacy of any searchable-encryption implementation
> before shipping it.

## PHASE 6 — HIVV-TRUST

`api/lib/trust/` · `identity-registry.js` `credentials.js`
`reputation.js` `endorsements.js` `trust-scoring.js`
`node-verification.js` `revocation.js` `trust-policy.js`

- [ ] persistent node identities · signed credentials · organization identities
- [ ] verified computing resources · peer endorsements
- [ ] uptime · successful completion · reliability · failed jobs
- [ ] malicious behaviour reports
- [ ] **local** trust scoring · trust thresholds · node revocation
- [ ] organizations maintain **private trust lists**
- [ ] **never treat reputation as proof of confidentiality**

## PHASE 7 — HIVV-WORK API

The endpoint groups in `7.

- [ ] generate OpenAPI documentation
- [ ] authenticate all private endpoints
- [ ] per-organization authorization
- [ ] validate all task envelopes · reject unauthorized destinations
- [ ] enforce privacy classification
- [ ] rate-limit job creation · prevent replay · record local audit
- [ ] API versioning

## PHASE 8 — HIVV-OBSERVATORY

Dashboard sections: network topology · connected peers · available compute ·
active jobs · task execution · GPU/CPU utilisation · RAM/VRAM · network
throughput · peer latency · trust scores · encryption status · key expiration ·
worker reliability · job completion · resource contributions · **privacy
violations** · blocked requests.

- [ ] live visualisation **without transmitting private job payloads**

## PHASE 9 — SECURITY TESTING

- [ ] authenticated peer identity · encrypted transport
- [ ] job signature validation · replay protection
- [ ] unauthorized workers cannot access jobs
- [ ] company memory isolation
- [ ] **company-private installations cannot join the global network**
- [ ] **external fallback is disabled**
- [ ] private keys are not transmitted · key rotation · worker revocation
- [ ] deleted tasks unreachable through application interfaces
- [ ] **sensitive information does not leak through logs**
- [ ] malicious workers · network interruption · corrupted results
- [ ] duplicate task delivery · compromised peer credentials
- [ ] storage-node compromise · backup and recovery

---

## IMPLEMENTATION ORDER

**P0**
1. HIVV-CRYPT foundation
2. HIVV-NET authenticated communication
3. HIVV-WORK local job engine
4. Company privacy integration
5. Whole-model distributed compute
6. Task verification

**P1**
7. HIVV-TRUST
8. Distributed storage
9. Private knowledge sharing
10. Observatory integration
11. Advanced routing

**P2**
12. Model block sharding
13. Confidential computing (TEE)
14. Homomorphic vector search
15. Secure multiparty computation
16. Advanced decentralized reputation

---

## DEFINITION OF SUCCESS

A company can operate its own private HIVV installation and:

- solve problems locally
- selectively request assistance from other HIVV nodes
- contribute its own approved computing resources
- encrypt and authenticate distributed jobs
- receive and verify results
- keep its documents, memory, credentials and sensitive information under its
  own control

**Global collaboration is optional, granular and governed by explicit
permissions.**

---

## What already ships (do not rebuild)

| Piece | Where |
|---|---|
| Company Private edition, fail-closed privacy | `api/lib/privacy-mode.js` |
| Egress classification + deny-by-default | `api/lib/egress-policy.js` |
| Router clamp, `LOCAL_ONLY_VIOLATION` | `api/lib/router.js` |
| Privacy doors | `api/routes/privacy-routes.js` |
| Company installer | `public_html/companies/install-hivv.sh` |
| AI-facing guide | `public_html/companies/AGENTS.md` |
| `hivv company verify-privacy` | `public_html/hivv-cli.py` |
