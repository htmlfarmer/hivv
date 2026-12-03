# HIVV Company Private — API reference

The API surface of a **company-owned, 100% local** HIVV instance.

> These endpoints run on **your company's server**, not on hivv.org.
> Base URL: `http://<company-server>:3011`

---

## Inference — OpenAI compatible

Point any OpenAI SDK at your own instance:

```python
from openai import OpenAI
client = OpenAI(base_url="http://localhost:3011/v1", api_key="any")
r = client.chat.completions.create(
    model="auto",
    messages=[{"role": "user", "content": "hello"}],
)
print(r.choices[0].message.content)
```

| Method | Path | Purpose |
|---|---|---|
| `POST` | `/v1/chat/completions` | chat completions (streaming supported) |
| `GET` | `/v1/models` | models this instance can serve |
| `POST` | `/api/chat` | simple SSE chat |

On a strict install a request that cannot be served locally returns:

```json
{
  "ok": false,
  "code": "LOCAL_ONLY_VIOLATION",
  "status": 503,
  "error": "…No approved local model answered. HIVV will not fall back to an external AI."
}
```

---

## Privacy verification

Read-only, no database required.

| Method | Path | Answers |
|---|---|---|
| `GET` | `/api/privacy/status` | edition, privacy mode, profile, every egress gate |
| `GET` | `/api/privacy/egress` | the destination matrix — live allow/deny per class |
| `GET` | `/api/privacy/audit` | blocked attempts (**host + purpose + time only**) |
| `GET` | `/api/company/manifest` | instance identity, ownership, endpoints |
| `GET` | `/api/health` | liveness + a compact `privacy` block |

### `GET /api/privacy/status`

```json
{
  "data": {
    "ok": true,
    "edition": "company",
    "privacy_mode": "strict",
    "profile": "Company Private",
    "data_location": "company_controlled",
    "external_egress": false,
    "hive": false,
    "cloud_ai": false,
    "telemetry": false,
    "database": "required",
    "bind": "127.0.0.1",
    "routing_mode": "company_private",
    "allowed_privacy_values": ["local_only", "company_private", "hive", "any"],
    "enforced_by": {
      "privacy_mode": "api/lib/privacy-mode.js",
      "egress": "api/lib/egress-policy.js",
      "routing": "api/lib/router.js",
      "bind": "api/server.js"
    }
  }
}
```

If the configuration is contradictory the door answers **500** with the
reason — the instance refuses to serve rather than run with a broken promise.

### `GET /api/privacy/egress`

```json
{
  "data": {
    "mode": "deny",
    "default": "deny",
    "allowlist": [],
    "blocked_count": 3,
    "destinations": [
      { "class": "local_ai",         "example": "http://127.0.0.1:8080/v1/chat/completions",
        "allowed": true,  "category": "company_space", "reason": "company/loopback address" },
      { "class": "cloud_ai",         "example": "https://api.openai.com/v1/chat/completions",
        "allowed": false, "category": "cloud_ai",      "reason": "strict privacy — destination is outside company space" },
      { "class": "public_hub",       "example": "https://hivv.org/api/health",
        "allowed": false, "category": "hive_hub",      "reason": "strict privacy — destination is outside company space" },
      { "class": "cloud_metadata",   "example": "http://169.254.169.254/latest/meta-data",
        "allowed": false, "category": "cloud_metadata","reason": "cloud metadata endpoint — never company space" }
    ]
  }
}
```

Verdicts are produced by the **real classifier**, so this can never drift from
the code that enforces it.

### `GET /api/privacy/audit`

```json
{
  "data": {
    "total": 3,
    "shown": 3,
    "excludes": ["request bodies", "URL paths", "query strings", "prompts", "model output"],
    "attempts": [
      { "at": "2026-12-02T14:22:01.000Z", "host": "api.openai.com",
        "purpose": "chat", "category": "cloud_ai",
        "reason": "strict privacy — destination is outside company space" }
    ]
  }
}
```

**Four fields by design.** An audit containing the thing it protected would be
worse than no audit.

---

## Health

| Method | Path | Notes |
|---|---|---|
| `GET` | `/api/health` | includes a `privacy` block |

```json
{
  "status": "healthy",
  "database": "connected",
  "providers": 1,
  "privacy": {
    "ok": true, "edition": "company", "privacy_mode": "strict",
    "profile": "Company Private", "external_egress": false,
    "public_hive": false, "cloud_ai": false, "telemetry": false,
    "bind": "127.0.0.1", "more": "/api/privacy/status"
  }
}
```

---

## MCP

`http://localhost:3011/mcp` — the same toolkit as the public hive, running
against **your** models and **your** memory. Per-tool permissions and the
YES/MAYBE/NO policy gate apply. **No external MCP servers by default.**

---

## What is NOT here

A company instance does **not** expose these, by design:

| Absent | Why |
|---|---|
| `/api/nodes/register`, heartbeat | no public hive participation |
| `/api/keys/donate` | no key sharing with a public network |
| `/api/bridge/*` | no hive-to-hive bridging |
| cloud provider routes | `HIVV_CLOUD_MODE=disabled` |
| telemetry egress | `HIVV_TELEMETRY=disabled` |

---

## Related

- Guide for agents: [`/companies/AGENTS.md`](/companies/AGENTS.md)
- Privacy architecture: [`/companies/PRIVACY.md`](/companies/PRIVACY.md)
- Architecture: [`/companies/ARCHITECTURE.md`](/companies/ARCHITECTURE.md)
- OpenAPI: [`/openapi.yaml`](/openapi.yaml)
- Public-hive API (a different thing): [`/api.html`](/api.html)
