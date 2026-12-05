# Deployment matrix — where this runs, and what is actually tested

> Every row states **what CI proves** separately from **what is documented**.
> A platform we have not run is marked as such rather than implied by the
> presence of a script — a matrix that lists six green ticks it never earned
> is worse than one that lists four honestly.

| Platform | Installer | Posture produced | Exercised in CI | Notes |
|---|---|---|---|---|
| **Ubuntu** 22.04 / 24.04 | `companies/install-hivv.sh` | company · strict | `installers.yml` `unix` job (ubuntu-latest) **and** `company-unix` | the reference platform |
| **Debian** 12 | `companies/install-hivv.sh` | company · strict | via the ubuntu job — same script, same apt paths | **no separate Debian runner**; the script is POSIX-sh and has no Ubuntu-specific call, but this is inference, not a run |
| **macOS** 13+ | `companies/install-hivv.sh` | company · strict | `installers.yml` `unix` job (macos-latest) **and** `company-unix` | `security` keychain path used when present; falls back to the file floor |
| **Windows** 10/11 · Server | `companies/install-hivv.ps1` | company · strict | `installers.yml` `windows` **and** `company-windows` | Scheduled Task at logon; `-DryRun` posture asserted |
| **Docker** | `Dockerfile` (repo root) | **baked into the image** | see below | publishes to `127.0.0.1` only; non-loopback needs a strong `HIVV_ADMIN_TOKEN` |
| **Air-gapped** | `install-hivv.sh --bundle <tar.gz>` | company · strict | `build-company-bundle.yml` + `tests/test_airgap_bundle.py` under `unshare -n` | vendored `node_modules`, `.sha256`, GitHub attestation — **zero network calls**, proven not asserted |

## What each installer sets (the posture, not a checklist)

Both installers write the same contract, and `GET /api/privacy/status`
reports it back — nothing is assumed:

```
HIVV_EDITION=company   HIVV_PRIVACY_MODE=strict   HIVV_PRIVATE=1
HIVV_MODE=local        HIVV_HIVE_JOIN=0           HIVV_CLOUD_MODE=disabled
HIVV_TELEMETRY=disabled  HIVV_EXTERNAL_TOOLS=disabled  HIVV_DB_REQUIRED=…
```

Verify any of it with one command: **`hivv company verify-privacy`** —
it probes the *running* gateway, never trusts the config file, and marks
each line **VERIFIED** (probed now) or **CONFIGURED** (written, not proven).

## Docker

```bash
docker build -t hivv-company .
docker run --rm -p 127.0.0.1:3011:3011 -v hivv-data:/data hivv-company
```

- The posture is **ENV in the image** — a container that starts is already
  strict; there is no checklist to remember.
- The publish is `127.0.0.1` on purpose. Reaching it from the LAN needs
  `-p 0.0.0.0:3011:3011` **and** a 32+ char `HIVV_ADMIN_TOKEN`; without the
  token the gateway **refuses to start** (`assertSafeStartup`) rather than
  starting open.
- The healthcheck probes `127.0.0.1` *inside* the container — a healthcheck
  that left the box would itself be egress.
- State lives in the `/data` volume (`HIVV_DATA_DIR=/data`), so an upgrade
  is a new image over the same volume.

## Air-gapped

1. On a connected machine: trigger `build-company-bundle.yml` →
   `hivv-company-<tag>.tar.gz` + `.sha256` (+ attestation).
2. Carry both files across.
3. On the box: `bash install-hivv.sh --bundle hivv-company-<tag>.tar.gz`

The installer skips `npm` when it sees the vendored marker, so the install
makes **zero** network calls — proven by `tests/test_airgap_bundle.py`
running under `unshare -n` (no network namespace), not by inspection.

## Honest limits

1. **Debian has no dedicated runner** — covered by the ubuntu job's
   evidence, which is inference from a shared script, not a Debian run.
2. **The Docker image's CI job is not wired yet** — it is built and tested
   locally; adding a `docker build` step to Actions is the follow-up.
3. **Docker Desktop on macOS/Windows is untested here** — the image is
   Linux; the desktop apps run it in a Linux VM, but that path is not in CI.
4. **`hivv company verify-privacy` reports Layer 2 (OS egress) as an
   advisory**, never as part of the verdict — see PRIVACY.md §9.5.
