# MCP against a company-private HIVV

**Full guide:** [`AGENTS.md`](AGENTS.md)

A company instance runs its own MCP server — same protocol as the public hive,
pointed at **your** models, **your** memory, on **your** network.

## Endpoint

```text
http://localhost:3011/mcp
```

Streamable HTTP, stateless. Optional Bearer auth; the same policy gate as
`/api/chat`.

## Connecting

**OpenCode** (`~/.config/opencode/opencode.jsonc`):

```jsonc
{
  "mcp": {
    "hivv-company": {
      "type": "remote",
      "url": "http://localhost:3011/mcp",
      "enabled": true
    }
  }
}
```

**Claude Desktop / any MCP client:** remote server URL `http://localhost:3011/mcp`.

> Use the company's own address from off-box — `http://<company-server>:3011/mcp`.
> **Never** `https://hivv.org/mcp` for company data: that is the public hive.

## What changes in private mode

| | Public hive | Company private |
|---|---|---|
| Where inference runs | any bee / cloud | **company models only** |
| Memory / knowledge | shared per policy | **company vaults only** |
| External MCP servers | possible | **none by default** |
| Tool results | may leave | **stay local** |
| Gated tools | MAYBE → grant | same gate, company admins approve |

Tools still carry the YES / MAYBE / NO policy verdict. Sensitive operations
still require approval — `hivv approve <grant>`.

**No external MCP servers by default.** Adding one is an administrator action,
and every outbound call from a private install must pass `egress-guard` and
`private-mode.isPrivate()` — a tool that could phone home is a privacy bug
even if it "only checks for updates".

## Suggested company tools

| Tool | Capability |
|---|---|
| `calculator`, `current_time`, `timezone_convert`, `translate` | local, allow-tier |
| `text_parser`, `file_read`, `file_search` | local data, policy-gated |
| `memory` | **company vaults** — permission-checked per principal |
| `web_search`, `web_fetch` | **disabled by default** (`HIVV_EXTERNAL_TOOLS=disabled`) — enabling them is an explicit administrator decision, and each call is still egress-checked |

## Verify

```bash
curl -s localhost:3011/api/privacy/status   # edition, mode, what may leave
hivv company status                          # mesh + peers too
```

If MCP tools start failing with `LOCAL_ONLY_VIOLATION`, a tool is trying to
reach outside company space. That is the gate working — fix the tool's
destination, don't widen the policy.
