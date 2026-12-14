#!/usr/bin/env bash
# scripts/setup-local.sh — clone-and-run setup for a SELF-HOSTED HIVV.
#
# This is the "git clone https://github.com/htmlfarmer/hivv && run" path.
# It installs the API dependencies, creates a local data directory, and starts
# the gateway in LOCAL-FIRST mode:
#
#   * NO PostgreSQL required
#   * NO internet required after the clone
#   * Local models on 8080/8090/11434/1234 are discovered automatically
#   * The public hive is contacted ONLY if you pass --join-hive
#
# Usage:
#   ./scripts/setup-local.sh                 # set up and run
#   ./scripts/setup-local.sh --check         # validate only, change nothing
#   ./scripts/setup-local.sh --join-hive     # also register with hivv.org
#   ./scripts/setup-local.sh --port 3011     # use a different port
#   ./scripts/setup-local.sh --no-start      # install, don't start
#   ./scripts/setup-local.sh --no-auto       # don't auto-install missing deps
#
# Works on: Linux, macOS, WSL, Git-Bash/MSYS. On native Windows use
# scripts/setup-local.ps1 (PowerShell).
#
# Missing dependencies (Node.js, Python) are installed automatically when
# possible. When they can't be, the exact command to type is printed.

set -uo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
API_DIR="$REPO_ROOT/api"
DATA_DIR="${HIVV_DATA_DIR:-}"
PORT="${HIVV_PORT:-3011}"
JOIN_HIVE=0
START=1
CHECK_ONLY=0
QUIET=0
AUTO_DEPS=1

# shellcheck source=lib/deps.sh
. "$REPO_ROOT/scripts/lib/deps.sh"

if [[ -t 1 ]]; then
    RST=$'\033[0m'; BLD=$'\033[1m'; DIM=$'\033[2m'
    GRN=$'\033[32m'; RED=$'\033[31m'; YLW=$'\033[33m'; BLU=$'\033[34m'; HIVE=$'\033[38;5;214m'
else
    RST=""; BLD=""; DIM=""; GRN=""; RED=""; YLW=""; BLU=""; HIVE=""
fi

step()  { printf '%s==>%s %s%s%s\n' "$BLU" "$RST" "$BLD" "$1" "$RST"; }
ok()    { printf '  %s✓%s %s\n' "$GRN" "$RST" "$1"; }
warn()  { printf '  %s!%s %s\n' "$YLW" "$RST" "$1"; }
fail()  { printf '  %s✗%s %s\n' "$RED" "$RST" "$1"; }
info()  { printf '  %s→%s %s\n' "$DIM" "$RST" "$1"; }

# which fetcher does THIS box have? advice we print must be runnable here —
# a wget-only box told to `curl …` hits the very error we are fixing.
entry_fetch() {
    if command -v curl >/dev/null 2>&1; then printf 'curl -sSL'
    elif command -v wget >/dev/null 2>&1; then printf 'wget -qO-'
    else printf 'curl -sSL'; fi
}

# http_ok <url> [max-time] — true when the URL answers. curl OR wget, so a
# wget-only box is never told its own healthy gateway or model server is
# down. `curl -f` semantics: a 4xx/5xx is a FAILED probe, not a success.
http_ok() {
    if command -v curl >/dev/null 2>&1; then
        curl -fsS --max-time "${2:-5}" "$1" >/dev/null 2>&1
    elif command -v wget >/dev/null 2>&1; then
        wget -q --timeout="${2:-5}" -O - "$1" >/dev/null 2>&1
    else
        return 1
    fi
}

while [[ $# -gt 0 ]]; do
    case "$1" in
        --join-hive) JOIN_HIVE=1; shift ;;
        --no-start)  START=0; shift ;;
        --check)     CHECK_ONLY=1; shift ;;
        --quiet)     QUIET=1; shift ;;
        --no-auto)   AUTO_DEPS=0; shift ;;
        --port)      PORT="$2"; shift 2 ;;
        --data-dir)  DATA_DIR="$2"; shift 2 ;;
        -h|--help)   sed -n '2,24p' "$0"; exit 0 ;;
        *) fail "unknown option: $1"; exit 2 ;;
    esac
done

# ── I4: a private (company) install never joins the public hive ──────────
# HIVV_HIVE_JOIN=1 under strict is a STARTUP REFUSAL (privacy-mode L2),
# and even before that the agent would heartbeat to hivv.org. Refuse the
# flag here, loudly, instead of letting it write a config the gateway
# will reject — same fail-closed law, one layer earlier.
if [[ "$JOIN_HIVE" -eq 1 ]] && d_is_private_install; then
    fail "--join-hive contradicts this private install (HIVV_PRIVATE/HIVV_EDITION=company):"
    fail "  a company instance never registers with the public hive"
    info "unset the private markers if this box really should join"
    exit 2
fi

banner() {
    printf '\n%s%s' "$HIVE" "$BLD"
    cat <<'BANNER'
  ██╗  ██╗██╗██╗   ██╗██╗   ██╗
  ██║  ██║██║██║   ██║██║   ██║
  ███████║██║██║   ██║██║   ██║
  ██╔══██║██║╚██╗ ██╔╝╚██╗ ██╔╝
  ██║  ██║██║ ╚████╔╝  ╚████╔╝
  ╚═╝  ╚═╝╚═╝  ╚═══╝    ╚═══╝
BANNER
    printf '%s' "$RST"
    printf '\n  %sHIVE — a distributed AI network (at home and around the world)%s\n\n' "$DIM" "$RST"
}

banner

# ── 1. platform detection ────────────────────────────────────────────────
step "Checking platform"
detect_platform
ARCH="$D_ARCH"
case "$D_OS" in
    Linux)  PLATFORM="linux" ;;
    Darwin) PLATFORM="macos" ;;
    windows) PLATFORM="windows-bash" ;;
    *) PLATFORM="unknown" ;;
esac
ok "$PLATFORM ($D_OS/$ARCH, pkg manager: $D_PKG)"

# ── 2. node ──────────────────────────────────────────────────────────────
step "Checking Node.js"
DEP_FLAG=""
[[ "$AUTO_DEPS" -eq 0 ]] && DEP_FLAG="--no-auto"
if d_install_node $DEP_FLAG; then
    ok "node $(node --version)"
else
    fail "node 18+ is required — HIVV cannot start without it"
    exit 1
fi

if command -v npm >/dev/null 2>&1; then
    ok "npm $(npm --version)"
else
    fail "npm not found — it ships with Node.js"
    exit 1
fi

# ── 3. python (for the CLI) ──────────────────────────────────────────────
step "Checking Python"
if d_install_python $DEP_FLAG; then
    ok "python ready"
else
    warn "python 3.8+ not available — the hive CLI will not run (the API still will)"
fi

# ── 4. local model servers ───────────────────────────────────────────────
step "Probing for local model servers"
FOUND_MODELS=0
for port in 8080 8081 8082 8090 11434 1234 5000 8000; do
    if http_ok "http://127.0.0.1:$port/v1/models" 1 \
       || http_ok "http://127.0.0.1:$port/api/tags" 1; then
        ok "model server on 127.0.0.1:$port"
        FOUND_MODELS=1
    fi
done
if [[ "$FOUND_MODELS" -eq 1 ]]; then
    ok "local model server found"
else
    warn "no local model server found"
    echo ""
    echo "  ${BLD}A local model is what makes this machine useful to the hive.${RST}"
    echo "  It stays on your computer — open weights, no big-tech, no API bill."
    echo ""
    # Offer the install. Skipped in --check (nothing may change); a piped
    # run takes the default ("no") from d_ask_choice itself. Same shape as
    # setup.sh, so the two installers cannot drift apart — note the gate is
    # CHECK_ONLY, NOT --no-auto: that flag means "do not install my
    # dependencies", and a QUESTION is not an install.
    if [[ "$CHECK_ONLY" -eq 0 ]]; then
        LLM_CHOICE="$(d_ask_choice \
            "Install a local AI model?" \
            "Yes — install llama.cpp + a recommended open model (best fit for this CPU, ~1-2GB)|Yes — install Ollama instead (simpler, one session at a time)|No — I'll add a cloud API key later (no local model)" \
            3)"
        case "$LLM_CHOICE" in
            1|2)
                # WHERE should it live? ASK — a shared model is often the
                # right call on a box that serves the hive, and `--yes`
                # below would otherwise pin a per-user install with no say.
                # Only offer it where systemd can deliver the WHOLE promise
                # (shared files AND machine boot) — see setup.sh's twin block.
                LLM_SCOPE="1"
                if [[ "$(uname -s 2>/dev/null)" == "Linux" ]]; then
                    LLM_SCOPE="$(d_ask_choice \
                        "Where should the model live?" \
                        "Just for me — files in your home, starts when you log in (no password)|System-wide — ONE shared copy, starts at boot for everyone (asks for sudo)" \
                        1)"
                fi
                LLM_SCOPE_FLAG="--scope user"
                LLM_SUDO=""
                if [[ "$LLM_SCOPE" == "2" ]]; then
                    LLM_SCOPE_FLAG="--scope system"
                    if [[ "$(id -u 2>/dev/null || echo 0)" -eq 0 ]]; then
                        :
                    elif d_can_prompt_sudo; then
                        step "System-wide needs administrator access…"
                        if sudo -v 2>/dev/null; then
                            LLM_SUDO="sudo"
                            ok "Administrator access granted"
                        else
                            warn "Administrator access was declined — installing for you only"
                            LLM_SCOPE_FLAG="--scope user"
                        fi
                    else
                        warn "System-wide needs administrator access — installing for you only"
                        LLM_SCOPE_FLAG="--scope user"
                    fi
                fi
                echo ""
                _HIVV_CLI=""
                if command -v hivv >/dev/null 2>&1; then
                    _HIVV_CLI="hivv"
                elif command -v python3 >/dev/null 2>&1; then
                    # ABSOLUTE path: this runs under sudo, whose secure_path
                    # does not include pyenv/conda dirs — a bare `python3`
                    # would vanish the moment we escalate.
                    _HIVV_CLI="$(command -v python3) $REPO_ROOT/public_html/hivv-cli.py"
                fi
                if [[ "$LLM_CHOICE" == "1" ]]; then
                    step "Installing llama.cpp + a recommended model…"
                    if [[ -n "$_HIVV_CLI" ]]; then
                        # shellcheck disable=SC2086
                        if $LLM_SUDO $_HIVV_CLI llm setup --yes $LLM_SCOPE_FLAG; then
                            ok "Local model installed ($LLM_SCOPE_FLAG)"
                        else
                            warn "llama.cpp setup did not finish — retry with: $_HIVV_CLI llm setup $LLM_SCOPE_FLAG"
                        fi
                    else
                        warn "python3 not found — install a model manually:"
                        info "curl -fsSL https://ollama.com/install.sh | sh"
                    fi
                else
                    step "Installing Ollama…"
                    case "$D_PKG" in
                        apt)    d_run_privileged apt-get update >/dev/null 2>&1 || true
                                d_run_privileged apt-get install -y ollama >/dev/null 2>&1 ;;
                        dnf)    d_run_privileged dnf install -y ollama >/dev/null 2>&1 ;;
                        yum)    d_run_privileged yum install -y ollama >/dev/null 2>&1 ;;
                        pacman) d_run_privileged pacman -S --noconfirm ollama >/dev/null 2>&1 ;;
                        apk)    d_run_privileged apk add --no-cache ollama >/dev/null 2>&1 ;;
                        brew)   brew install ollama >/dev/null 2>&1 ;;
                        *)      curl -fsSL https://ollama.com/install.sh | sh >/dev/null 2>&1 || true ;;
                    esac
                    if command -v ollama >/dev/null 2>&1; then
                        ok "Ollama installed"
                        info "ollama serve    # start it, then: ollama pull gemma3:4b"
                    else
                        warn "Ollama install did not finish — retry with: curl -fsSL https://ollama.com/install.sh | sh"
                    fi
                fi
                ;;
            *)
                info "Skipped — you can add one any time:"
                info "  hivv llm setup                 # local model"
                info "  hivv add openai <your-key>     # or a cloud provider"
                ;;
        esac
        echo ""
    fi
fi

# ── 5. data directory ────────────────────────────────────────────────────
if [[ -z "$DATA_DIR" ]]; then
    case "$PLATFORM" in
        windows-bash) DATA_DIR="${LOCALAPPDATA:-$HOME/AppData/Local}/hivv" ;;
        macos)        DATA_DIR="$HOME/Library/Application Support/hivv" ;;
        *)            DATA_DIR="${XDG_DATA_HOME:-$HOME/.local/share}/hivv" ;;
    esac
fi
step "Preparing local data directory"
if mkdir -p "$DATA_DIR" "$DATA_DIR/keys" "$DATA_DIR/logs" 2>/dev/null; then
    chmod 700 "$DATA_DIR" 2>/dev/null || true
    ok "$DATA_DIR"
else
    fail "cannot create $DATA_DIR"
    exit 1
fi

# ── 6. dependencies ──────────────────────────────────────────────────────
step "Installing API dependencies"
cd "$API_DIR"
if [[ -f package-lock.json ]]; then
    npm ci --silent --no-audit --no-fund 2>/dev/null || npm install --silent --no-audit --no-fund
else
    npm install --silent --no-audit --no-fund
fi
if [[ -d node_modules ]]; then
    ok "node_modules ready"
else
    fail "npm install failed"
    exit 1
fi

# ── 7. environment file ──────────────────────────────────────────────────
ENV_FILE="$DATA_DIR/hivv.env"
step "Writing environment"
if [[ -f "$ENV_FILE" ]]; then
    ok "$ENV_FILE (kept — your settings are preserved)"
else
    {
        echo "# HIVV local-first environment (generated $(date -u +%Y-%m-%dT%H:%M:%SZ))"
        echo "HIVV_MODE=local"
        echo "HIVV_DB_REQUIRED=0"
        echo "HIVV_DATA_DIR=$DATA_DIR"
        echo "HIVV_PORT=$PORT"
        echo "HIVV_HIVE_JOIN=$JOIN_HIVE"
        echo "HIVV_HIVE_URL=https://hivv.org"
        echo "# HIVV_SESSION_SECRET=$(node -e 'console.log(require("crypto").randomBytes(32).toString("hex"))')"
        echo "NODE_ENV=production"
    } > "$ENV_FILE"
    chmod 600 "$ENV_FILE" 2>/dev/null || true
    ok "$ENV_FILE (created)"
fi

if [[ "$CHECK_ONLY" -eq 1 ]]; then
    step "Check complete — nothing was started"
    exit 0
fi

# ── 8. start ─────────────────────────────────────────────────────────────
if [[ "$START" -eq 0 ]]; then
    step "Setup complete (not started)"
    info "start it with: HIVV_DATA_DIR='$DATA_DIR' HIVV_PORT=$PORT node api/server.js"
    exit 0
fi

step "Starting the local gateway"
LOG="$DATA_DIR/logs/hivv-local.log"
cd "$API_DIR"
set -a
# shellcheck disable=SC1090
[[ -f "$ENV_FILE" ]] && . "$ENV_FILE"
set +a
export PORT
nohup node server.js > "$LOG" 2>&1 &
PID=$!
echo "$PID" > "$DATA_DIR/hivv.pid"
sleep 3

# curl OR wget — a wget-only box (Ubuntu Desktop, Debian) must not be told
# its own healthy gateway is down.
if http_ok "http://127.0.0.1:$PORT/api/health" 5; then
    ok "gateway is healthy on http://127.0.0.1:$PORT"
    info "health : http://127.0.0.1:$PORT/api/health"
    info "partner: http://127.0.0.1:$PORT/api/partner/manifest"
    info "openai : http://127.0.0.1:$PORT/v1"
    info "logs   : $LOG"
    info "stop   : kill \$(cat '$DATA_DIR/hivv.pid')"
    echo ""

    # ── put the `hivv` COMMAND on PATH ─────────────────────────────────
    # A clone holds a working CLI, but NOT on PATH — `hivv chat` said
    # "command not found" right after a successful setup, while the next
    # lines told the user to run `hivv chat`. Install the standard layout:
    #     ~/.local/bin/hivv              ← wrapper
    #     ~/.local/lib/hivv/hivv-cli.py   ← client
    # In that layout `hivv update` updates the INSTALLED copy instead of
    # overwriting the source tree it was run from.
    step "Installing the hivv command"
    # ── install SCOPE — ASK, don't decide (the same law as setup.sh) ──────
    # Just-for-me needs no password and touches nothing outside $HOME;
    # system-wide gives every account on the box the `hivv` command. Both
    # are legitimate, so the person picks — and a piped/CI run takes the
    # default silently instead of hanging.
    CLI_PREFIX="$HOME/.local"
    CLI_USE_SUDO=0
    if [[ "$CHECK_ONLY" -eq 0 ]] && [[ "$(id -u 2>/dev/null || echo 0)" -ne 0 ]]; then
        echo ""
        echo "  ${BLD}Where should HIVV be installed?${RST}"
        echo ""
        echo "    ${BLD}1) Just for me${RST} (recommended to start)"
        echo "       · lives in ~/.local — nothing else on this computer changes"
        echo "       · no password needed, nothing to undo"
        echo ""
        echo "    ${BLD}2) System-wide${RST} (for everyone on this machine)"
        echo "       · lives in /usr/local — every user gets the 'hivv' command"
        echo "       · asks for your sudo password"
        echo ""
        SCOPE_CHOICE="$(d_ask_choice "Choose an install scope" "Just for me (no password)|System-wide (asks for your password)" 1)"
        if [[ "$SCOPE_CHOICE" == "2" ]]; then
            CLI_PREFIX="/usr/local"
            CLI_USE_SUDO=1
            if ! d_can_escalate && ! d_can_prompt_sudo; then
                warn "System-wide needs administrator access — installing for you only"
                CLI_PREFIX="$HOME/.local"
                CLI_USE_SUDO=0
            fi
        fi
        echo ""
    fi
    if [[ "$CLI_USE_SUDO" -eq 1 ]] && [[ -z "$D_SUDO" ]] && d_can_prompt_sudo; then
        step "Requesting administrator access…"
        if sudo -v 2>/dev/null; then
            D_SUDO="sudo"
            ok "Administrator access granted"
        else
            warn "Administrator access was declined — installing for you only"
            CLI_PREFIX="$HOME/.local"
            CLI_USE_SUDO=0
        fi
    fi
    if [[ "$CLI_PREFIX" == "/usr/local" ]]; then
        ok "Install scope: system-wide (all users on this machine)"
    else
        ok "Install scope: just for you ($HOME)"
    fi
    if CLI_BIN_PATH="$(d_install_cli "$CLI_PREFIX" "$CLI_USE_SUDO" "$REPO_ROOT/public_html")"; then
        ok "hivv installed → $CLI_BIN_PATH"
        case ":$PATH:" in
            *":$CLI_PREFIX/bin:"*) ;;
            *)
                # A system prefix (/usr/local/bin) is on every PATH already —
                # writing it into an rc file is noise. Only a per-user prefix
                # needs the line, and only THEN is an rc file touched.
                if [[ "$CLI_USE_SUDO" -eq 0 ]]; then
                    export PATH="$CLI_PREFIX/bin:$PATH"
                    # capture WHICH rc got the line — this script is a CHILD of
                    # your terminal, so its export dies with it; only the rc
                    # file reaches future shells. Say the source line out loud
                    # (same fix as setup.sh, 2026-12-03).
                    HIVV_RC="$(d_ensure_path "$CLI_PREFIX/bin")"
                    ok "Added $CLI_PREFIX/bin to PATH — saved to ${HIVV_RC:-your rc file}"
                    info "for THIS terminal: source ${HIVV_RC:-~/.bashrc}   (new terminals get it automatically)"
                else
                    info "/usr/local/bin is already on PATH — open a new terminal if 'hivv' is not found"
                fi
                ;;
        esac
        if command -v hivv >/dev/null 2>&1; then
            ok "'hivv' resolves → $(command -v hivv)"
            info "next: type hivv — see everything it can do"
        else
            warn "'hivv' is not on PATH in this shell — run: export PATH=\"$CLI_PREFIX/bin:\$PATH\""
        fi
    else
        warn "could not install the hivv command — you can still run it from the clone:"
        info "python3 $REPO_ROOT/public_html/hivv-cli.py chat \"hello\""
    fi
    echo ""

    # ── join the global hive? ─────────────────────────────────────────
    # The gateway is LOCAL — it does NOT register this machine as a hive
    # node. That needs the CLI agent (`hivv start`), which registers with
    # the hub. So ASK and actually do it.
    #
    # I4: NEVER ask a private/company box — the prompt's non-TTY default
    # is "y", so a piped run used to register a company machine with
    # hivv.org without anyone reading a word. On a private install the
    # answer is always no; say so and move on.
    JOIN_NOW="$JOIN_HIVE"
    if d_is_private_install; then
        info "private install — skipping the hive join (this box never contacts hivv.org)"
    elif [[ "$JOIN_HIVE" -eq 0 && "$CHECK_ONLY" -eq 0 ]]; then
        echo "  ${BLD}Join the global hive?${RST}"
        echo "    Your computer becomes a bee — it shares spare CPU/GPU with the"
        echo "    network and can serve AI requests. Opt out any time:"
        echo "    hivv volunteer off"
        echo ""
        if d_ask_yesno "Join the hive now?" "y"; then
            JOIN_NOW=1
        fi
        echo ""
    fi

    if [[ "$JOIN_NOW" -eq 1 ]]; then
        step "Installing the hivv node agent"
        JOINED=0
        HIVV_CLI=""
        if command -v hivv >/dev/null 2>&1; then
            HIVV_CLI="hivv"
        elif [ -f "$REPO_ROOT/public_html/hivv-cli.py" ] && command -v python3 >/dev/null 2>&1; then
            HIVV_CLI="python3 $REPO_ROOT/public_html/hivv-cli.py"
        elif command -v curl >/dev/null 2>&1 || command -v wget >/dev/null 2>&1; then
            # curl OR wget — a wget-only box must still be able to fetch
            # the client (Ubuntu Desktop, Debian/minimal ship no curl).
            CLI_OK=0
            if command -v curl >/dev/null 2>&1; then
                curl -fsSL --connect-timeout 15 --max-time 90 https://hivv.org/hivv-cli.py \
                     -o "$DATA_DIR/hivv-cli.py" 2>/dev/null && CLI_OK=1
            else
                wget -q --connect-timeout=15 --timeout=90 \
                     -O "$DATA_DIR/hivv-cli.py" https://hivv.org/hivv-cli.py 2>/dev/null && CLI_OK=1
            fi
            if [ "$CLI_OK" -eq 1 ] && [ -s "$DATA_DIR/hivv-cli.py" ]; then
                chmod 0755 "$DATA_DIR/hivv-cli.py"
                HIVV_CLI="python3 $DATA_DIR/hivv-cli.py"
                ok "CLI downloaded to $DATA_DIR/hivv-cli.py"
            fi
        fi
        if [ -n "$HIVV_CLI" ]; then
            # shellcheck disable=SC2086
            $HIVV_CLI start && JOINED=1
        fi
        if [[ "$JOINED" -eq 1 ]]; then
            ok "you're in the hive 🐝 — this machine is now a node"
            sleep 3
            info "network : hivv nodes"
            info "talk    : hivv chat \"hello\""
            info "opt out : hivv volunteer off"
        else
            warn "the agent did not start — try: hivv start"
            warn "install the CLI first: $(entry_fetch) https://hivv.org/install-hivv.sh | bash"
        fi
    else
        info "running local-only (not registered as a hive node)"
        # I4: "hivv start" is refused on a private install (C2) — do not
        # advertise a command this box will reject.
        d_is_private_install || info "to join later: hivv start"
    fi
else
    fail "gateway did not come up — see $LOG"
    tail -20 "$LOG" || true
    exit 1
fi

# ── local tool server — this box's tools, for its chats AND the hive ──────
# Default YES: a box without its tool server answers "what time is it?" from
# memory alone, and "hivv tools on" is what lets OTHERS use this box's tools
# (a relayed ask runs them here). ASKed, not decided — the same law as the
# scope / LLM / hive questions above. Survives a reboot; off any time:
# hivv tools off
if [[ "$CHECK_ONLY" -eq 0 ]] && command -v hivv >/dev/null 2>&1; then
    echo "  ${BLD}Local tool server?${RST}"
    echo "    Serves the clock, calculator, timezones and more — to your"
    echo "    chats on this box, and (when the hive is on) to other bees."
    echo ""
    if d_ask_yesno "Enable it now? (hivv tools on)" "y"; then
        if hivv tools on; then
            ok "tool server on — check it: hivv tools status"
        else
            warn "could not start it — try later: hivv tools on"
        fi
    else
        info "skipped — enable any time: hivv tools on"
    fi
    echo ""
fi

# ── contributor tools (optional) ─────────────────────────────────────────
# HIVV's source is open and AI agents are welcome to change it. git + gh are
# NOT needed to RUN the hive — only to CONTRIBUTE to it. So this is asked,
# and the default answer is "no": most people came here to run a network,
# not to edit one. (Already installed? 'hivv contribute' sets this up later.)
if [[ "$CHECK_ONLY" -eq 0 ]]; then
    if d_have_git && d_have_gh; then
        ok "contributor tools present (git, gh)"
    else
        echo "  ${BLD}Contribute to HIVV's source?${RST}"
        echo "    HIVV is open source and AI agents are welcome to change it."
        echo "    git + the GitHub CLI let you branch, commit and open a pull request."
        echo "    Neither is needed to run the hive. You can also do it later with:"
        echo "    hivv contribute"
        echo ""
        if d_ask_yesno "Install git and the GitHub CLI now?" "n"; then
            if d_install_dev_tools; then
                ok "git + gh ready — see CONTRIBUTING.md for the agent workflow"
            else
                warn "could not install them automatically — the exact command is above"
            fi
        else
            info "skipped — install later with: hivv contribute"
        fi
        echo ""
    fi
fi
