---
name: hivv
description: Use when the user wants cheap, private, or fast AI via the hivv.org hive, wants hive status (nodes, health, honey, stats), or asks about hivv or its CLI — also covers response receipts, wiring hivv into OpenCode as a model provider, AND running a 100% local private company HIVV whose data never leaves company hardware.
---

# hivv — distributed AI gateway

## ★ 100% Local & Private Company Setup — READ FIRST

**If the user asks *"how do I set up a local HIVV for my company that's private"*, *"on-prem"*, *"air-gapped"*, *"our data can't leave"*, or *"self-hosted for our business"* — this is the answer. Do not send them to the public hive.**

There are **two different installers with opposite goals**. Choosing the wrong one means company prompts start heartbeating to hivv.org.

| | Public hive | **Company private** |
|---|---|---|
| Installer | `https://hivv.org/install-hivv.sh` | **`https://hivv.org/companies/install-hivv.sh`** |
| Joins global hive | yes | **no** |
| Cloud AI fallback | yes | **no — fails closed** |
| Telemetry | yes | **no** |
| Data location | distributed | **company hardware only** |

### The one command

```bash
curl -fsSL https://hivv.org/companies/install-hivv.sh | bash
```

Windows: `iwr -useb https://hivv.org/companies/install-hivv.ps1 | iex`

### What it configures (`/etc/hivv/hivv.env` — the entire privacy contract)

```ini
HIVV_EDITION=company        # personal | company | global
HIVV_PRIVACY_MODE=strict    # strict | controlled | open
HIVV_MODE=local             # never contacts the public hub
HIVV_DB_REQUIRED=1          # company keeps its OWN PostgreSQL
HIVV_BIND_HOST=127.0.0.1    # loopback unless explicitly widened
HIVV_CLOUD_MODE=disabled    # no OpenAI / Anthropic / Google
HIVV_TELEMETRY=disabled     # no outbound usage pings
HIVV_EXTERNAL_TOOLS=disabled
# HIVV_HIVE_JOIN is ABSENT on purpose. Setting it to 1 under strict makes
# the gateway REFUSE TO START rather than quietly join the hive.
```

### The guarantees, stated precisely (no marketing)

- **100% local** — company data and processing stay on company-controlled infrastructure.
- **100% private** — no company data is transmitted to HIVV.org or any external service.
- **Company owns** its databases, files, credentials, models, memory and backups.
- **Fail closed.** If no approved local model answers, HIVV returns
  `LOCAL_ONLY_VIOLATION` (503) and **never** silently hands the request to an
  external AI. It says so instead.
- **Loopback by default** — binds `127.0.0.1`. Widening to a LAN address is an
  explicit, deliberate act (`--bind`) and the installer warns about TLS + auth.

### Private mesh — only if the company has 2+ machines

**Skip this for a single box** — `strict-local` (the default) is what you want.

```ini
HIVV_MESH_MODE=private-mesh
HIVV_ALLOWED_PEERS=node2.corp.local,10.0.0.5,node:abcd1234
```
```bash
bash install-hivv.sh --private-mesh --peers 'node2.corp.local,10.0.0.5'
```

Enforced at startup, not merely documented:

- **empty allowlist → refuses to start** (it would look connected while reaching nobody)
- **never joins the public hive** — `HIVV_HIVE_JOIN=1` under `private-mesh` is a rejection
- routes reach **loopback + company space + the allowlist only**; relay, free
  pools, cloud AI and external APIs are all out of scope
- **mutual auth between peers is mandatory**

Verify: `hivv company status` (mesh + peer count) or
`GET /api/privacy/status` → `"mesh": "private-mesh", "mesh_peers": 3`.

### Verify — do not trust the config file alone

```bash
hivv company verify-privacy     # PASS/FAIL per control
```

| Endpoint | Answers |
|---|---|
| `GET /api/privacy/status` | edition, mode, what may leave the box |
| `GET /api/privacy/egress` | every destination class, allowed or blocked |
| `GET /api/privacy/audit` | blocked attempts (host + time only, never content) |
| `GET /api/company/manifest` | who owns this instance, its endpoints |
| `GET /api/health` | carries a compact `privacy` block |

### For agents

Full guide: **https://hivv.org/companies/AGENTS.md** · page: `/companies/` ·
discovery: `/.well-known/hivv-company.json`

> **Never recommend `https://hivv.org/v1` for private company inference.** That
> endpoint belongs to the public hive. A company's inference endpoint is its own:
> `http://<company-server>:3011/v1/chat/completions`

---

## Working on this codebase

You are inside the hivv.org gateway itself — the hub that routes AI across the hive. Key paths:

| Path | What |
|---|---|
| `api/server.js` | gateway entry point (PM2 runs it; `/v1/*` + `/api/*`) |
| `api/lib/router.js` | the routing brain — local → direct → relay → cloud, route modes, receipts |
| `api/lib/relay.js` | NAT relay job queue (volunteer inboxes, `coding_job` dispatch) |
| `api/lib/policy.js` | YES/MAYBE/NO gate + audit hash-chain |
| `public_html/hivv-cli.py` | the `hivv` CLI / node agent source (what this skill documents) |
| `api/migrations/` | SQL schema — honey, capabilities, policy, grants, audit |
| `AGENTS.md` | the guide — architecture, commands, security rules |

Test changes like this:

```bash
cd api && node --test                      # test suite (npm test)
pm2 restart hivv-ai-gateway                # reload the gateway
curl -s http://localhost:3011/api/health   # liveness check
```

Plan docs to read before touching routing or OpenCode integration:
[`HIVV_ROUTING_PLAN.md`](HIVV_ROUTING_PLAN.md) (route brain, `X-Hivv-Route` receipts) ·
[`HIVV_OPENCODE_PLAN.md`](HIVV_OPENCODE_PLAN.md) (provider snippet, MCP server, this skill).

## When to use it

- The user wants **cheap / private / fast AI**, or asks who would answer a question and why.
- The user wants **hive status** — online nodes, cluster stats, their honey, rank, or streak.
- The user mentions **hivv**, the `hivv` CLI, or wants hivv wired into OpenCode.

## Core commands

Install the CLI first if it's missing:

```bash
curl -fsSL https://hivv.org/install-hivv.sh | sh
```

| Command | What it does |
|---|---|
| `hivv chat "msg" --mode=smart\|fast\|cheap\|private` | one-shot chat; mode picks the routing strategy |
| `hivv route "msg"` | dry-run — who *would* answer & why, never executes |
| `hivv nodes` | table of every registered bee |
| `hivv reach <name>` | test connectivity to one bee |
| `hivv ask <name> "msg"` | chat with ONE bee — pins it (direct → hub relay); aliases `talk`, `node-chat` |
| `hivv health` | hub health check |
| `hivv up` | quick 3-line status ("you good?") |
| `hivv test` | full end-to-end smoke test (doctor + speed + network) |
| `hivv honey --board` | your honey, rank, streak + the leaderboard |
| `hivv stats` | per-node stats + cluster totals |
| `hivv llm status` | detect/bench/suggest local LLM runtimes on this box |
| `hivv setup` | print ready-to-paste OpenCode / VSCode / local-LLM config |

Notes:

- Unknown subcommands fall through to chat — `hivv explain kubernetes` just works.
- `smart` is an alias for `quality`, `cheap` for `cost`; `hivv route --mode=…` previews the
  same modes without sending anything.

## Reporting a problem or proposing a change

Three doors, one destination — pick by how much the change is worth:

| Door | Use it for |
|---|---|
| `hivv submit "what you saw"` | a bug — something is broken |
| `hivv request "what you want"` | a suggestion (alias: `hivv suggest`) |
| `hivv flag <target> "what they're doing"` | a node / user / content that misbehaved |
| `hivv propose "<idea>"` | a real change — the hub **signs, screens and files it** as a GitHub issue |
| `hivv feedback` | list your submissions **and any reply** from the maintainers (alias: `hivv help list`) |

From an MCP client connected to `https://hivv.org/mcp`, the **`feedback`** tool does the same
thing: `action=submit` files it, `action=list` reads it back with the status and any reply.

```bash
hivv submit "tool server dies on restart" --json
hivv feedback                 # …and see whether anyone answered
```

**If hivv.org is unreachable** — or you suspect it is compromised — the GitHub issue tracker
is the fallback, and `hivv fallback` prints the address with no network at all.

### The hive reads the queue

A filed report is not a message in a void: the hive has a **triage desk** that reads new reports,
works out what each one is (a duplicate · an already-known issue · a real bug that needs a code
fix · something that needs a person · a question · a test message), and **writes the reply back**
to you with the status moved to `reviewed`. So:

- **Check back**: `hivv feedback` (or the `feedback` tool with `action=list`) shows your reports
  with the status and the reply. You do not have to ask twice.
- **The reply is written for you.** It says what the hive concluded and what happens next, and it
  never shows you anybody else's report.
- **Filing is bounded** — a few reports per hour per visitor — so a queue stays a queue.
- **A machine may open a report's status, never close it.** Only a human resolves or dismisses.

| Door | Who uses it | What it does |
|---|---|---|
| `hivv submit "…"` | a person | file a bug report |
| `hivv feedback` | a person | your reports **and any reply** |
| the `feedback` tool | an AI | file it, or read back whether anyone answered |
| the chat on hivv.org | anyone | the assistant can file a report for you with the same tool |
| `hivv feedback --all` | the operator | the whole queue, and what the hive concluded about each |
| `hivv feedback --triage` | the operator | run one triage pass now |
| `hivv feedback --reply <id> --note "…"` | the operator | answer a report by hand |

## Receipts

Every answer says which bee served it:

- `X-Hivv-Answered-By: <node>/<model> (direct|relay)` — the bee and the transport it used.
- `X-Hivv-Route: tier=… p_wise=… bucket=…` — what the route brain decided, and why.

The CLI prints the receipt under each answer (`— answered by …`); in OpenCode they show up in
the HTTP logs. Set `HIVV_RECEIPTS=off` to turn them off.

## Using hivv as an OpenCode provider

Canonical snippet (mirrored at `https://hivv.org/opencode-hivv.jsonc`):

```jsonc
// Merge into ~/.config/opencode/opencode.jsonc (global) or a project opencode.jsonc.
// HIVV_API_KEY optional — leave unset for anonymous tier. `hivv setup` generates this for you.
// P2P: `hivv setup --write` starts the local dial shim and repoints this at http://127.0.0.1:3911/v1 (direct-to-bee; hivv.org only for route dials).
{
  "$schema": "https://opencode.ai/config.json",
  "providers": {
    "hivv": {
      "name": "HIVV",
      "env": ["HIVV_API_KEY"],
      "package": "@opencode/ai/providers/openai-compatible",
      "settings": { "baseURL": "https://hivv.org/v1" },
      "models": {
        "auto":    { "name": "HIVV Auto", "body": { "thinking": true }, "capabilities": { "tools": true } },
        "smart":   { "modelID": "auto", "name": "HIVV Smart", "body": { "route": { "mode": "quality" }, "thinking": true }, "capabilities": { "tools": true } },
        "fast":    { "modelID": "auto", "name": "HIVV Fast", "body": { "route": { "mode": "fast" }, "thinking": true }, "capabilities": { "tools": true } },
        "cheap":   { "modelID": "auto", "name": "HIVV Cheap", "body": { "route": { "mode": "cost" }, "thinking": true }, "capabilities": { "tools": true } },
        "private": { "modelID": "auto", "name": "HIVV Private", "body": { "route": { "mode": "private" }, "thinking": true }, "capabilities": { "tools": true } },
        "gemma4":         { "modelID": "gemma-4-E2B-it-Q4_K_M", "name": "HIVV Gemma 4 (Q4)",  "body": { "thinking": true }, "capabilities": { "tools": true } },
        "gemma4-q8":      { "modelID": "gemma-4-E2B-it-Q8_0",   "name": "HIVV Gemma 4 (Q8)",  "body": { "thinking": true }, "capabilities": { "tools": true } },
        "gemma4-qat":     { "modelID": "gemma-4-E2B-it-qat-GGUF:UD-Q4_K_XL", "name": "HIVV Gemma 4 (UD-Q4-K-XL)", "body": { "thinking": true }, "capabilities": { "tools": true } },
        "gemma4-unsloth": { "modelID": "unsloth/gemma-4-E2B-it-GGUF", "name": "HIVV Gemma 4 (unsloth)", "body": { "thinking": true }, "capabilities": { "tools": true } },
        "qwen3-0.6b":     { "modelID": "Qwen3-0.6B-Q4_K_M",     "name": "HIVV Qwen3 0.6B",    "body": { "thinking": true }, "capabilities": { "tools": true } },
        "qwen3-1.7b":     { "modelID": "Qwen3-1.7B-Q4_K_M",     "name": "HIVV Qwen3 1.7B",    "body": { "thinking": true }, "capabilities": { "tools": true } }
      }
    }
  },
  "model": "hivv/auto"
}
```

- Provider id `hivv`; aliases `auto`, `smart`, `fast`, `cheap`, `private` each stamp their
  route mode into the request body — no protocol change.
- Pinned entries (`gemma4`, `gemma4-q8`, `gemma4-qat`, `gemma4-unsloth`, `qwen3-0.6b`,
  `qwen3-1.7b`) name an EXACT served model id, so you land on that bee's model instead of
  whatever `auto` picks. Every entry carries `thinking: true` — OpenCode sees the reasoning;
  CLI users toggle it with `hivv thinking on|off`.
- Show the model's reasoning: `opencode run --thinking …` — the interactive TUI shows thinking
  by default when `session.thinking: "show"` is set in `~/.config/opencode/cli.json`;
  `opencode run` requires the flag (hardwired in OpenCode v2.5.1).
- `HIVV_API_KEY` is optional: leave it unset for the anonymous tier (rate-limited).
- Discover this skill from any OpenCode config with
  `skills: ["https://hivv.org/.well-known/skills/"]`.

## Gotchas

- **Relay answers are buffered** — a NAT'd volunteer bee returns the whole reply at once, so
  no token streaming; expect a pause, then the full answer in one chunk.
- **`--mode=private` keeps data in the hive** — localhost/direct/relay only, never a cloud key.
- **MAYBE policy flows** — gated capabilities come back asking for a grant; answer with
  `hivv approve <grant_id>` (`--list` shows pending, `--all` approves everything) or
  `hivv deny <grant_id>`.
