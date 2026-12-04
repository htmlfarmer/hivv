# HIVV-KEYS — your keys, your box, one AI per conversation

**Status: shipped (2026-12-03)** · Plan: this file · Tests: `api/tests/key-share.test.js`,
`api/tests/cloud-tier.test.js`, `tests/test_hivv_keys.py`

## What this is

One command that takes a URL and gives you a working, private, optionally
shared AI key:

```bash
hivv keys add https://token-plan-sgp.xiaomimimo.com/v1
```

It detects the provider, detects the wire format, asks for the key (never
echoed), verifies it against the live API, asks how private it should be and
what share of your daily tokens the hive may spend, writes it to your own
machine (0600, outside every repository), registers it with the hub as a
PERSONAL key, and proves the whole path with one real completion.

Then:

```bash
hivv keys list                 # every key on this box — never the key itself
hivv keys share mimo 2         # the hive may spend 2% of your daily tokens
hivv keys probe mimo           # test it DIRECTLY — hivv.org is not involved
hivv setup keys                # the same flow, one word shorter
```

## The four laws

### L1 — A key lives on YOUR machine, or in the hub's encrypted store. Never in git.

The key file is `$STATE_DIR/keys/<name>.json`, mode 0600, under
`~/.local/share/hivv/` — outside the checkout, outside the config directory's
git history, outside every `git status`. The hub's copy is encrypted at rest
(AES-256-GCM, `api/lib/crypto-utils.js`). The CLI never prints key material:
`hivv keys list` prints a fingerprint (`sk-c…3b8`), and only
`hivv keys export` prints a key — after asking, and saying that it will land
in the shell history.

### L2 — PERSONAL means personal. The binding is enforced.

A personal key is bound to the caller's VERIFIED scopes (`user:<id>`,
`visitor:<id>`, `node:<id>`) and nobody else may spend it. The router's
ownership gate (`router.js keyCandidates`) is a hard filter — the model-pin
fallback may relax the MODEL, never the OWNERSHIP.

**The bug this law uncovered:** `AIKey` never loaded the `principal` column.
`keyCandidates` has read `k.key.principal` since K2 shipped and always found
`undefined` — so every visitor- or node-bound key (exactly what
`hivv add --personal` creates from a bee) classified as `donated / system
key` and was spent **hive-wide**. The binding was stored, indexed, documented
and enforced… on a field that was never populated. One line, one leak.

### L3 — The share is a CEILING, not a hole.

`share_pct = 2` means: *the hive may spend up to 2% of YOUR OWN measured daily
token spend on this key.* The effective cap is
`min(2% of your daily tokens, share_max_tokens_per_day)`.

- **2% of nothing is nothing.** Until you have actually spent tokens on the
  key today, the hive's allowance is 0. A share is a percentage OF A
  MEASUREMENT, never a flat grant.
- Your own traffic never counts against the share.
- A restart SHRINKS the allowance (the window is in-process), never grows it.
- The share never relaxes ownership — it opens your key to the hive, and it
  never opens anybody else's key to you.

### L4 — ONE AI per conversation. The context stays hot.

The provider that answered a conversation last turn is tried FIRST on the
next turn of that conversation, so the model holding your context stays
holding it. It is a **preference, not a pin**: the candidate list is
reordered, never truncated, so a 429 on the remembered provider still falls
through to the next one.

The conversation is identified by an explicit `conversation_id` when the
client sends one, and otherwise by a fingerprint of the **first user
message** (plus the first system message) — which does not change as the
transcript grows. Two conversations from one person are two conversations.

## What else was fixed on the way

| # | Finding | Fix |
|---|---|---|
| 1 | `PROVIDER_DEFAULTS` defined `minimax` **three times** and `together` twice. An object literal keeps the LAST value, so MiniMax lost its `model` AND its `vision: false` — `resolveModel('auto', …)` returned `null` and every auto-routed MiniMax request died with *"no model configured"*. | One definition each; pinned by a test that reads the SOURCE, because the duplicate is invisible at runtime. |
| 2 | `mimo` was routable (provider row, `PROVIDER_DEFAULTS`, `CLOUD_PROVIDERS`) but **not donatable** — it was missing from the donation allow-list, so `POST /api/keys/donate` answered *"unknown provider"* for a provider the router would have routed to. | `minimax`, `mimo`, `xiaomi` added to the allow-list. |
| 3 | `mimo` had **no default model** at all. | `mimo-v2.6-pro` / `MiniMax-M3.1-Flash`. |
| 4 | **The live cloud tier lost its privacy gate.** The dry-run always said `private` ⇒ `['local','direct','relay']` (no cloud), but the gate was dropped when the cloud tier was extracted into `_tryCloudTier` (commit `b7d658c`) and never carried over — so a `route.mode=private` request could still be answered by a cloud provider. | The gate is checked INSIDE `_tryCloudTier`, before a single candidate is built. A gate is a gate: no weight buys it back. |
| 5 | **`users.api_key` had no writer.** It is the credential the `/v1` surface authenticates and the one OpenCode carries as `HIVV_API_KEY` — and nothing could mint one. | `GET`/`POST /api/auth/api-key` — shown once, rotatable. |
| 6 | A personal key bound to ONE scope, so a person who proved themselves twice (session + bee, or session + API key) could not reach their own key from their other surface. | The key binds to **every** verified scope the caller proved (comma-separated). Only verified scopes are ever listed. |
| 7 | The Bearer `users.api_key` was not a key-binding scope — so the token OpenCode carries could chat on a personal key but never MANAGE one. | `keyScopesOf` accepts it. One identity, one set of rights. |

## The two paths

**DIRECT** — `hivv keys probe <name>`, or OpenCode pointed straight at the
provider. hivv.org is never asked; the key never leaves the box.

**HIVV AUTO** — OpenCode → `https://hivv.org/v1` with `model: "auto"` → the
hub ranks the clouds on the same factor vector the bees use → your personal
key is a candidate → the answer comes back with `X-Hivv-Answered-By` naming
the provider that served it. `auto` is not a mode: it means *balanced*.

```jsonc
// ~/.config/opencode/opencode.jsonc — the key never appears in this file
{
  "providers": {
    "minimax": {
      "package": "@opencode/ai/providers/openai-compatible",
      "settings": {
        "baseURL": "https://api.minimax.io/v1",
        "apiKey": "{file:/home/you/.local/share/hivv/keys/minimax.key}"
      }
    }
  }
}
```

## The five gaps, closed (2026-12-04)

1. **hivv keys status** — the share is a CEILING, and a ceiling nobody can
   see is a guess. The hub already tracks the owner's spend and the hive's
   spend APART; nothing surfaced it. The verb reads the same window the share
   is measured against: *your tokens today · the hive's today · the ceiling ·
   what is left*, with the source named, and a dead door REFUSING rather than
   showing a fabricated zero.
2. **The durable counters are written.** ai_keys.total_requests,
   total_tokens_used and last_used_at were READ by the donor's usage door and
   WRITTEN by nothing — so every key's totals read zero, for ever. They are
   written now, fire-and-forget: a reply never waits on a counter.
3. **Rotation is honest.** hivv keys add --replace retires the previous row
   BEFORE registering the new one, so there is never a moment with two live
   keys. The CLI's own removal went through a SESSION-only door, so the
   deactivation never actually happened from the CLI at all; both now use one
   Bearer-capable door (PATCH /api/keys/:id/state).
4. **The list says WHICH MODEL the key will use.** * means the provider's
   default — a DIFFERENT model per provider — and it is resolved, because it
   is the one thing an operator wants to know before their money is spent.
5. **hivv keys rotate-hivv** — mints a new users.api_key AND rewrites the
   file OpenCode reads, atomically at 0600. Minting one elsewhere left
   OpenCode sending the old one and failing quietly. DELETE /api/auth/api-key
   revokes.

### And the three bugs that would have kept the 2% at zero

**(a) The stream reported no usage at all.** The hub talks to a cloud
provider through a CAPTURE, not the socket, so the provider took the
*streaming* branch — and that branch reported only a rough delta count. The
owner's tokens were counted as ZERO, so the share's base was always zero.

**(b) The stream was never ASKED for the usage.** Without
`stream_options: {include_usage: true}` every frame carries `"usage": null`
and the number never appears. The request asks for it now, and a provider
that 400s because it does not know the field is asked again, once, without
it — the usage is a nicety, the reply is the job.

**(c) One usage shape, read one way.** A provider's raw usage is SNAKE
(`prompt_tokens`); the hub's own accounting objects are CAMEL
(`inputTokens`). Reading one with the other's field names made a reply's
size `undefined + undefined` = NaN — and the spend window correctly
refuses to count a NaN. One normaliser now (`api/lib/usage-shape.js`).

### And the bug that would have kept the 2% at zero

The hub talks to a cloud provider through a CAPTURE, not the socket — so the
provider took the STREAMING branch, and that branch reported only a rough
delta count and NO usage at all. The owner's tokens were counted as zero, so
the share's base (2% of YOUR daily tokens) was always zero, and the hive's
share could never open — no matter how much the owner spent. A stream now
keeps the usage block the provider sends and rides it out with the reply.

## Files

- `api/lib/key-share.js` — the share law (NEW)
- `api/lib/conversation-affinity.js` — one AI per conversation (NEW)
- `api/lib/providers.js` — `AIKey.principal` + the share fields; the
  `PROVIDER_DEFAULTS` duplicates
- `api/lib/key-donation.js` — the donation allow-list; the share is validated
  at the door
- `api/lib/router.js` — the ownership gate honours the share; the cloud tier
  honours the privacy gate; the affinity reorders; the spend is split
- `api/server.js` — the share fields on the donation; `PATCH
  /api/keys/:id/share`; `GET`/`POST /api/auth/api-key`; `conversation_id`
- `api/migrations/055_ai_key_share.sql` — `share_pct`,
  `share_max_tokens_per_day`
- `public_html/hivv-cli.py` — the `hivv keys` family
