# HIVV Company Private — architecture

How a company-owned HIVV instance is built, and what is different from the
public hive.

---

## The one difference that matters

The public hive and a company instance run **the same gateway**. What differs
is a single resolved contract:

```
HIVV_EDITION=company  ×  HIVV_PRIVACY_MODE=strict
```

There is no fork, no separate codebase, no second product. Company Edition is
a **deployment profile with enforced boundaries**.

---

## Layout

```
/opt/hivv/app/              the application
    api/                    gateway (Node.js/Express)
    public_html/            the web UI
/etc/hivv/hivv.env          the privacy contract            (0600)
/var/lib/hivv/              company data                   (0700)
    keys/                   provider keys, if any
    memory/                 HIVV-MEMORY records
    uploads/                documents, attachments
    backups/                on company storage only
    logs/                   application + security + audit
    postgres/               database files (if self-hosted)
```

---

## The components, and their privacy posture

| Component | Public hive | Company private |
|---|---|---|
| Gateway (`api/server.js`) | binds `0.0.0.0` behind Caddy | binds **`127.0.0.1`** |
| PostgreSQL | shared hub database | **company's own**, required |
| Model sources | local + peers + cloud | **local + approved company LAN only** |
| Node registration | every node registers | **never** |
| Relay | volunteer bees answer jobs | **disabled** |
| Bridge (hive-to-hive) | enabled | **disabled** |
| Free pools / key donation | enabled | **disabled** |
| Telemetry | on | **off** |
| Updates | from hub/GitHub | **manual, from your mirror** |

---

## Request flow on a strict instance

```
client
  │
  ▼
/api/chat, /v1/chat/completions
  │
  ▼
policy gate  (YES / MAYBE / NO — unchanged)
  │
  ▼
privacy clamp   ← HIVV_EDITION × HIVV_PRIVACY_MODE applied LAST
  │                any/hive → company_private
  ▼
candidate filter (loopback + RFC1918 + Tailscale only)
  │
  ├─ local model answers ──► 200  (X-Hivv-Answered-By)
  │
  └─ none answers ──► LOCAL_ONLY_VIOLATION (503)
                      **no relay, no cloud, no silent fallback**
```

Three gates, in order, and the privacy clamp is **last** so nothing upstream
can widen past it.

---

## Data flow — what never leaves

| Data | Destination |
|---|---|
| Prompts and completions | nowhere — served and stored locally |
| Conversations / memory | `/var/lib/hivv/memory`, local PostgreSQL |
| Documents and uploads | `/var/lib/hivv/uploads` |
| Embeddings | local embedding model, local vector store |
| Credentials | `/etc/hivv/hivv.env` (0600), company-managed |
| Usage / audit history | company PostgreSQL |
| Backups | company-controlled storage |
| Telemetry | **none** |

---

## Local model discovery

Probed on loopback and approved company addresses only — **no external model
registry is ever queried** under strict:

| Runtime | Default port |
|---|---|
| llama.cpp | 8080, 8081, 8082, 8090 |
| Ollama | 11434 |
| LM Studio | 1234 |
| vLLM | 8000 |
| Text-generation-webui | 5000 |

Add your own with `HIVV_LOCAL_ENDPOINTS=http://10.0.0.12:8000/v1`.

**No automatic model downloads** without administrator approval.

---

## Scaling out within the company

A company may run several gateways and point them at each other over the
company network — that is `company_network` scope: explicitly trusted company
machines. What it never does is reach a machine **outside** the company.

---

## What is deliberately absent

- **Public node registration** — the instance is not a bee.
- **Relay** — a relay bee is by definition another machine.
- **Bridge** — no hive-to-hive peering.
- **Free pools / key donation** — no credential leaves.
- **Cloud providers** — `HIVV_CLOUD_MODE=disabled`.
- **Telemetry** — `HIVV_TELEMETRY=disabled`.
- **External tools** — `HIVV_EXTERNAL_TOOLS=disabled`.

---

## Related

- Guide for agents: [`/companies/AGENTS.md`](/companies/AGENTS.md)
- Privacy architecture: [`/companies/PRIVACY.md`](/companies/PRIVACY.md)
- API: [`/companies/API.md`](/companies/API.md)
- Manifest: [`/companies/manifest.json`](/companies/manifest.json)
