# Security architecture — HIVV Company Private

This documents **what has been built and tested**, and **what has not**. Where
a control is configuration-only rather than probe-verified, it says so.

## Threat model (what we defend against)

| Goal | Adversary |
|---|---|
| Company data leaving company infrastructure | misconfiguration, a bug, a dependency that phones home |
| A request silently handed to an external AI | a routing fallback, an exhausted local pool |
| A public endpoint becoming a backdoor into the instance | an unauthenticated route, a spoofed identity |
| Accidental exposure to the LAN | a default bind of `0.0.0.0` |
| Secrets in source or history | a committed key, a leaked log line |

**Out of scope (stated plainly):** a compromised kernel, a compromised
*administrator*, and a malicious model provider the company deliberately
configured. Physical access to the box defeats most of this.

## The layers

```
LAYER 1 — application policy (always on)
  api/lib/privacy-mode.js    the contract — editions, modes, mesh, fail-closed
  api/lib/egress-policy.js   classify → allow/deny, DNS-proof
  api/lib/egress-guard.js    patches http/https/fetch/net/dns BEFORE any
                             module can open a socket (installed at server.js:6)
  api/lib/router.js          _clampPrivacy + LOCAL_ONLY_VIOLATION, relay gate

LAYER 2 — operating-system egress block (RECOMMENDED, not automated)
  nftables/iptables · systemd IPAddressDeny
```

**Layer 1 alone is not a guarantee.** A compromised dependency inside the
gateway process can attempt egress our policy never sees. Apply Layer 2 for
real isolation — see §"OS-level egress".

## Data flow — where a company's bytes can go

One diagram, because every control above exists to keep these arrows where
they are. **Solid = stays on the box. Dashed = leaves, and only when an
administrator opened the door.**

```
                    ┌──────────────────────────────────────────────┐
   staff / agent ──▶│  gateway  127.0.0.1:3011                    │
   (MCP, chat,      │                                             │
    API, browser)   │   prompts ──────▶ local model (llama/ollama) │──▶ reply
                    │                  ──────────────▶ stays local │    (in)
                    │                                             │
                    │   memory · docs · uploads                   │
                    │      └─▶ $HIVV_DATA_DIR  (files)            │
                    │      └─▶ company PostgreSQL (optional)      │
                    │            ── never a public DB ──           │
                    │                                             │
                    │   posture: hivv.env  (0600)                 │
                    └──────────────────────────────────────────────┘
                         │                    │
                         │ DASHED             │ DASHED
                         ▼                    ▼
              ┌──────────────────┐   ┌─────────────────────────┐
              │ admin allowlist  │   │ backups (manual carry)  │
              │ + company LAN    │   │ AES-256-CBC if --pass.. │
              │ (explicit hosts) │   │ → off the machine YOUR  │
              └──────────────────┘   │   way, not a cron to    │
                                     │   somewhere public       │
                                     └─────────────────────────┘

   ══ BLOCKED BY DEFAULT, no configuration needed ══
   cloud AI  ·  public hive  ·  telemetry  ·  external tools
   external memory  ·  OS-level egress (once §7 is applied)
```

**Reading it:**

1. **Prompts never reach a model that is not this box's.** Local inference
   is the only arrow out of the gateway's top half, and it points at
   `127.0.0.1`. If no local model answers, the request fails honestly —
   it is never re-pointed at a cloud provider (`LOCAL_ONLY_VIOLATION`).
2. **Memory and documents have no outbound arrow at all.** They land in
   `$HIVV_DATA_DIR` or the company database. There is no code path that
   ships them outward, because there is no outward path to ship them on.
3. **What leaves is only what an administrator opened**: the explicit
   egress allowlist and the company LAN. Both are names the operator
   wrote, reviewed like firewall rules.
4. **Backups leave by hand.** `hivv backup` writes to local disk and tells
   you to carry it off; it never uploads. Encryption is opt-in per archive
   (`--passphrase-file`), because the passphrase is yours to keep.
5. **The dashed lines are the entire attack surface.** Everything solid is
   process-local. If a control in the sections above is not working, an
   arrow in this diagram has moved — and `hivv company verify-privacy`
   is how you check it.

**Where this is enforced** (not just described): `api/lib/egress-guard.js`
patches sockets **before any module loads**, `api/lib/privacy-mode.js`
fails closed at startup on a contradictory config, and the router refuses
an external fallback rather than substituting one. The diagram is the claim;
those three files are the proof.

---

## Controls

### 1. Fail-closed configuration

An unknown edition, an unknown privacy mode, or a contradictory combination is
a **startup error**, never a warning:

- `company` + `open` · `global` + `strict`
- `strict` + `HIVV_HIVE_JOIN=1` / `HIVV_CLOUD_MODE=enabled` / `HIVV_TELEMETRY=enabled`
- `private-mesh` with an **empty** `HIVV_ALLOWED_PEERS`
- `private-mesh` + `HIVV_HIVE_JOIN=1` (a mesh is not the hive)

Strict is **sticky**: no individual env var can widen it.

### 2. No silent fallback

If no approved local model answers, the request goes **nowhere**:

```json
{ "code": "LOCAL_ONLY_VIOLATION", "status": 503,
  "error": "…HIVV will not fall back to an external AI." }
```

### 3. Egress, deny by default

| Class | Strict |
|---|---|
| Loopback · RFC1918 · Tailscale | **ALLOW** |
| Administrator allowlist | **ALLOW** |
| Public hive · peers · cloud AI · external telemetry | **DENY** |
| Cloud metadata `169.254.169.254` | **DENY** (never company space) |
| Anything else public | **DENY** |

A hostname is resolved and **every** address must be company space — an
allowlisted *name* pointing at a public IP is still refused.

### 4. Bind

Default `127.0.0.1`. The posture reports the **effective** bind (the value
`listen()` actually took), so `/api/health` and `/api/privacy/status` can
never disagree — pinned by a test comparing both against the socket.

### 5. Secrets

Generated at install, written to `/etc/hivv/hivv.env` (`0600`, this user
only) and exported to USER scope. Never committed. `scripts/scan_secrets.py`
gates every push — working set **and** git history.

**Where keys actually live.** Long-term keys are held by
`api/lib/crypto/secret-store.js`: **keyring-first** (the OS's own facility —
libsecret `secret-tool` on Linux, Keychain `security` on macOS) with a
`0600` atomic file underneath as the floor. The store never *claims* a
backend it isn't using: if the keyring refuses, the file takes the secret and
**the fallback is recorded per-key** — `which()` and `meta()` will tell you
the truth, and no report ever contains a key value. Force a floor with
`HIVV_SECRET_STORE=file`; require a keyring with `HIVV_SECRET_STORE=keyring`
(refuses to start claiming keyring when no CLI exists).

**Backup.** Two things must survive a machine loss:

| What | Where | How to back up |
|---|---|---|
| Admin bearer token | `/etc/hivv/hivv.env` | your existing secret manager — it is one line |
| Identity/keystore file | `$HIVV_DATA_DIR/secrets.json` (or `api/.keys/`) | copy **offline**; it is `0600`, treat it like a private key |
| Keyring-held keys | OS keyring | keyrings are **not** in file backups — export them first, or set `HIVV_SECRET_STORE=file` on a box you intend to image |

Backups are **sensitive material**: encrypt them, and never commit them —
the scanner will (correctly) block a pushed copy.

**Recovery — three paths, in order of preference:**

1. **Rotation (routine).** The current bound key signs a statement naming
   its successor. Freshness is *fatal*: a rotation statement older than the
   window is refused, so a captured rotation can never roll a node back to
   an old key. No legacy proof needed.
2. **Lost key, credentials intact (rebind).** Present the node secret **and**
   `hw_id` — the same legacy credentials authorisation already trusts — and
   the node binds a fresh keypair. This is the normal "reinstalled the box"
   path.
3. **Key compromised (revoke first).** `revokeByOperator` / self-revocation
   publishes the revocation before any rebind, so a stolen key is dead even
   if the attacker is faster than you. Revocation is key-level: it does not
   delete the node, only the trust in that key.

If **all three** are impossible (key lost *and* credentials lost *and* the
hub unreachable), there is no backdoor — by design. Re-enrol the node as new;
its old identity stays revoked.

### 6. Authentication

Bearer token on private data routes. The exemption is **classified, not
prefix-based**: liveness and posture doors answer without a token
(`/api/health`, `/api/privacy/status`, `/api/privacy/egress`,
`/api/company/manifest` — configuration, never data), while **data-plane
doors under the same prefixes demand the bearer** — notably
`/api/privacy/audit`, which logs attempted destinations and is behavioural
data. The installer and `hivv company` probe only the posture doors, so
verification works pre-token. The installer does **not** mint a token — it is
set when the administrator first authenticates.

### 7. Verification

`hivv company verify-privacy` probes the **running** gateway — it never trusts
the config file. Lines are marked **VERIFIED** (probed) or **CONFIGURED**
(written), and the outbound probe to `api.openai.com` must actually fail.

## OS-level egress (recommended, not automated)

> **Full recipes — systemd · nftables · pf · Windows · DNS (A0.12) — live in
> [`PRIVACY.md` §7](PRIVACY.md).
> `hivv company verify-privacy` probes them and reports
> `Layer 2 (OS egress profile): ACTIVE · NOT APPLIED · UNKNOWN` —
> advisory, never part of the verdict.**

```ini
# systemd unit
[Service]
IPAddressDeny=any
IPAddressAllow=localhost
IPAddressAllow=10.0.0.0/8
IPAddressAllow=172.16.0.0/12
IPAddressAllow=192.168.0.0/16
IPAddressAllow=100.64.0.0/10
```

Verify it, don't assume it:

```bash
curl -sS --max-time 4 https://api.openai.com/v1/models && echo LEAK || echo blocked
```

The installer performs exactly this probe and only prints
`External access: BLOCKED` when it fails.

## Encryption at rest (A2.8)

HIVV does **not** invent its own disk cryptography — the OS owns that, and
this is where you turn it on:

| Layer | What | How |
|---|---|---|
| **Key material** (HIVV's own) | API keys and secrets in `keys/*.json` and the database are encrypted with **AES-256-GCM**, unlocked by `HIVV_ENCRYPTION_KEY` (0600 in `/etc/hivv/hivv.env`) | automatic — nothing to do |
| **Linux — full disk** | LUKS/dm-crypt on the volume holding `/var/lib/hivv` | `cryptsetup luksFormat /dev/<vol>` at install; or an encrypted LVM logical volume |
| **Linux — single dir** | fscrypt or an encrypted loopback file mounted over `/var/lib/hivv` | when full-disk encryption isn't possible |
| **macOS** | FileVault (APFS encrypted) | System Settings → Privacy & Security → FileVault |
| **Windows** | BitLocker (or an encrypted VHD for the data dir) | `Manage-BitLocker -MountLetter C -EncryptionMethod XtsAes256 -Enable` |
| **Cloud VMs** | the provider's encrypted volume/snapshot (all major clouds encrypt at rest by default — verify the *account* setting, not the marketing page) | disk-encryption keys stay with the account |
| **Backups** | whatever holds `backups/*.tar.gz` must be encrypted the same way — a backup is the data too | same volume, or an encrypted remote target |

**Honest boundary:** encryption at rest protects a stolen disk or a
disks-returned-to-the-vendor scenario. It does not protect data from a
process that can read it while the machine is unlocked — that is what
egress control (above) and `keys/*.json` at 0600 are for. The
`HIVV_ENCRYPTION_KEY` value itself is a secret: losing it makes the
encrypted key material unrecoverable (store it with your other
secrets — it never leaves the box).

## Known limitations — stated honestly

1. **Application policy is not a sandbox.** A compromised dependency inside
   the process can attempt egress Layer 1 may not catch. Use Layer 2.
2. **The allowlist is administrator-controlled.** An allowlisted hostname is
   trusted by name. Review it like a firewall rule.
3. **A non-loopback bind needs TLS + authentication in front of it.** `--bind`
   widens the listener; it does not add transport security.
4. **`--no-db` does not persist a company's records.** Accounts, usage, audit
   history and node registrations need PostgreSQL.
5. **Transport encryption is not confidential compute.** A worker that must see
   plaintext to run inference **can read it**. For genuinely confidential
   processing you need a TEE — see `ARCHITECTURE.md` and the mesh plan.
6. **No third-party audit has been performed.** This documents a control, not
   a certification.

## Reporting

`hivv bug "what you saw"` · `hivv request "what you want"` ·
`hivv flag <target> "abuse"`. Replies come back through
`hivv feedback`.
