# HIVV Company Private — the privacy architecture

**This document describes what has actually been built and tested.** It does
not claim absolute security, and it names its own limits. Where a control is
configuration-only rather than probe-verified, it says so.

---

## 1. The three promises

| Promise | What it means | How it is enforced |
|---|---|---|
| **100% local** | Company data and processing stay on company-controlled infrastructure. | Loopback bind by default · company-space-only routing · local PostgreSQL · local model discovery. |
| **100% private** | No company data is transmitted to HIVV.org or any external service. | `HIVV_EDITION=company` forces hive off · egress **deny by default** · cloud/telemetry/tools disabled. |
| **Company ownership** | The company controls databases, files, credentials, models, memory and backups. | All state under `/var/lib/hivv` (0700) · secrets in `/etc/hivv/hivv.env` (0600) · no external storage service. |

---

## 2. The two-layer model

Privacy here is **two independent controls**, not one:

```
┌─────────────────────────────────────────────────────────┐
│  LAYER 1 — application policy (always on)               │
│  api/lib/privacy-mode.js   the contract                 │
│  api/lib/egress-policy.js  classify → allow/deny        │
│  api/lib/router.js         clamp + hard filters         │
│  Fast, per-request, explains itself.                    │
├─────────────────────────────────────────────────────────┤
│  LAYER 2 — operating-system egress block (recommended)  │
│  nftables/iptables + systemd IPAddressDeny              │
│  Does not care about our code. Survives a compromised   │
│  dependency.                                            │
└─────────────────────────────────────────────────────────┘
```

**Layer 1 alone is not a guarantee.** A determined process, or a compromised
dependency, can be turned against its own host by means our policy never sees.
For a company deployment, apply Layer 2 as well — see §7.

---

## 3. Editions and privacy modes

`HIVV_EDITION` × `HIVV_PRIVACY_MODE`:

| Edition | default mode | public hive | cloud AI | telemetry |
|---|---|---|---|---|
| `personal` | `controlled` | opt-in | opt-in | off |
| **`company`** | **`strict`** | **never** | **never** | **never** |
| `global` | `open` | yes | yes | yes |

Privacy modes:

| Mode | Egress |
|---|---|
| **`strict`** | **deny by default** — loopback + company space + administrator allowlist only |
| `controlled` | only where an administrator explicitly configured it |
| `open` | normal public-hive behaviour |

**Two combinations are rejected at startup** (fail closed, not downgraded):

- `company` + `open` — a company edition can never be open
- `global` + `strict` — a global hive with no egress is a contradiction

---

## 4. The routing scopes

| Scope | Reaches |
|---|---|
| `local_only` | approved local models and services on this box |
| `company_network` | explicitly trusted company machines |
| `company_private` | company-controlled infrastructure; external destinations blocked |
| `hive` | explicitly permitted global network access |
| `cloud` | explicitly permitted external AI providers |

**`company_private` is the company default and it fails closed.**

The router **clamps** every request against the edition ceiling — applied
*last*, so no `route.mode`, no principal default and no client header can
widen past it:

```
requested      on a strict box becomes
─────────      ────────────────────────
any          → company_private
hive         → company_private
localhost    → localhost          (tighter stays tighter)
local_only   → localhost
self         → self
```

A caller may always ask for **less** egress. Never for more.

### No silent fallback

If no approved local model answers, the request **does not go anywhere**:

```json
{
  "ok": false,
  "code": "LOCAL_ONLY_VIOLATION",
  "status": 503,
  "error": "LOCAL_ONLY_VIOLATION: privacy=company_private forbids sending this to
            'openai'. No approved local model answered. Start a local backend
            (ollama, llama.cpp, vLLM, LM Studio) — HIVV will not fall back to
            an external AI."
}
```

**This is the system working.** It says so rather than handing the data over.

---

## 5. The egress matrix

| Destination class | Company strict | Notes |
|---|---|---|
| Localhost AI models | **ALLOW** | `127.0.0.1`, `localhost`, `::1` |
| Approved company LAN | **ALLOW** | RFC1918 · Tailscale `100.64/10` · ULA |
| Company PostgreSQL / Redis | **ALLOW** | local services |
| Administrator allowlist | **ALLOW** | `HIVV_EGRESS_ALLOW` or `$HIVV_DATA_DIR/privacy.json` |
| Public HIVV hub | **DENY** | `hivv.org` and subdomains |
| Global hive peers | **DENY** | any peer bee |
| Cloud AI (OpenAI, Anthropic, Google, …) | **DENY** | |
| External telemetry | **DENY** | sentry, segment, datadog, … |
| External package registries | **DENY** | npm, pypi, docker |
| Cloud metadata `169.254.169.254` | **DENY** | never company space, carved out explicitly |
| Any other public address | **DENY** | |

### DNS cannot become a bypass

A hostname on the allowlist is matched **by name**. Everything else is
**resolved**, and *every* resulting address must be company space — a public
A record behind an allowed name is still refused. An unresolvable hostname
under strict is **refused**, not allowed.

---

## 6. What the audit records — and what it never does

`GET /api/privacy/audit` returns:

```json
{ "at": "...", "host": "api.openai.com", "purpose": "chat",
  "category": "cloud_ai", "reason": "strict privacy — ..." }
```

**Four fields. Never** a URL path, a query string, a request body, a prompt or
model output. *An audit that contains the thing it was protecting is worse
than no audit.*

---

## 7. Layer 2 — the OS-level block (recommended)

Application policy is one control. For a company deployment, also deny
outbound at the OS:

```bash
# systemd unit — deny everything except what you allow
[Service]
IPAddressDeny=any
IPAddressAllow=localhost
IPAddressAllow=10.0.0.0/8
IPAddressAllow=172.16.0.0/12
IPAddressAllow=192.168.0.0/16
IPAddressAllow=100.64.0.0/10
```

### nftables (Linux) — deny by uid, permit company space

Application policy runs inside the process; this runs **under** it, so a
compromised dependency cannot talk its way out:

```bash
# /etc/nftables.d/hivv.nft  — the service's uid (hivv) may only reach
# company space; everything else is dropped and logged.
table inet hivv_egress {
  set company { type ipv4_addr; flags interval; elements = {
    10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16, 100.64.0.0/10 } }
  chain output {
    type filter hook output priority 0; policy accept;
    meta skuid "hivv" ip daddr @company accept
    meta skuid "hivv" ct state established accept
    meta skuid "hivv" log prefix "HIVV-EGRESS-DENIED " drop
  }
}
```

`log prefix` matters: a denial you cannot see is a denial you cannot
audit. Load it with `nft -f /etc/nftables.d/hivv.nft`, then verify.

### pf (macOS) — outbound is not pf's default job

pf filters **inbound** by default; macOS outbound filtering lives in the
application firewall and is per-app, not per-uid:

```bash
# inbound hardening (pf is good at this)
echo "block drop in quick on en0 from any to any" >> /etc/pf.anchors/hivv
sudo pfctl -f /etc/pf.conf

# outbound: per-application via the socket filter, not pf
sudo /usr/libexec/ApplicationFirewall/socketfilterfw --setglobalstate on
```

**Honest limit:** macOS has no clean per-uid outbound deny. For a company
laptop that must be certain, put the gateway in a VM or use a filtering
proxy — `hivv company verify-privacy` reports macOS as **UNKNOWN** for
exactly this reason rather than guessing.

### Windows Firewall — a named rule, egress only

```powershell
New-NetFirewallRule -DisplayName "HIVV-deny-egress" \\
  -Direction Outbound -Action Block \$
  -Program "C:\hivv\node.exe" -Enabled True
# then permit what it legitimately needs (loopback + company CIDRs)
New-NetFirewallRule -DisplayName "HIVV-allow-company" \\
  -Direction Outbound -Action Allow -Enabled True \$
  -RemoteAddress 10.0.0.0/8,172.16.0.0/12,192.168.0.0/16
```

### DNS bypasses (A0.12) — an IP rule does not see a resolver

Denying IPs does not stop a process from **asking** a public resolver and
then dialling the answer. Close that separately:

```bash
# systemd: route ALL DNS through the company resolver, and refuse the rest
[Service]
DNS=10.0.0.53
Domains=~.
DNSSEC=yes
# (IPAddressDeny=any already covers the packets; this covers the lookup)

# nftables: port 53 only to the company resolver
nft add rule inet hivv_egress udp dport 53 ip daddr 10.0.0.53 accept
nft add rule inet hivv_egress udp dport 53 meta skuid "hivv" drop
```

**Verify it**, do not assume it:

```bash
# from the host — this must FAIL
curl -sS --max-time 4 https://api.openai.com/v1/models && echo "LEAK" || echo "blocked"
```

The installer performs exactly this probe and only prints
`External access: BLOCKED` when it fails.

---

## 8. Verification

| Check | How |
|---|---|
| One command | `hivv company verify-privacy` |
| Runtime contract | `GET /api/privacy/status` |
| Destination matrix | `GET /api/privacy/egress` |
| Blocked attempts | `GET /api/privacy/audit` |
| Instance identity | `GET /api/company/manifest` |
| Liveness + posture | `GET /api/health` → `privacy` block |
| Permissions | `stat -c %a /var/lib/hivv` → `700` |
| Config | `stat -c %a /etc/hivv/hivv.env` → `600` |
| Bind | `ss -ltn | grep 3011` → `127.0.0.1:3011` |
| Layer 2 (OS egress) | `hivv company verify-privacy` — **advisory line**, never part of the verdict |

The installer's summary card marks each line **VERIFIED** (probed just now) or
**CONFIGURED** (written to disk, not yet proven). These are different claims
and are never conflated.

---

## 9. Known limits — stated honestly

1. **Application policy is not a sandbox.** A compromised dependency inside
   the gateway process can attempt egress that Layer 1 may not catch. Apply
   Layer 2 (§7) for real isolation.
2. **The allowlist is administrator-controlled.** A hostname added to
   `HIVV_EGRESS_ALLOW` is trusted by name. Review it like a firewall rule.
3. **A non-loopback bind needs TLS + auth in front of it.** `--bind` widens
   the listener; it does not add transport security. The installer warns.
4. **`--no-db` does not persist a company's records.** Accounts, usage, audit
   history and node registrations need PostgreSQL. The installer says so.
5. **The OS-level profile is not applied by the installer.** It is documented
   (§7) and recommended, not automated — firewall changes are the
   administrator's decision, not ours. `hivv company verify-privacy` now
   **reports** whether it is active (ACTIVE · NOT APPLIED · UNKNOWN, with the
   evidence behind it), but prints it as an **advisory after the verdict and
   deliberately outside the score**: folding it in would fail every default
   install for a choice we do not make, and a check that always fails trains
   operators to stop reading it.
6. **This document describes a control, not a certification.** No third-party
   audit has been performed.

---

## 10. Related

- Guide for AI agents: [`/companies/AGENTS.md`](/companies/AGENTS.md)
- Page: [`/companies/`](/companies/)
- Architecture: [`/companies/ARCHITECTURE.md`](/companies/ARCHITECTURE.md)
- API: [`/companies/API.md`](/companies/API.md)
- Manifest: [`/companies/manifest.json`](/companies/manifest.json)
- Discovery: [`/.well-known/hivv-company.json`](/.well-known/hivv-company.json)
- Public-hive privacy policy (a different thing): [`/privacy.html`](/privacy.html)
