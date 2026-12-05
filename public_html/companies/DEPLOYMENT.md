# Deployment matrix — what is tested where (A6.6)

Honest table: **Tested** means a CI job or a test in this repo proves it on
every push. **Manual** means the recipe exists and has been exercised by
hand, but no automated gate runs it. Nothing here is claimed as tested
unless a gate backs it.

| Platform | Status | Evidence | Notes |
|---|---|---|---|
| **Ubuntu** (runner + deb-based) | ✅ **Tested** | `installers.yml` (`install-hivv.sh` leg) · `local-install.yml` clone-and-run · unit jobs: `company-privacy` battery · `private_install` harness (spawns a real company gateway) · `test_airgap_bundle.py` (`unshare -n`) | The reference platform — every law is proven here |
| **macOS** | ✅ Installer tested | `installers.yml` (`install-hivv.sh` leg, every push) · `local-install.yml` clone-and-run | Full unit leg has known reds (keychain-access tests, `test_install_handoff` wrapper) — tracked, not blocking; pf recipe in `docs/PRIVATE-FIREWALL.md` is manual |
| **Windows** | ✅ Installer tested | `installers.yml` (`install-hivv.ps1` leg) · `local-install.yml` clone-and-run | Firewall recipe (PRIVATE-FIREWALL.md) is manual; PowerShell setup path is gated by `setup-local.ps1 -Check` |
| **Debian** | ⚠ Derived — same path as Ubuntu | (apt + systemd, identical installer flow) | Not a separate leg; report an issue if it diverges |
| **Docker** | 📖 Manual | Recipe: `docs/PRIVATE-FIREWALL.md` (`internal: true` network = no route out by construction) | No CI job builds the image yet — contribution welcome (A7.x) |
| **Air-gapped** | ✅ **Tested** | `tests/test_airgap_bundle.py` — installs the published bundle under `unshare -rn` (loopback only): gateway boots, privacy verification passes, OUTBOUND provably fails | Bundle: `hivv-company-<tag>.tar.gz` on the releases page (sha256 + signed attestation) |

## The related gates

- **`hivv company verify-privacy`** — probes the *running* instance (posture,
  doors, files, OUTBOUND) and reports the OS backstop line if applied.
- **`scripts/no-egress-check.sh`** — kernel-level proof the gateway runs with
  no network (T3).
- **`docs/PRIVATE-FIREWALL.md`** — the OS layer itself (nftables · systemd ·
  pf · Windows · Docker) — manual by nature, verified by probing.

## Adding a platform

A new row needs, in the same PR: the installer leg in `installers.yml` (or
an explicit "why not"), and this table updated. A row without evidence must
say **Manual** — the table's whole value is that it cannot over-claim.
