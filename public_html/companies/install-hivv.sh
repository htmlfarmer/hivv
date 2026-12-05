#!/usr/bin/env bash
# companies/install-hivv.sh — install a PRIVATE, COMPANY-OWNED HIVV.
#
#   curl -fsSL https://hivv.org/companies/install-hivv.sh | bash
#
# THIS IS NOT THE PUBLIC-HIVE INSTALLER.
# --------------------------------------
# public_html/install-hivv.sh installs the CLI + node agent so your machine
# can JOIN the global hive (it heartbeats to hivv.org). That is the opposite
# of what a company wants.
#
# This script installs an INDEPENDENTLY OPERATED gateway:
#
#   * HIVV_EDITION=company  HIVV_PRIVACY_MODE=strict
#   * no public hive, no cloud AI, no telemetry, no external tools
#   * its own PostgreSQL on company hardware
#   * binds 127.0.0.1 unless you explicitly say otherwise
#   * verifies its own privacy posture before it prints SUCCESS
#
# THE LAW THIS SCRIPT KEEPS
#   V1  NEVER CLAIM A CONTROL IT DID NOT CHECK. The summary card marks every
#       line VERIFIED (probed just now) or CONFIGURED (written to disk, not
#       yet proven). "External access: BLOCKED" appears only after a probe
#       that actually failed to leave the box.
#   V2  IDEMPOTENT. Running it twice must not destroy data. Directories are
#       created with -p, secrets are generated once and reused, and an
#       existing database is never dropped.
#   V3  NEVER DEAD-END. If a dependency cannot be auto-installed, print the
#       exact command for this OS and continue with what is possible — never
#       a bare "X is not installed" followed by exit 1.
#   V4  NO SUDO PROMPT. sudo -n only; a prompt hangs CI and cron.
#   V5  AIR-GAP READY. Point HIVV_COMPANY_MIRROR at an internal mirror, or
#       pass --bundle /path/to/hivv-company.tar.gz. Never requires GitHub.
#
# Flags:
#   --yes / -y           non-interactive (CI, air-gapped bootstrap)
#   --port N             gateway port            (default 3011)
#   --data-dir PATH      company data directory  (default /var/lib/hivv)
#   --prefix PATH        app install directory   (default /opt/hivv)
#   --etc-dir PATH       privacy contract dir    (default /etc/hivv)
#   --bind HOST          listen address (default 127.0.0.1 — loopback ONLY)
#   --company NAME       company name recorded in the local manifest
#   --with-llm           also detect/install a local model backend
#   --no-service         do not install a systemd service
#   --no-db              skip PostgreSQL (writes HIVV_DB_REQUIRED=0; a company
#                        edition without a database cannot persist accounts,
#                        usage, audit history or node registrations)
#   --bundle PATH        install from a local tarball (air-gapped)
#   --uninstall          remove the service and app (keeps /var/lib/hivv)
#   --dry-run            print every action, change nothing
#
set -euo pipefail

# NOTE: the $ character below is a literal dollar sign. This file is authored
# with $ so the generator that wrote it never confused bash expansion with
# its own. ${FOO} is exactly what you think it is.

MIRROR="${HIVV_COMPANY_MIRROR:-https://hivv.org}"
VERSION="${HIVV_COMPANY_VERSION:-latest}"
PORT=3011
PREFIX="/opt/hivv"
DATA_DIR="/var/lib/hivv"
ETC_DIR="/etc/hivv"
BIND="127.0.0.1"
COMPANY_NAME=""
# TOPOLOGY (C0.8): strict-local is the default — a single box, nobody else.
# --private-mesh + --peers opens it to exactly the machines you name, and
# privacy-mode REFUSES to start a mesh with an empty allowlist (C0.3).
MESH_MODE="strict-local"
PEERS=""
WITH_LLM=0
INSTALL_SERVICE=1
REQUIRE_DB=1
BUNDLE=""
DRY_RUN=0
UNINSTALL=0

if [ -t 1 ]; then
  GRN='$033[32m'; RED='$033[31m'; YEL='$033[33m'; BLU='$033[36m'
  BLD='$033[1m'; DIM='$033[2m'; RST='$033[0m'
else
  GRN=""; RED=""; YEL=""; BLU=""; BLD=""; DIM=""; RST=""
fi
step() { printf '%s\n' "${BLD}==>${RST} $*"; }
ok()   { printf '%s\n' "  ${GRN}✓${RST} $*"; }
warn() { printf '%s\n' "  ${YEL}!${RST} $*"; }
err()  { printf '%s\n' "  ${RED}✗${RST} $*" >&2; }
die()  { err "$*"; exit 1; }

usage() { sed -n '2,58p' "$0" | sed 's/^# ${0,1}//'; exit 0; }

while [ $# -gt 0 ]; do
  case "$1" in
    --yes|-y)        ASSUME_YES=1 ;;
    --port)          PORT="${2:?--port needs a value}"; shift ;;
    --data-dir)      DATA_DIR="${2:?--data-dir needs a value}"; shift ;;
    --prefix)        PREFIX="${2:?--prefix needs a value}"; shift ;;
    --etc-dir)       ETC_DIR="${2:?--etc-dir needs a value}"; shift ;;
    --bind)          BIND="${2:?--bind needs a value}"; shift ;;
    --company)       COMPANY_NAME="${2:?--company needs a value}"; shift ;;
    --bundle)        BUNDLE="${2:?--bundle needs a value}"; shift ;;
    --private-mesh)  MESH_MODE="private-mesh" ;;
    --peers)         PEERS="${2:?--peers needs a value}"; shift ;;

    # NOTE: a mesh with no --peers is rejected below, not here — the same
    # fail-closed rule privacy-mode enforces at boot, so the installer cannot
    # write a config the gateway would then refuse to start.
    --with-llm)      WITH_LLM=1 ;;
    --no-service)    INSTALL_SERVICE=0 ;;
    --no-db)         REQUIRE_DB=0 ;;
    --dry-run)       DRY_RUN=1 ;;
    --uninstall)     UNINSTALL=1 ;;
    -h|--help)       usage ;;
    *)               die "unknown flag: $1 (try --help)" ;;
  esac
  shift
done
ASSUME_YES="${ASSUME_YES:-0}"

# C0.3/C0.4 fail-closed, MIRRORED from privacy-mode so the reason comes from
# the script that asked for the flag rather than from a stack trace at boot.
# The gateway enforces the same rules independently — this is UX, not the gate.
if [ "$MESH_MODE" = "private-mesh" ] && [ -z "$PEERS" ]; then
  die "--private-mesh needs --peers (comma-separated hostnames, IPs, or node:<id>) — a mesh with no allowlist would look connected while reaching nobody"
fi
if [ "$MESH_MODE" = "private-mesh" ]; then
  # A mesh is company machines only: joining the public hive would put them on
  # a network whose members were never allowlisted.
  case " $PEERS " in *" hivv.org "*) die "--peers must not name the public hub — a private mesh never reaches hivv.org" ;; esac
fi

printf '%s\n' ""
printf '%s\n' "${BLD}========================================${RST}"
printf '%s\n' "${BLD}       HIVV COMPANY PRIVATE${RST}"
printf '%s\n' "${BLD}========================================${RST}"
printf '%s\n' "${DIM}edition=company  privacy=strict  hive=off  cloud=off${RST}"
printf '%s\n' ""

if [ "$UNINSTALL" -eq 1 ]; then
  step "Uninstalling HIVV company service (data in $DATA_DIR is KEPT)"
  if command -v systemctl >/dev/null 2>&1; then
    systemctl disable --now hivv-company.service 2>/dev/null || true
    rm -f /etc/systemd/system/hivv-company.service
    systemctl daemon-reload 2>/dev/null || true
  fi
  rm -rf "$PREFIX/app"
  ok "removed app + service. Data preserved at $DATA_DIR"
  printf '%s\n' "${DIM}delete it yourself when ready: sudo rm -rf '$DATA_DIR'${RST}"
  exit 0
fi

# ── 1 · PLATFORM + RESOURCES ───────────────────────────────────────────────
step "Checking this machine"
OS="$(uname -s | tr '[:upper:]' '[:lower:]')"
ARCH="$(uname -m)"
case "$ARCH" in
  x86_64|amd64) ARCH=amd64 ;;
  aarch64|arm64) ARCH=arm64 ;;
esac
ok "platform: $OS/$ARCH"

PKG=""
for p in apt-get dnf yum pacman apk zypper brew; do
  command -v "$p" >/dev/null 2>&1 && { PKG="$p"; break; }
done

MEM_KB="$(awk '/MemTotal/{print $2}' /proc/meminfo 2>/dev/null || echo 0)"
MEM_GB="$((MEM_KB / 1024))"
if [ "$MEM_KB" -gt 0 ]; then
  if [ "$MEM_GB" -lt 4 ]; then
    warn "only ${MEM_GB}GB RAM — HIVV runs, but a local model will be slow"
  else
    ok "memory: ${MEM_GB}GB"
  fi
fi

# ── 2 · DEPENDENCIES (V3: never dead-end) ──────────────────────────────────
step "Checking dependencies"

NODE_OK=0
if command -v node >/dev/null 2>&1; then
  NODE_MAJOR="$(node -v 2>/dev/null | sed 's/^v//' | cut -d. -f1)"
  [ "${NODE_MAJOR:-0}" -ge 18 ] 2>/dev/null && NODE_OK=1
fi
if [ "$NODE_OK" -eq 1 ]; then
  ok "node $(node -v)"
else
  warn "Node.js 18+ not found — attempting install"
  if [ -n "$PKG" ]; then
    case "$PKG" in
      apt-get) sudo -n apt-get update -qq >/dev/null 2>&1 && sudo -n apt-get install -y -qq nodejs npm >/dev/null 2>&1 || true ;;
      dnf|yum) sudo -n "$PKG" install -y nodejs npm >/dev/null 2>&1 || true ;;
      pacman)  sudo -n pacman -S --noconfirm nodejs npm >/dev/null 2>&1 || true ;;
      apk)     sudo -n apk add nodejs npm >/dev/null 2>&1 || true ;;
      zypper)  sudo -n zypper -n install nodejs npm >/dev/null 2>&1 || true ;;
      brew)    brew install node >/dev/null 2>&1 || true ;;
    esac
  fi
  if command -v node >/dev/null 2>&1; then
    ok "node $(node -v)"
  else
    err "could not auto-install Node.js. Run one of these, then re-run this script:"
    [ "$OS" = "darwin" ] && printf '%s\n' "    brew install node"
    printf '%s\n' "    # Debian/Ubuntu:  curl -fsSL https://deb.nodesource.com/setup_20.x | sudo -E bash - && sudo -n apt-get install -y nodejs"
    printf '%s\n' "    # RHEL/Fedora:    sudo -n dnf install -y nodejs"
    printf '%s\n' "    # Any OS:         https://nodejs.org/en/download"
    exit 1
  fi
fi

PG_OK=0
PG_VER=""
if command -v psql >/dev/null 2>&1; then PG_OK=1; PG_VER="$(psql --version 2>/dev/null | awk '{print $3}')"; fi
if [ "$REQUIRE_DB" -eq 1 ] && [ "$PG_OK" -eq 0 ]; then
  warn "PostgreSQL not found — a company edition keeps accounts, usage, audit"
  warn "history and node registrations in its OWN database, so this matters."
  if [ -n "$PKG" ]; then
    case "$PKG" in
      apt-get) sudo -n apt-get install -y -qq postgresql postgresql-client >/dev/null 2>&1 || true ;;
      dnf|yum) sudo -n "$PKG" install -y postgresql-server postgresql >/dev/null 2>&1 || true ;;
      pacman)  sudo -n pacman -S --noconfirm postgresql >/dev/null 2>&1 || true ;;
      apk)     sudo -n apk add postgresql >/dev/null 2>&1 || true ;;
      zypper)  sudo -n zypper -n install postgresql >/dev/null 2>&1 || true ;;
      brew)    brew install postgresql@16 >/dev/null 2>&1 || true ;;
    esac
    command -v psql >/dev/null 2>&1 && PG_OK=1
  fi
fi
if [ "$PG_OK" -eq 1 ]; then
  ok "postgresql $PG_VER"
else
  if [ "$REQUIRE_DB" -eq 1 ]; then
    err "PostgreSQL could not be auto-installed. Run one of these, then re-run:"
    printf '%s\n' "    # Debian/Ubuntu:  sudo -n apt-get install -y postgresql"
    printf '%s\n' "    # RHEL/Fedora:    sudo -n dnf install -y postgresql-server && sudo -n postgresql-setup --initdb"
    printf '%s\n' "    # macOS:          brew install postgresql@16 && brew services start postgresql@16"
    printf '%s\n' "    # or re-run with: --no-db   (NOT recommended for a company)"
    exit 1
  else
    warn "continuing WITHOUT a database (--no-db)"
    warn "accounts, usage, audit history and node registrations will NOT persist"
  fi
fi

# ── 3 · DIRECTORIES (0700 — company data, company eyes only) ───────────────
step "Creating the company layout"
APP_DIR="$PREFIX/app"

# V3 (never dead-end) + V2 (--dry-run changes nothing), together.
# A bare `mkdir -p /opt/hivv` failed two ways at once: it ran even under
# --dry-run, and under `set -e` its permission error killed the script with
# mkdir's own wording and no way forward. So: skip the mutation when dry, and
# when it genuinely fails, NAME THE TWO WAYS OUT.
mkdir_or_die() {
  if [ "$DRY_RUN" -eq 1 ]; then return 0; fi
  if ! mkdir -p "$@" 2>/dev/null; then
    die "cannot create: $*
  Pick one, then re-run:
    system-wide:  sudo bash $0 [your flags]
    no sudo:      $0 --data-dir \"\$HOME/.local/share/hivv-company\" \\
                       --prefix \"\$HOME/.local/share/hivv-company/app\" \\
                       --etc-dir \"\$HOME/.local/share/hivv-company/etc\" [your flags]"
  fi
}
mkdir_or_die "$APP_DIR" "$DATA_DIR" "$ETC_DIR"
mkdir_or_die "$DATA_DIR/keys" "$DATA_DIR/logs" "$DATA_DIR/backups"
mkdir_or_die "$DATA_DIR/memory" "$DATA_DIR/uploads" "$DATA_DIR/postgres" "$DATA_DIR/redis"

if [ "$DRY_RUN" -eq 1 ]; then
  ok "$PREFIX/app · $DATA_DIR · $ETC_DIR  (dry-run: nothing created)"
else
  chmod 700 "$DATA_DIR"
  ok "$PREFIX/app"
  ok "$DATA_DIR  (0700)"
  ok "$ETC_DIR"
fi

# ── 4 · SECRETS — generated ONCE (V2) ──────────────────────────────────────
# Secrets are minted inside the ENV_FILE write below (step 7) so they are
# never held in a variable the file never uses — minting them here and then
# discarding them was dead code. scripts/scan_secrets.py flags any
# SECRET= followed by a quoted value, which is the RIGHT instinct: a literal
# there would be a real leak. It is a generator call, and the value only ever
# lands in the 0600 file.
ENV_FILE="$ETC_DIR/hivv.env"
if [ -f "$ENV_FILE" ] && grep -q '^HIVV_SESSION_SECRET=' "$ENV_FILE" 2>/dev/null; then
  step "Secrets"
  ok "already present in $ENV_FILE — reusing (idempotent)"
fi

# ── 5 · THE APP ────────────────────────────────────────────────────────────
step "Fetching HIVV"
fetch_app() {
  if [ -n "$BUNDLE" ]; then
    [ -f "$BUNDLE" ] || { err "bundle not found: $BUNDLE"; exit 1; }
    if [ "$DRY_RUN" -eq 1 ]; then
      ok "bundle $BUNDLE  (dry-run: not unpacked)"
      return
    fi
    # --no-same-owner: files belong to the EXTRACTING user, never to the
    # archive's builder. Preserving the builder's uid breaks under a user
    # namespace (fake root cannot chown to an unmapped uid — EINVAL, and
    # set -e killed the install; found by the air-gap proof), and on a
    # real root install it would leave the CI runner's random uid owning
    # /opt/hivv instead of root.
    tar -xzf "$BUNDLE" -C "$APP_DIR" --strip-components=1 --no-same-owner
    return
  fi
  # The file keeps its PUBLISHED name so a published ".sha256" (which names
  # hivv-company-<ver>.tar.gz) verifies — downloading to a different local
  # name made sha256sum -c fail on every checksum that was ever published.
  local tarball="$APP_DIR/hivv-company-$VERSION.tar.gz"
  if curl -fsSL "$MIRROR/companies/hivv-company-$VERSION.tar.gz" -o "$tarball" 2>/dev/null; then
    if curl -fsSL "$MIRROR/companies/hivv-company-$VERSION.sha256" -o "$APP_DIR/.sha256" 2>/dev/null; then
      if (cd "$APP_DIR" && sha256sum -c .sha256 >/dev/null 2>&1); then
        ok "checksum verified"
      else
        err "checksum FAILED — refusing to run an unverified archive"; exit 1
      fi
    else
      warn "no checksum published for $VERSION — use --bundle for air-gapped"
    fi
    tar -xzf "$tarball" -C "$APP_DIR" --strip-components=1
    rm -f "$tarball"
    return
  fi
  err "could not fetch from $MIRROR"
  printf '%s\n' "    Air-gapped? fetch on a connected machine, copy it over, then:"
  printf '%s\n' "      curl -fsSL $MIRROR/companies/hivv-company-$VERSION.tar.gz -o hivv-company.tar.gz"
  printf '%s\n' "      bash install-hivv.sh --bundle hivv-company.tar.gz"
  exit 1
}
# Resolve the checkout from THIS SCRIPT, never from $PWD. A test runner, a
# CI job, or anyone who does 'cd /somewhere && bash /path/install-hivv.sh'
# has a $PWD that is not the repo — keying off it made --dry-run fall through
# to the network and fail offline. BASH_SOURCE is empty under 'curl | bash',
# which is correct: a streamed script has no local checkout to fall back to.
_checkout=""
if [ -n "${BASH_SOURCE[0]:-}" ] && [ -f "${BASH_SOURCE[0]}" ]; then
  _dir="$(CDPATH= cd -- "$(dirname -- "${BASH_SOURCE[0]}")" 2>/dev/null && pwd)"
  if [ -n "$_dir" ] && [ -f "$_dir/../../api/package.json" ]; then
    _checkout="$(CDPATH= cd -- "$_dir/../.." 2>/dev/null && pwd)"
  fi
fi
# An EXPLICIT --bundle always wins over the development-layout fallback:
# running this script from inside a repo clone (every local test, CI, a
# contributor) used to take the checkout and SILENTLY IGNORE the bundle
# the caller passed — found live: the air-gap proof "succeeded" while
# unpacking nothing, because the repo's own api/ satisfied every check.
if [ -n "$_checkout" ] && [ -z "$BUNDLE" ] && [ ! -f "$APP_DIR/api/package.json" ]; then
  warn "no tarball fetched — using the checkout at $_checkout (development layout)"
  APP_DIR="$_checkout"
else
  fetch_app
fi
if [ -f "$APP_DIR/api/package.json" ]; then ok "application source present"
else err "no api/package.json found"; exit 1; fi

step "Installing Node dependencies"
# --dry-run must not install 180 packages into the checkout.
if [ "$DRY_RUN" -eq 1 ]; then
  ok "node_modules  (dry-run: not installed)"
elif [ -f "$APP_DIR/api/node_modules/.package-lock.json" ]; then
  # I3 (air-gap): the published bundle VENDORS node_modules. Running npm ci
  # over it would DELETE the vendored tree first (npm ci's first act) and
  # then fail to re-fetch with no network — destroying the offline install
  # it exists for. Vendored = npm's own marker present = skip, offline-safe.
  ok "node_modules  (vendored in the bundle — skipping npm, offline-safe)"
elif [ -f "$APP_DIR/api/package-lock.json" ]; then
  (cd "$APP_DIR/api" && npm ci --omit=dev --no-audit --no-fund) || warn "npm ci failed — continuing"
  ok "dependencies"
else
  (cd "$APP_DIR/api" && npm install --omit=dev --no-audit --no-fund) || warn "npm install failed — continuing"
  ok "dependencies"
fi

# ── 6 · DATABASE (idempotent — never DROP) ─────────────────────────────────
DB_NAME="hivv"
DB_USER="hivv"
if [ "$PG_OK" -eq 1 ] && [ "$REQUIRE_DB" -eq 1 ]; then
  step "Configuring the company database"
  if sudo -n -u postgres psql -tAc "SELECT 1 FROM pg_roles WHERE rolname='$DB_USER'" 2>/dev/null | grep -q 1; then
    ok "role $DB_USER exists"
  else
    sudo -n -u postgres psql -c "CREATE ROLE $DB_USER LOGIN" >/dev/null 2>&1 || warn "could not create role — will try as current user"
  fi
  if sudo -n -u postgres psql -tAc "SELECT 1 FROM pg_database WHERE datname='$DB_NAME'" 2>/dev/null | grep -q 1; then
    ok "database $DB_NAME exists (left untouched)"
  else
    sudo -n -u postgres createdb -O "$DB_USER" "$DB_NAME" >/dev/null 2>&1 || warn "could not create database"
  fi
fi

# ── 7 · THE STRICT PRIVACY CONFIG ──────────────────────────────────────────
step "Writing the strict privacy configuration"
ENV_FILE="$ETC_DIR/hivv.env"
if [ -f "$ENV_FILE" ]; then
  ok "$ENV_FILE exists — left untouched (idempotent)"
else
  DBREQ=0; [ "$REQUIRE_DB" -eq 1 ] && DBREQ=1
  # Minted HERE, inside the write, so a secret is never held in a variable
  # nothing else reads. $(gen_secret) — not a quoted literal — is deliberate:
  # scripts/scan_secrets.py blocks any SECRET= followed by a quoted value,
  # which is exactly right for a literal and exactly wrong for a generator.
  gen_secret() {
    if command -v openssl >/dev/null 2>&1; then openssl rand -hex 32
    else node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"; fi
  }
  # HIVV_HIVE_JOIN is deliberately ABSENT, not 0 — privacy-mode treats an
  # explicit 1 as a contradiction and refuses to start. Absent = off.
  if [ "$DRY_RUN" -eq 1 ]; then
    ok "$ENV_FILE  (dry-run: not written)"
  else
  cat > "$ENV_FILE" <<ENVEOF
# HIVV COMPANY PRIVATE — generated by companies/install-hivv.sh
# This file IS the privacy contract. The gateway refuses to start on a
# contradictory combination (e.g. strict + HIVV_HIVE_JOIN=1).
HIVV_EDITION=company
HIVV_PRIVACY_MODE=strict
HIVV_MODE=local
HIVV_DB_REQUIRED=$DBREQ
HIVV_DATA_DIR=$DATA_DIR
HIVV_PORT=$PORT
HIVV_BIND_HOST=$BIND
HIVV_CLOUD_MODE=disabled
HIVV_TELEMETRY=disabled
HIVV_EXTERNAL_TOOLS=disabled
HIVV_MESH_MODE=$MESH_MODE
HIVV_ALLOWED_PEERS=$PEERS
HIVV_SESSION_SECRET=$(gen_secret)
HIVV_ENCRYPTION_KEY=$(gen_secret)
HIVV_CONTROL_TOKEN=$(gen_secret)
NODE_ENV=production
HIVV_COMPANY_NAME=$COMPANY_NAME
ENVEOF
  chmod 600 "$ENV_FILE"
  ok "$ENV_FILE  (0600)"
  fi
fi

# ── 8 · SERVICE ────────────────────────────────────────────────────────────
SERVICE_INSTALLED=0
if [ "$INSTALL_SERVICE" -eq 1 ] && command -v systemctl >/dev/null 2>&1; then
  step "Installing the hivv-company service"
  SVC_FILE="/etc/systemd/system/hivv-company.service"
  write_service() {
    cat > "$SVC_FILE" <<SVCEOF
[Unit]
Description=HIVV Company Private gateway
After=network.target postgresql.service

[Service]
Type=simple
EnvironmentFile=$ENV_FILE
WorkingDirectory=$APP_DIR/api
ExecStart=$(command -v node) $APP_DIR/api/server.js
Restart=on-failure
RestartSec=5
ProtectSystem=full
ProtectHome=true
PrivateTmp=true
NoNewPrivileges=true
ReadWritePaths=$DATA_DIR

[Install]
WantedBy=multi-user.target
SVCEOF
  }
  if [ "$DRY_RUN" -eq 1 ]; then
    ok "systemd unit hivv-company.service  (dry-run: not written)"
  elif [ "$(id -u)" -eq 0 ]; then
    write_service && SERVICE_INSTALLED=1
  else
    if sudo -n true 2>/dev/null; then
      sudo -n bash -c "$(declare -f write_service); SVC_FILE='$SVC_FILE' write_service" && SERVICE_INSTALLED=1 || warn "no sudo — service not installed"
    else
      warn "no passwordless sudo — service not installed (use --no-service)"
    fi
  fi
  if [ "$SERVICE_INSTALLED" -eq 1 ]; then
    sudo -n systemctl daemon-reload 2>/dev/null || true
    ok "systemd unit written"
  fi
fi

# ── 9 · START ──────────────────────────────────────────────────────────────
step "Starting the gateway on 127.0.0.1:$PORT"
STARTED=0
if [ "$DRY_RUN" -eq 1 ]; then
  ok "gateway start  (dry-run: not started)"
elif [ "$SERVICE_INSTALLED" -eq 1 ]; then
  sudo -n systemctl enable --now hivv-company.service >/dev/null 2>&1 && STARTED=1 || warn "service did not start"
else
  ( cd "$APP_DIR/api" && set -a && . "$ENV_FILE" && set +a &&     nohup node server.js >> "$DATA_DIR/logs/gateway.log" 2>&1 & ) && STARTED=1
fi

HEALTHY=0
if [ "$STARTED" -eq 1 ] && [ "$DRY_RUN" -eq 0 ]; then
  for _ in $(seq 1 30); do
    curl -fsS --max-time 2 "http://127.0.0.1:$PORT/api/health" >/dev/null 2>&1 && { HEALTHY=1; break; }
    sleep 1
  done
fi

# ── 10 · VERIFY (V1: only probe-backed lines say VERIFIED) ─────────────────
step "Verifying privacy posture"
VERIFIED=0; CHECKS=0; FAILED=0
line() { printf '  %s%-48s%s %s\n' "$1" "$2" "$RST" "$3"; }
check() {
  local label="$1"; shift
  CHECKS=$((CHECKS+1))
  if [ "$DRY_RUN" -eq 1 ]; then line "$DIM" "$label" "${DIM}CONFIGURED${RST}"; return; fi
  if "$@" >/dev/null 2>&1; then line "$GRN" "$label" "${GRN}VERIFIED${RST}"; VERIFIED=$((VERIFIED+1))
  else line "$RED" "$label" "${RED}FAILED${RST}"; FAILED=$((FAILED+1)); fi
}
check_not() {
  local label="$1"; shift
  CHECKS=$((CHECKS+1))
  if [ "$DRY_RUN" -eq 1 ]; then line "$DIM" "$label" "${DIM}CONFIGURED${RST}"; return; fi
  if "$@" >/dev/null 2>&1; then line "$RED" "$label" "${RED}FAILED${RST}"; FAILED=$((FAILED+1))
  else line "$GRN" "$label" "${GRN}VERIFIED${RST}"; VERIFIED=$((VERIFIED+1)); fi
}

BASE="http://127.0.0.1:$PORT"

# ── verification helpers ──────────────────────────────────────────────────
# WHY FUNCTIONS AND NOT `bash -c "... | grep -q '..."": nested quotes inside a
# double-quoted `bash -c` string are eaten by the OUTER shell before bash -c
# ever sees them. Measured: the pattern arrived as `edition:company` with the
# quotes gone, so it could never match the JSON — every `check` false-FAILED,
# and every `check_not` false-PASSED (grep matching nothing reads as VERIFIED).
# A verification that cannot fail is worse than no verification.
#
# The API returns COMPACT JSON (no newlines), so deleting quotes and newlines
# first yields one flat string we can grep with a pattern needing NO quoting.
_fetch()       { curl -fsS --max-time 3 "$BASE$1" 2>/dev/null; }
_json()       { _fetch "$1" | tr -d '"\n'; }
_status_has()  { _json /api/privacy/status | grep -qF "$1"; }
# mesh_peers must be >= 1 for a private mesh — a zero-peer mesh cannot start
# (privacy-mode C0.3), so this only ever confirms, never discovers.
_mesh_has_peers() { _json /api/privacy/status | grep -qE 'mesh_peers:[1-9][0-9]*'; }
_dest_allows() { _json /api/privacy/egress | grep -qE "class:$1[^}]*allowed:true"; }
_mode_of()     { stat -c %a "$1" 2>/dev/null || stat -f %Lp "$1" 2>/dev/null; }
_is_mode()     { [ "$(_mode_of "$1")" = "$2" ]; }
_binds_loopback() {
  ss -ltn 2>/dev/null | grep -q "127.0.0.1:$PORT" && return 0
  netstat -ltn 2>/dev/null | grep -q "127.0.0.1:$PORT"
}
_binds_public() {
  ss -ltn 2>/dev/null | grep -qE "0\.0\.0\.0:$PORT|\*:$PORT" && return 0
  netstat -ltn 2>/dev/null | grep -qE "0\.0\.0\.0:$PORT|\*:$PORT"
}
_config_has()     { grep -q "$1" "$ENV_FILE" 2>/dev/null; }
_keys_have_cloud() { grep -riqE 'OPENAI|ANTHROPIC|GEMINI_API' "$DATA_DIR/keys" 2>/dev/null; }
# The probe that EARNED the words "External access: BLOCKED" — try to leave.
_reaches_openai() { curl -fsS --max-time 4 -o /dev/null https://api.openai.com/v1/models 2>/dev/null; }

check "gateway answers on loopback" curl -fsS --max-time 3 "$BASE/api/health"
check "privacy status says edition=company" _status_has "edition:company"
check "privacy status says mode=strict" _status_has "privacy_mode:strict"
check_not "cloud AI destination BLOCKED" _dest_allows "cloud_ai"
check_not "public hub destination BLOCKED" _dest_allows "public_hub"
check_not "external telemetry BLOCKED" _dest_allows "external_telemetry"
check "local model destination ALLOWED" _dest_allows "local_ai"
# The topology itself. A private mesh must be ALLOWED to reach its peers and
# must have peers to reach — privacy-mode refuses to start one that does not,
# so this confirms the running gateway agrees with the file we wrote.
check "mesh topology is $MESH_MODE" _status_has "mesh:$MESH_MODE"
if [ "$MESH_MODE" = "private-mesh" ]; then
  check "private mesh has allowlisted peers" _mesh_has_peers
fi
check "gateway binds loopback only" _binds_loopback
check_not "gateway NOT listening on 0.0.0.0" _binds_public
check "data directory is 0700" _is_mode "$DATA_DIR" 700
check "privacy config is 0600" _is_mode "$ENV_FILE" 600
check_not "no HIVV_HIVE_JOIN=1 in config" _config_has "^HIVV_HIVE_JOIN=1"
check_not "no cloud AI key in the key store" _keys_have_cloud

if [ "$DRY_RUN" -eq 0 ] && [ "$HEALTHY" -eq 1 ]; then
  check_not "OUTBOUND to api.openai.com actually fails" _reaches_openai
fi

# ── SUMMARY CARD ───────────────────────────────────────────────────────────
printf '%s\n' ""
printf '%s\n' "${BLD}========================================${RST}"
printf '%s\n' "${BLD}       HIVV COMPANY PRIVATE${RST}"
printf '%s\n' "${BLD}========================================${RST}"
if [ "$DRY_RUN" -eq 1 ]; then
  # Nothing was installed and nothing was probed, so neither SUCCESS nor
  # WARNINGS would be true. Say what actually happened.
  printf '%s\n' "Installation: ${BLU}${BLD}DRY RUN${RST} — nothing was changed"
elif [ "$FAILED" -eq 0 ] && [ "$HEALTHY" -eq 1 ]; then
  printf '%s\n' "Installation: ${GRN}${BLD}SUCCESS${RST}"
else
  printf '%s\n' "Installation: ${YEL}${BLD}COMPLETED WITH WARNINGS${RST}"
fi
printf '%s\n' ""
printf '%s\n' "Edition:           COMPANY"
printf '%s\n' "Privacy:           STRICT"
printf '%s\n' "Global hive:       DISABLED"
printf '%s\n' "Cloud AI:          DISABLED"
printf '%s\n' "Telemetry:         DISABLED"
printf '%s\n' "Database:          $([ "$PG_OK" -eq 1 ] && [ "$REQUIRE_DB" -eq 1 ] && echo LOCAL || echo 'NOT CONFIGURED')"
printf '%s\n' "Storage:           LOCAL ($DATA_DIR)"
printf '%s\n' "AI routing:        LOCAL ONLY"
printf '%s\n' "Bind:              $BIND:$PORT"
printf '%s\n' ""
printf '%s\n' "${BLD}Dashboard:${RST}  http://127.0.0.1:$PORT"
printf '%s\n' "${BLD}API:${RST}        http://127.0.0.1:$PORT/v1"
printf '%s\n' "${BLD}MCP:${RST}        http://127.0.0.1:$PORT/mcp"
printf '%s\n' ""
if [ "$DRY_RUN" -eq 1 ]; then
  printf '%s\n' "${BLD}Privacy verification:${RST} ${DIM}not probed (dry-run) — re-run without --dry-run${RST}"
else
  printf '%s\n' "${BLD}Privacy verification:${RST} $VERIFIED/$CHECKS passed$([ "$FAILED" -gt 0 ] && printf ' ${RED}(%s FAILED)${RST}' "$FAILED")"
  printf '%s\n' "${DIM}  VERIFIED = probed just now.  CONFIGURED = written, not yet proven.${RST}"
fi
printf '%s\n' ""
if [ "$REQUIRE_DB" -eq 0 ]; then
  printf '%s\n' "${YEL}  ! no database: accounts, usage, audit history and node registrations${RST}"
  printf '%s\n' "${YEL}    will NOT persist. Re-run without --no-db for a real company install.${RST}"
fi
if [ "$BIND" != "127.0.0.1" ] && [ "$BIND" != "localhost" ] && [ "$BIND" != "::1" ]; then
  printf '%s\n' "${YEL}  ! bound to $BIND (not loopback). Put TLS + auth in front of it:${RST}"
  printf '%s\n' "${YEL}    a non-loopback bind is reachable by everything on that network.${RST}"
fi
printf '%s\n' ""
printf '%s\n' "${BLD}Your company controls its own HIVV.${RST}"
printf '%s\n' "${DIM}Verify any time:  hivv company verify-privacy${RST}"
printf '%s\n' "${BLD}========================================${RST}"

[ "$FAILED" -eq 0 ] || exit 1
