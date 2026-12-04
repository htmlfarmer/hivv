# Installing HIVV Company Private

**Full guide for agents:** [`AGENTS.md`](AGENTS.md) · **privacy:** [`PRIVACY.md`](PRIVACY.md)

## The one command

```bash
curl -fsSL https://hivv.org/companies/install-hivv.sh | bash
```

Windows:

```powershell
iwr -useb https://hivv.org/companies/install-hivv.ps1 | iex
```

> ⚠ **Not** `https://hivv.org/install-hivv.sh` — that installs the node agent
> which **joins the global hive**. Wrong tool for a company.

## Flags

| Flag | Effect |
|---|---|
| `--yes` / `-y` | non-interactive (CI) |
| `--port N` | gateway port (default `3011`) |
| `--data-dir PATH` | company data (default `/var/lib/hivv`) |
| `--prefix PATH` | app dir (default `/opt/hivv`) |
| `--bind HOST` | listen address — **default `127.0.0.1`** |
| `--company NAME` | recorded in the local manifest |
| `--private-mesh --peers LIST` | multi-node; see below |
| `--bundle PATH` | install from a local tarball (**air-gapped**) |
| `--no-db` | skip PostgreSQL — **not recommended**: a company edition without a database cannot persist accounts, usage, audit history or node registrations |
| `--no-service` | don't install the systemd unit |
| `--dry-run` | print every action, **change nothing** |
| `--uninstall` | remove app + service (keeps data) |

`--private-mesh` without `--peers` is **refused up front** — an empty mesh
would look connected while reaching nobody.

## What it creates

```text
/opt/hivv/app/            application
/etc/hivv/hivv.env        the privacy contract      (0600, this user only)
/var/lib/hivv/            company data              (0700)
    keys/ logs/ backups/ memory/ uploads/ postgres/ redis/
/etc/systemd/system/hivv-company.service
```

Idempotent: re-running never drops a database and never rotates existing
secrets.

## What it writes to `hivv.env`

```ini
HIVV_EDITION=company
HIVV_PRIVACY_MODE=strict
HIVV_MODE=local
HIVV_DB_REQUIRED=1
HIVV_BIND_HOST=127.0.0.1
HIVV_CLOUD_MODE=disabled
HIVV_TELEMETRY=disabled
HIVV_EXTERNAL_TOOLS=disabled
HIVV_SESSION_SECRET=<generated>
HIVV_ENCRYPTION_KEY=<generated>
HIVV_CONTROL_TOKEN=<generated>
```

`HIVV_HIVE_JOIN` is **deliberately absent, not `0`**: under `strict`, setting
it to `1` makes the gateway **refuse to start**. Absent = off.

## Verify

```bash
hivv company verify-privacy
curl -s localhost:3011/api/privacy/status | python3 -m json.tool
```

The summary card marks each line **VERIFIED** (probed just now) or
**CONFIGURED** (written to disk, not yet proven). `External access: BLOCKED`
only appears after a probe that actually failed to leave the box.

Checks include: loopback bind (and *not* `0.0.0.0`) · cloud/hub/telemetry
destinations blocked · local model destination allowed · `0700` data dir ·
`0600` config · no `HIVV_HIVE_JOIN=1` · no cloud key in the key store ·
an **outbound connection to api.openai.com actually fails**.

## Private mesh (2+ machines)

```bash
bash install-hivv.sh --private-mesh --peers 'node2.corp.local,10.0.0.5'
```

Rules, all enforced at startup: an empty allowlist is **rejected** · a mesh
**never** joins the public hive · routes reach loopback + company space + the
allowlist **only** · peers authenticate mutually.

## Air-gapped

No published tarball yet — build one on a connected machine:

```bash
tar -czf hivv-company.tar.gz --exclude=.git --exclude=node_modules -C /path/to/hivv .
# copy across, then
bash install-hivv.sh --bundle hivv-company.tar.gz
```

Or point at an internal mirror: `HIVV_COMPANY_MIRROR=https://artifacts.internal.example`.
Never requires GitHub.

## Troubleshooting

| Symptom | Cause / fix |
|---|---|
| Refuses to start: *Unsafe privacy configuration* | A contradiction (e.g. `HIVV_HIVE_JOIN=1` under strict). Remove the offending line — do not weaken strict. |
| `LOCAL_ONLY_VIOLATION` (503) | No local model answered. Start one (`hivv llm serve`). **The system is working** — it refused rather than leaked. |
| *cannot create … Permission denied* | It names both ways out: `sudo`, or `--data-dir` under `$HOME`. |
| *could not auto-install Node/PostgreSQL* | Prints the exact command for your OS. Never dead-ends. |
| Check what may leave | `curl -s localhost:3011/api/privacy/egress` |
