# HIVV Company Private — directory index

This directory is the **company (private) edition** of HIVV: a 100% local,
100% private instance owned and operated by one company. Company data never
leaves company-controlled infrastructure.

> **Agents:** read [`AGENTS.md`](AGENTS.md) first — it is the machine-actionable
> guide. For copy-paste steps as data, use [`quickstart.json`](quickstart.json).

## ⚠ The one thing to get right

Use **this** installer, not the public one:

```bash
# COMPANY (private — this directory)
curl -fsSL https://hivv.org/companies/install-hivv.sh | bash

# PUBLIC (joins the global hive, heartbeats to hivv.org) — NEVER for a company
# curl -sSL https://hivv.org/install-hivv.sh | bash
```

The public installer's node agent registers with hivv.org. A company instance
must never do that.

## Files

| File | What it is |
|---|---|
| `AGENTS.md` | Setup guide for AI agents — the one command, the env contract, verification |
| `quickstart.json` | The same steps as machine-readable data (A5.19) — agents shouldn't parse prose |
| `API.md` | The company edition's HTTP surface |
| `ARCHITECTURE.md` | How the private instance is put together |
| `PRIVACY.md` | The privacy contract, stated precisely |
| `manifest.json` | Machine manifest of this edition |
| `DEPLOYMENT.md` | Deployment matrix — what is tested on which platform (A6.6) |
| `backup-hivv.sh` | Automatic, configurable backups — files + database, retention, restore round-trip tested (A2.7) |
| `install-hivv.sh` | Linux/macOS installer (curl \| bash) |
| `install-hivv.ps1` | Windows installer (iwr \| iex) |
| `index.html` | Human-facing page |
| `checksums.txt` | SHA-256 of every file above — integrity check |

## Verify integrity

```bash
cd companies && sha256sum -c checksums.txt
```

## Verify a running instance

Do **not** trust the config file alone:

```bash
hivv company verify-privacy     # PASS/FAIL per control
curl -fsSL http://127.0.0.1:3011/api/privacy/status
```

## Requirements

- PostgreSQL (the company edition keeps its **own** database — `HIVV_DB_REQUIRED=1`)
- Node.js 18+
- Loopback bind by default (`127.0.0.1`); widening is explicit and warns about TLS + auth

Air-gapped? Point `HIVV_COMPANY_MIRROR` at an internal mirror, or hand the
installer a local tarball with `--bundle PATH`. See `AGENTS.md`.

## Related

- Discovery file for agents: `/.well-known/hivv-company.json`
- Public hive (the opposite goal): `https://hivv.org`
