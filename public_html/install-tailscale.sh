#!/bin/sh
# install-tailscale.sh — install Tailscale on a box that
# tailscale.com/install.sh refuses ("Couldn't determine what kind of Linux
# is running.").
#
# WHY THIS EXISTS (ashy, 2026-11-27)
# -----------------------------------
# The official installer cases ONLY on ID= from /etc/os-release. BOSS
# GNU/Linux (C-DAC's Debian fork) says ID=boss, VERSION_CODENAME=pragya —
# not in its list, so it sets OS_UNSUPPORTED and exits 1 BEFORE installing
# anything. Nothing is wrong with the box: it is a Debian 12 (bookworm)
# system wearing an ID the installer never heard of, and their script has
# no env override to opt out of detection.
#
# TWO ROUTES, chosen by OS (ts_os). The tiers inside each are
# first-one-that-wins:
#
#   macOS (Darwin)
#   1. the OFFICIAL .pkg from pkgs.tailscale.com — ONE universal binary
#      (x86_64 + arm64), so the same file serves an Intel iMac and any
#      Apple Silicon Mac. No Homebrew, no Apple ID, no App Store.
#   2. the standalone .app (.zip) unpacked into /Applications — the same
#      build, for a box where installer(8) is unavailable.
#   then the CLI launcher at /usr/local/bin/tailscale, which is what puts
#   "tailscale" on PATH (a SCRIPT, never a symlink — Tailscale's own
#   "Install CLI" button writes this file; the app exits on its bundle
#   identifier when invoked under another name).
#
#   Linux
#   1. the OFFICIAL installer — still the right answer on every OS it
#      recognizes; it exits fast and harmlessly on the ones it does not.
#   2. APT — when this really is Debian-family: either a tailscale repo is
#      already configured (ashy), or VERSION_CODENAME names a suite
#      pkgs.tailscale.com actually serves.
#   3. the STATIC tarball + a systemd unit — no distro knowledge at all.
#      This is the tier that saves BOSS and every other unknown ID.
#
# WHY NOT HOMEBREW ON A MAC (Stuarts-iMac-Pro, 2026-12-11)
#   "sudo brew" is refused by Homebrew outright ("Running Homebrew as root
#   is extremely dangerous"), and on an Intel Mac Homebrew is Tier 3 — no
#   bottles are built for that configuration, so a brew install means
#   building Tailscale from source; and any unwritable directory under
#   /usr/local (fish completions, on that box) aborts the whole run before
#   it starts. None of that is Tailscale's problem and none of it is ours
#   to fix: the .pkg above installs on both architectures.
#
# LAWS THIS SCRIPT KEEPS
#   * A download is written to a FILE and the file is run. Never pipe a
#     download into a shell — the repo's fast-scan calls that critical,
#     and it is right to.
#   * Never prompt for a sudo password nobody can answer (CI, cron, a
#     piped download): print the exact command instead.
#   * Idempotent: already installed -> say so, change nothing.
#   * --dry-run prints the plan and touches nothing (and needs no root).
#   * Never run Homebrew. It refuses root, and it is Tier 3 on Intel.
#   * A tier only runs on the OS it belongs to: the static tarballs are
#     Linux ELF, and installing them onto a Mac (this script did) leaves a
#     "tailscale" on PATH that cannot execute — reported as a success.
#
# USAGE
#   sh install-tailscale.sh              install
#   sh install-tailscale.sh --dry-run    show the plan, change nothing
#   sh install-tailscale.sh --verbose    show the official installer's own
#                                        output instead of one line
#   HIVV_TS_SKIP_OFFICIAL=1              skip tier 1
#   HIVV_TS_APT_OS=debian HIVV_TS_APT_SUITE=bookworm
#                                        force tier 2's repo coordinates
#                                        (skips the reachability probe)
#   HIVV_TS_SOURCED=1                    source this file for its functions
#                                        without running main (tests)

DRY=0
VERBOSE=0
SOURCED="$HIVV_TS_SOURCED"
[ -n "$SOURCED" ] || SOURCED=0
TRACK="$HIVV_TS_TRACK"
[ -n "$TRACK" ] || TRACK=stable
# set by tier_macos when the app cannot run on THIS macOS
MACOS_UNSUPPORTED=0

# --- output -------------------------------------------------------------
say()  { printf '%s\n' "$*"; }
ok()   { printf '  \033[32m\342\234\223\033[0m %s\n' "$*"; }
warn() { printf '  \033[33m!\033[0m %s\n' "$*"; }
fail() { printf '  \033[31m\342\234\227\033[0m %s\n' "$*"; }
have() { command -v "$1" >/dev/null 2>&1; }

# --- which OS? (HIVV_TS_OS forces it — the tests run on Linux) ----------
# One question, asked in one place. A tier that does not know which OS it
# is on will happily install Linux ELF binaries onto a Mac.
ts_os() {
    if [ -n "$HIVV_TS_OS" ]; then
        printf '%s\n' "$HIVV_TS_OS"
    elif command -v uname >/dev/null 2>&1; then
        uname -s 2>/dev/null || printf 'unknown\n'
    else
        printf 'unknown\n'
    fi
}
ts_is_macos() { [ "$(ts_os)" = "Darwin" ]; }
ts_is_linux() { [ "$(ts_os)" = "Linux" ]; }

# --- download to a FILE, never into a shell ----------------------------
fetch() {
    _url="$1"
    _out="$2"
    if have curl; then
        curl -fsSL --connect-timeout 10 --max-time 600 "$_url" -o "$_out"
    elif have wget; then
        wget -q -T 600 -O "$_out" "$_url"
    else
        return 127
    fi
}

tmpfile() { mktemp 2>/dev/null || printf '/tmp/hivv-ts.%s.%s\n' "$$" "$1"; }

# --- privilege ladder (same law as scripts/lib/deps.sh) -----------------
# root -> plain . passwordless sudo -> sudo -n . a human at a TTY -> plain
# sudo (it asks THEM) . nobody watching -> NEVER prompt, print the command.
PRIV=""
can_prompt_sudo() {
    [ -z "$CI" ] || return 1
    [ -z "$HIVV_NO_SUDO_PROMPT" ] || return 1
    [ -z "$PYTEST_CURRENT_TEST" ] || return 1
    [ -t 1 ] || return 1
    [ -t 0 ] || return 1
    return 0
}
setup_priv() {
    if [ "$(id -u 2>/dev/null || echo 1)" = 0 ]; then
        PRIV=plain
    elif have sudo && sudo -n true 2>/dev/null; then
        PRIV=sudon
    elif can_prompt_sudo; then
        PRIV=sudo
    else
        PRIV=none
    fi
}
# run a command with root. In --dry-run, echo it instead of running it.
priv() {
    if [ "$DRY" = 1 ]; then
        printf '    would run: %s\n' "$*"
        return 0
    fi
    case "$PRIV" in
        plain) "$@" ;;
        sudon) sudo -n "$@" ;;
        sudo)  sudo "$@" ;;
        *)     return 127 ;;
    esac
}

# --- tier 1: the official installer ------------------------------------
OFFICIAL_OUT=""
tier_official() {
    say ""
    say "tier 1 — the official installer"
    if [ "$HIVV_TS_SKIP_OFFICIAL" = 1 ]; then
        warn "skipped (HIVV_TS_SKIP_OFFICIAL=1)"
        return 1
    fi
    if ! have curl && ! have wget; then
        warn "no curl and no wget — cannot fetch it"
        return 1
    fi
    if [ "$DRY" = 1 ]; then
        # a dry run must not fetch anything — show the plan and move on
        printf '    would fetch: tailscale.com/install.sh, then run it\n'
        return 0
    fi
    _tmp="$(tmpfile official)"
    if ! fetch "https://tailscale.com/install.sh" "$_tmp"; then
        warn "could not download the official installer"
        rm -f "$_tmp"
        return 1
    fi
    if [ "$DRY" = 1 ]; then
        printf '    would run: sh %s\n' "$_tmp"
        rm -f "$_tmp"
        return 0
    fi
    OFFICIAL_OUT="$(sh "$_tmp" 2>&1)"
    _rc=$?
    rm -f "$_tmp"
    if [ "$_rc" = 0 ] && have tailscale; then
        ok "installed by the official installer"
        return 0
    fi
    if [ "$VERBOSE" = 1 ]; then
        printf '%s\n' "$OFFICIAL_OUT"
    else
        warn "the official installer does not recognize this OS (use --verbose to see why)"
    fi
    return 1
}

# --- tier 2: apt, Debian family ----------------------------------------
apt_has_tailscale_repo() {
    grep -ls "pkgs\.tailscale\.com" \
        /etc/apt/sources.list \
        /etc/apt/sources.list.d/*.list \
        /etc/apt/sources.list.d/*.sources 2>/dev/null | head -1 >/dev/null
}
# Does pkgs.tailscale.com actually serve this suite? Read-only probe.
probe_suite() {
    _p="$(tmpfile probe)"
    if fetch "https://pkgs.tailscale.com/$TRACK/$1/dists/$2/InRelease" "$_p" 2>/dev/null && [ -s "$_p" ]; then
        rm -f "$_p"
        return 0
    fi
    rm -f "$_p"
    return 1
}
# uname -m -> the suffix pkgs.tailscale.com uses
arch_to_tarch() {
    case "$1" in
        x86_64|amd64)          printf 'amd64\n' ;;
        aarch64|arm64)         printf 'arm64\n' ;;
        armv7l|armv7|armhf)    printf 'armv7\n' ;;
        i386|i486|i586|i686)   printf '386\n' ;;
        ppc64le)               printf 'ppc64le\n' ;;
        riscv64)               printf 'riscv64\n' ;;
        *)                     return 1 ;;
    esac
}
apt_install_tailscale() {
    if [ "$DRY" = 1 ]; then
        printf '    would run: apt-get update && apt-get install -y tailscale\n'
        return 0
    fi
    priv env DEBIAN_FRONTEND=noninteractive apt-get update -qq || return 1
    priv env DEBIAN_FRONTEND=noninteractive apt-get install -y -qq tailscale || return 1
    have tailscale
}
tier_apt() {
    # announce FIRST, then explain a skip: a dry-run plan that silently
    # omits a tier leaves the reader wondering what happened to it
    say ""
    say "tier 2 — apt (Debian family)"
    if ! have apt-get || [ ! -r /etc/debian_version ]; then
        warn "no apt-get, or not a Debian-family box — skipping"
        return 1
    fi

    # 2a. a tailscale repo is already configured — just use it.
    if apt_has_tailscale_repo; then
        ok "a tailscale apt repository is already configured"
        if apt_install_tailscale; then
            # a dry run has not installed anything — do not claim it did
            [ "$DRY" = 1 ] || ok "installed from the configured repository"
            return 0
        fi
        warn "apt install failed — falling through"
        return 1
    fi

    # 2b. add the official repo — but only with coordinates we can trust.
    _os="$HIVV_TS_APT_OS"
    _suite="$HIVV_TS_APT_SUITE"
    if [ -z "$_os" ] || [ -z "$_suite" ]; then
        # shellcheck disable=SC1091
        . /etc/os-release 2>/dev/null
        if [ -z "$_os" ]; then
            case "$ID" in
                debian) _os=debian ;;
                ubuntu) _os=ubuntu ;;
                *)
                    case " $ID_LIKE " in
                        *" debian "*) _os=debian ;;
                        *" ubuntu "*) _os=ubuntu ;;
                    esac
                    ;;
            esac
        fi
        if [ -z "$_suite" ]; then
            _cand="$UBUNTU_CODENAME"
            [ -n "$_cand" ] || _cand="$VERSION_CODENAME"
            if [ -n "$_os" ] && [ -n "$_cand" ]; then
                if probe_suite "$_os" "$_cand"; then
                    _suite="$_cand"
                else
                    warn "the repo does not serve suite '$_cand' — no guesswork, trying the static tier"
                fi
            fi
        fi
    fi
    if [ -z "$_os" ] || [ -z "$_suite" ]; then
        warn "cannot name a suite this distro is based on — skipping apt"
        return 1
    fi
    ok "adding the official repository ($_os $_suite)"
    if [ "$DRY" = 1 ]; then
        printf '    would run: keyring + /etc/apt/sources.list.d/tailscale.list\n'
        printf '    would run: apt-get update && apt-get install -y tailscale\n'
        return 0
    fi
    priv mkdir -p --mode=0755 /usr/share/keyrings || return 1
    _key="$(tmpfile key)"
    if ! fetch "https://pkgs.tailscale.com/$TRACK/$_os/$_suite.noarmor.gpg" "$_key" || [ ! -s "$_key" ]; then
        warn "could not fetch the repository signing key"
        rm -f "$_key"
        return 1
    fi
    priv cp "$_key" /usr/share/keyrings/tailscale-archive-keyring.gpg
    priv chmod 0644 /usr/share/keyrings/tailscale-archive-keyring.gpg
    rm -f "$_key"
    _list="$(tmpfile list)"
    printf 'deb [signed-by=/usr/share/keyrings/tailscale-archive-keyring.gpg] https://pkgs.tailscale.com/%s/%s %s main\n' \
        "$TRACK" "$_os" "$_suite" > "$_list"
    priv cp "$_list" /etc/apt/sources.list.d/tailscale.list
    priv chmod 0644 /etc/apt/sources.list.d/tailscale.list
    rm -f "$_list"
    if apt_install_tailscale; then
        [ "$DRY" = 1 ] || ok "installed from the official repository"
        return 0
    fi
    warn "apt install failed — falling through"
    return 1
}

# --- tier 3: static tarball + systemd unit -----------------------------
tier_static() {
    say ""
    say "tier 3 — static binaries (works on any Linux)"
    # THE GUARD. These tarballs are Linux ELF binaries. Without this the
    # tier installed them onto a Mac, found no systemd, and then reported
    # success because "command -v tailscale" was true — an unexecutable
    # binary, reported as an install (found 2026-12-11).
    if ! ts_is_linux; then
        warn "$(ts_os) is not Linux — these tarballs are Linux binaries. skipping"
        return 1
    fi
    if ! have tar; then
        warn "tar is not available — skipping"
        return 1
    fi
    if ! have uname; then
        warn "uname is not available — cannot tell the architecture"
        return 1
    fi
    if ! _tarch="$(arch_to_tarch "$(uname -m)")"; then
        warn "unsupported architecture: $(uname -m) — skipping"
        return 1
    fi

    if [ "$DRY" = 1 ]; then
        printf '    would fetch: pkgs.tailscale.com/%s/tailscale_*_%s.tgz\n' "$TRACK" "$_tarch"
        printf '    would run:   install tailscale -> /usr/local/bin, tailscaled -> /usr/local/sbin\n'
        printf '    would run:   systemd unit + /etc/default/tailscaled + enable --now\n'
        return 0
    fi

    _idx="$(tmpfile index)"
    if ! fetch "https://pkgs.tailscale.com/$TRACK/" "$_idx" || [ ! -s "$_idx" ]; then
        warn "cannot reach pkgs.tailscale.com"
        rm -f "$_idx"
        return 1
    fi
    _ver="$(sed -n "s/.*tailscale_\([0-9][0-9.]*\)_$_tarch\.tgz.*/\1/p" "$_idx" | head -1)"
    rm -f "$_idx"
    if [ -z "$_ver" ]; then
        warn "could not determine the newest version for $_tarch"
        return 1
    fi
    ok "tailscale $_ver ($_tarch)"

    _tgz="$(tmpfile tgz)"
    if ! fetch "https://pkgs.tailscale.com/$TRACK/tailscale_${_ver}_${_tarch}.tgz" "$_tgz"; then
        warn "could not download the tarball"
        rm -f "$_tgz"
        return 1
    fi
    _wd="$(mktemp -d 2>/dev/null || printf '/tmp/hivv-ts-work.%s' "$$")"
    if ! tar xzf "$_tgz" -C "$_wd"; then
        warn "could not extract the tarball"
        rm -f "$_tgz"
        return 1
    fi
    rm -f "$_tgz"
    _src="$_wd/tailscale_${_ver}_${_tarch}"
    if [ ! -x "$_src/tailscale" ] || [ ! -x "$_src/tailscaled" ]; then
        warn "unexpected tarball layout"
        return 1
    fi

    priv mkdir -p /usr/local/bin /usr/local/sbin || return 1
    priv install -m 0755 "$_src/tailscale"  /usr/local/bin/tailscale  || return 1
    priv install -m 0755 "$_src/tailscaled" /usr/local/sbin/tailscaled || return 1
    ok "binaries installed"

    if have systemctl && [ -d /etc/systemd/system ] && [ -r "$_src/systemd/tailscaled.service" ]; then
        _unit="$(tmpfile unit)"
        # point the unit at where WE put the binary (the shipped one says
        # /usr/sbin, which is where the .deb puts it, not us)
        sed 's#/usr/sbin/tailscaled#/usr/local/sbin/tailscaled#g' \
            "$_src/systemd/tailscaled.service" > "$_unit"
        priv cp "$_unit" /etc/systemd/system/tailscaled.service
        priv chmod 0644 /etc/systemd/system/tailscaled.service
        rm -f "$_unit"
        # EnvironmentFile= is NOT optional — a missing /etc/default/tailscaled
        # makes systemd fail the unit before tailscaled ever starts.
        if [ ! -e /etc/default/tailscaled ] && [ -r "$_src/systemd/tailscaled.defaults" ]; then
            priv mkdir -p /etc/default
            priv cp "$_src/systemd/tailscaled.defaults" /etc/default/tailscaled
        fi
        priv systemctl daemon-reload
        if priv systemctl enable --now tailscaled; then
            ok "tailscaled enabled and started"
        fi
    else
        warn "no systemd — the binaries are in place, start tailscaled yourself"
    fi
    rm -rf "$_wd"
    have tailscale
}

# --- macOS: the official .app + the CLI launcher ------------------------
# The app bundle and the launcher path are overridable so a test on Linux
# can exercise every branch without a Mac (HIVV_TS_MAC_APPS / HIVV_TS_MAC_CLI).
ts_apps_dir() {
    if [ -n "$HIVV_TS_MAC_APPS" ]; then
        printf '%s\n' "$HIVV_TS_MAC_APPS"
    else
        printf '/Applications\n'
    fi
}
ts_cli_path() {
    if [ -n "$HIVV_TS_MAC_CLI" ]; then
        printf '%s\n' "$HIVV_TS_MAC_CLI"
    else
        printf '/usr/local/bin/tailscale\n'
    fi
}
# The exact path the launcher must exec — never a symlink to it.
ts_app_binary() { printf '%s/Tailscale.app/Contents/MacOS/Tailscale\n' "$(ts_apps_dir)"; }

# First N bytes of a file, as text, spaces stripped.
# TRAP, found against the live files 2026-12-12: od -c renders control
# bytes as 003/004, and a ZIP's magic is PK\003\004 — so asking for FOUR
# bytes yields "PK003004", which never equals "PK", and the check rejects
# every valid archive. Ask for the printable prefix only (2 for a zip).
file_magic() { od -An -c -N "$2" "$1" 2>/dev/null | tr -d ' \n'; }

# The launcher, as text: a pure function so a test can read it without a
# Mac. Tailscale's own "Install CLI" button writes this same file.
ts_cli_launcher_text() {
    cat <<EOF
#!/bin/sh
# hivv: Tailscale macOS CLI launcher. A SCRIPT, never a symlink — the app
# exits on its bundle identifier when invoked under another name.
# TAILSCALE_BE_CLI keeps a script/cron caller from opening the GUI app
# (tailscale's own docs name this variable for exactly that case).
TAILSCALE_BE_CLI=1
exec "$(ts_app_binary)" "\$@"
EOF
}

# --- can this macOS RUN the app? ---------------------------------------
# The shipped Info.plist declares LSMinimumSystemVersion (13.0 for every
# current build — read out of the real app, not remembered). A box below
# it gets an app the OS will refuse to open: unzip always succeeds, the
# launcher always writes, and the install would report SUCCESS for
# software that cannot launch (eden: 2011 iMac, macOS 10.13.6).
# 0 = supported, 1 = too old, 2 = cannot tell (never block on "unknown").
_ver_at_least() {
    _h="$1"; _n="$2"
    while :; do
        _hp="${_h%%.*}"; _np="${_n%%.*}"
        case "${_hp}${_np}" in *[!0-9]*) return 2 ;; esac
        [ "$_hp" -gt "$_np" ] 2>/dev/null && return 0
        [ "$_hp" -lt "$_np" ] 2>/dev/null && return 1
        case "$_h" in *.*) _h="${_h#*.}" ;; *) _h="" ;; esac
        case "$_n" in *.*) _n="${_n#*.}" ;; *) _n="" ;; esac
        [ -z "$_h" ] || [ -z "$_n" ] || continue
        if [ -z "$_h" ] && [ -z "$_n" ]; then return 0; fi
        [ -z "$_h" ] && _h=0
        [ -z "$_n" ] && _n=0
        [ "$_h" = "0" ] && [ "$_n" = "0" ] && return 0
    done
}
# The minimum this app asks for, or "" when it does not say.
macos_app_min() {
    sed -n 's#.*<key>LSMinimumSystemVersion</key>[[:space:]]*<string>\([^<]*\)</string>.*#\1#p' \
        "$1/Contents/Info.plist" 2>/dev/null | head -1
}
macos_app_supported() {
    _min="$(macos_app_min "$1")"
    [ -n "$_min" ] || return 2
    _now="$(sw_vers -productVersion 2>/dev/null || true)"
    [ -n "$_now" ] || return 2
    _ver_at_least "$_now" "$_min"
}

# Put "tailscale" on PATH. One file, no download.
install_ts_cli() {
    _bin="$(ts_cli_path)"
    _dir="${_bin%/*}"
    if [ "$DRY" = 1 ]; then
        printf '    would write: %s   (launcher -> %s)\n' "$_bin" "$(ts_app_binary)"
        return 0
    fi
    if [ ! -x "$(ts_app_binary)" ]; then
        warn "no Tailscale app binary at $(ts_app_binary)"
        return 1
    fi
    _tmp="$(tmpfile cli)"
    if ! ts_cli_launcher_text > "$_tmp"; then
        rm -f "$_tmp"
        return 1
    fi
    if [ -d "$_dir" ] && [ -w "$_dir" ]; then
        # writable already — no reason to ask for root
        cp "$_tmp" "$_bin" && chmod 0755 "$_bin"
        _rc=$?
    else
        priv mkdir -p "$_dir" && priv cp "$_tmp" "$_bin" && priv chmod 0755 "$_bin"
        _rc=$?
    fi
    rm -f "$_tmp"
    [ "$_rc" = 0 ]
}

# tier M1 — the official .pkg. Universal binary: one file for Intel and
# Apple Silicon, so no architecture guessing and no source build.
macos_pkg() {
    if [ "$DRY" = 1 ]; then
        printf '    would fetch: pkgs.tailscale.com/%s/Tailscale-latest-macos.pkg\n' "$TRACK"
        printf '    would run:   installer -pkg <file> -target /\n'
        return 0
    fi
    # Look for installer(8) BEFORE the 22 MB download.
    if ! have installer; then
        warn "no installer(8) here — cannot install a .pkg"
        return 1
    fi
    _pkg="$(tmpfile pkg)"
    if ! fetch "https://pkgs.tailscale.com/$TRACK/Tailscale-latest-macos.pkg" "$_pkg"; then
        warn "could not download the Tailscale package"
        rm -f "$_pkg"
        return 1
    fi
    # A proxy's error page is HTML, not a xar archive. Check the magic
    # before handing it to installer(8), whose own error is unhelpful.
    if [ "$(file_magic "$_pkg" 4)" != "xar!" ]; then
        warn "the download is not a macOS package (a proxy error page?)"
        rm -f "$_pkg"
        return 1
    fi
    if ! priv installer -pkg "$_pkg" -target /; then
        warn "installer(8) failed"
        rm -f "$_pkg"
        return 1
    fi
    rm -f "$_pkg"
    [ -d "$(ts_apps_dir)/Tailscale.app" ]
}

# tier M2 — the same build as a .zip, unpacked into /Applications. The app
# must live there (it carries a system extension), which is what unzip -d
# does for us.
macos_zip() {
    if [ "$DRY" = 1 ]; then
        printf '    would fetch: pkgs.tailscale.com/%s/Tailscale-latest-macos.zip\n' "$TRACK"
        printf '    would run:   unzip -o -d %s\n' "$(ts_apps_dir)"
        return 0
    fi
    if ! have unzip; then
        warn "no unzip — cannot unpack the app"
        return 1
    fi
    _zip="$(tmpfile zip)"
    if ! fetch "https://pkgs.tailscale.com/$TRACK/Tailscale-latest-macos.zip" "$_zip"; then
        warn "could not download the Tailscale app"
        rm -f "$_zip"
        return 1
    fi
    # 2 bytes, not 4 — see the TRAP note on file_magic().
    if [ "$(file_magic "$_zip" 2)" != "PK" ]; then
        warn "the download is not a zip archive"
        rm -f "$_zip"
        return 1
    fi
    if ! priv mkdir -p "$(ts_apps_dir)"; then
        rm -f "$_zip"
        return 1
    fi
    if ! priv unzip -o -q "$_zip" -d "$(ts_apps_dir)"; then
        warn "could not unpack the app into $(ts_apps_dir)"
        rm -f "$_zip"
        return 1
    fi
    rm -f "$_zip"
    [ -d "$(ts_apps_dir)/Tailscale.app" ]
}

# The macOS route. Announces tier 1, and — in a dry run — prints the whole
# cascade so a plan never silently omits a tier.
tier_macos() {
    say ""
    say "tier 1 — the official macOS package (.pkg, universal binary)"
    if ! ts_is_macos; then
        warn "not macOS ($(ts_os)) — skipping"
        return 1
    fi
    _app="$(ts_apps_dir)/Tailscale.app"

    if [ "$DRY" = 1 ]; then
        if [ -d "$_app" ]; then
            ok "Tailscale.app is already in $(ts_apps_dir)"
        fi
        macos_pkg
        say ""
        say "tier 2 — the standalone app (.zip) into $(ts_apps_dir)"
        macos_zip
        install_ts_cli
        return 0
    fi

    if [ -d "$_app" ]; then
        # Present but perhaps NOT on PATH — the state a Mac is in right
        # after a .pkg install or an App Store install, and the reason
        # every hint in this repo used to dead-end there.
        ok "Tailscale.app is already in $(ts_apps_dir)"
    elif macos_pkg; then
        ok "installed: $_app"
    else
        say ""
        say "tier 2 — the standalone app (.zip) into $(ts_apps_dir)"
        macos_zip || return 1
    fi

    # BEFORE anything is claimed: can this OS run it? unzip always
    # succeeds and the launcher always writes, so without this check a
    # macOS below the app's minimum is told "installed" for software the
    # OS will refuse to open (eden: 2011 iMac, macOS 10.13.6).
    macos_app_supported "$_app"
    if [ "$?" = 1 ]; then
        MACOS_UNSUPPORTED=1
        fail "Tailscale needs macOS $(macos_app_min "$_app") or later — this box is $(sw_vers -productVersion 2>/dev/null)"
        say "  the app is on disk but will not open here; remove it with:"
        say "      sudo rm -rf $_app"
        say "  no supported Tailscale build exists for this macOS"
        return 1
    fi

    if install_ts_cli; then
        ok "CLI launcher: $(ts_cli_path)"
    else
        return 1
    fi
    # Success is the FILE on disk. Whether /usr/local/bin is on THIS
    # caller's PATH is their shell's business — reporting an installed
    # launcher as a failure just because PATH is minimal is a lie in the
    # other direction (main() says so separately).
    [ -x "$(ts_cli_path)" ]
}

# --- main ---------------------------------------------------------------
main() {
    for _a in "$@"; do
        case "$_a" in
            --dry-run|-n) DRY=1 ;;
            --verbose|-v) VERBOSE=1 ;;
            --help|-h)
                say "usage: sh install-tailscale.sh [--dry-run] [--verbose]"
                say "  installs Tailscale even on distros tailscale.com refuses."
                return 0
                ;;
            *)
                fail "unknown option: $_a (try --help)"
                return 2
                ;;
        esac
    done

    if [ "$DRY" = 1 ]; then
        # --dry-run means SHOW THE PLAN. It used to fall through the
        # idempotent early-return below, so the output depended on whether
        # THIS box already had tailscale: a machine that had it printed no
        # tiers and no "dry run" line at all (surfaced 2026-11-28 by the
        # door tests after the hub got tailscale installed). A plan is a
        # plan either way — show the cascade, and say if it is redundant.
        if have tailscale; then
            say ""
            ok "tailscale is already installed: $(tailscale version 2>/dev/null | head -1)"
            say "  a real run changes nothing (idempotent) — the plan follows"
        fi
        say ""
        say "hivv — installing Tailscale (plan)"
        if ts_is_macos; then
            say "  os: macOS (Darwin) — the app route, no Homebrew"
        elif [ -r /etc/os-release ]; then
            # shellcheck disable=SC1091
            . /etc/os-release 2>/dev/null
            say "  os: $PRETTY_NAME  (id=$ID)"
        else
            say "  os: $(ts_os)"
        fi
        setup_priv
        say ""
        if ts_is_macos; then
            # macOS has no apt and no systemd, and the Linux tiers would
            # install ELF binaries here — show the route that belongs to it
            tier_macos || true
        else
            tier_official || true
            tier_apt || true
            tier_static || true
        fi
        say ""
        say "dry run — nothing was changed. Re-run without --dry-run to install."
        return 0
    fi

    if have tailscale; then
        # A launcher can outlive the reason it exists: an app installed by
        # an older copy of this script, or by hand, on an OS too old to
        # run it. Never report that as healthy.
        if ts_is_macos; then
            _oldapp="$(ts_apps_dir)/Tailscale.app"
            macos_app_supported "$_oldapp"
            if [ "$?" = 1 ]; then
                say ""
                fail "Tailscale needs macOS $(macos_app_min "$_oldapp") or later — this box is $(sw_vers -productVersion 2>/dev/null)"
                say "  the app on disk will not open here; remove it with:"
                say "      sudo rm -rf $_oldapp"
                return 1
            fi
        fi
        say ""
        ok "tailscale is already installed: $(tailscale version 2>/dev/null | head -1)"
        if have systemctl && systemctl is-active --quiet tailscaled 2>/dev/null; then
            ok "tailscaled is running: $(tailscale ip -4 2>/dev/null)"
        elif ts_is_macos; then
            # systemctl does not exist on macOS — naming it here is the
            # same dead-end this script exists to close, one surface over.
            _ip="$(tailscale ip -4 2>/dev/null)"
            if [ -n "$_ip" ]; then
                ok "tailscale is running: $_ip"
            elif [ -d "$(ts_apps_dir)/Tailscale.app" ]; then
                ok "the Tailscale app is installed — start it: open -a Tailscale"
            else
                warn "the Tailscale app is missing — run: hivv install tailscale"
            fi
        else
            warn "tailscaled is not running — start it with: sudo systemctl start tailscaled"
        fi
        say ""
        # Same four-step ladder as the CLI and install-hivv.sh: a finished
        # step must name what follows it, or the reader stops at the line
        # they just read (the gap this whole feature exists to close).
        if have tailscale && tailscale ip -4 >/dev/null 2>&1; then
            _next=4
        else
            _next=2
        fi
        say "  tailscale setup — four steps, in order:"
        if [ "$_next" -le 2 ]; then
            say "    1. hivv install tailscale"
            if ts_is_macos; then
                # On macOS the app must be OPENED and its system extension
                # approved before anything else can happen — no CLI can
                # approve an extension for you.
                say "  -> 2. open -a Tailscale             — then LOG IN (approve the extension)"
            else
                say "  -> 2. sudo tailscale up             — then OPEN the URL it prints"
            fi
            say "    3. tailscale ip -4               — expect a 100.x.x.x address"
            say "    4. hivv firewall --apply --mode tailscale"
        else
            say "    1. hivv install tailscale              done"
            if ts_is_macos; then
                say "    2. open -a Tailscale                   done"
            else
                say "    2. sudo tailscale up                   done"
            fi
            say "    3. tailscale ip -4                     done"
            say "  -> 4. hivv firewall --apply --mode tailscale"
        fi
        say ""
        if [ "$_next" -le 2 ]; then
            if ts_is_macos; then
                say "  next:  open -a Tailscale"
            else
                say "  next:  sudo tailscale up"
            fi
        else
            say "  next:  hivv firewall --apply --mode tailscale"
            say "  then:  hivv reach <this-bee>   (from ANOTHER machine)"
        fi
        return 0
    fi

    say ""
    say "hivv — installing Tailscale"
    if [ -r /etc/os-release ]; then
        # shellcheck disable=SC1091
        . /etc/os-release 2>/dev/null
        say "  os: $PRETTY_NAME  (id=$ID)"
    fi

    setup_priv
    if [ "$DRY" != 1 ] && [ "$PRIV" = none ]; then
        say ""
        fail "installing Tailscale needs root, and I must not prompt for a password here"
        say ""
        say "  run it yourself — sudo asks YOU:"
        say "      sudo sh $0"
        say ""
        say "  (if your sudo is passwordless I would have used it silently)"
        return 1
    fi

    # (--dry-run returns from its own block above — it must run BEFORE the
    # idempotent early-return, or its output depends on the host's state.)

    _done=0
    if ts_is_macos; then
        # macOS: no apt, no systemd — and the Linux tiers would leave an
        # unexecutable ELF binary on PATH and call it a success.
        if tier_macos; then _done=1; fi
    else
        if tier_official; then _done=1; fi
        if [ "$_done" = 0 ] && tier_apt; then _done=1; fi
        if [ "$_done" = 0 ] && tier_static; then _done=1; fi
    fi

    say ""
    if have tailscale; then
        ok "Tailscale installed"
        say ""
        say "  next:"
        if ts_is_macos; then
            say "      open -a Tailscale             — log in, approve the extension"
        else
            say "      sudo tailscale up              — log in (it prints a URL)"
        fi
        say "      hivv firewall --apply --mode tailscale"
        return 0
    fi
    if ts_is_macos && [ -x "$(ts_cli_path)" ]; then
        # installed, but this shell cannot see it — say WHICH line to add
        # instead of reporting a failure the user cannot act on
        _bindir="$(ts_cli_path)"
        _bindir="${_bindir%/*}"
        ok "Tailscale installed — but $_bindir is not on your PATH"
        say ""
        say "  add it to this shell:"
        say "      export PATH=\"$_bindir:\$PATH\""
        say ""
        say "  then:  open -a Tailscale   — log in, approve the extension"
        return 0
    fi
    if ts_is_macos; then
        fail "the macOS install failed"
        say ""
        if [ "$MACOS_UNSUPPORTED" = 1 ]; then
            say "  this macOS is too old for ANY Tailscale build:"
            say "      current releases need macOS 13.0 (Ventura) or later,"
            say "      and no App Store or .pkg fallback would run here either."
        else
            say "  the manual fallback — no admin, no Homebrew:"
            say "      open https://apps.apple.com/us/app/tailscale/id1475387142"
            say "  (the App Store variant's CLI lives inside the app:)"
            say "      /Applications/Tailscale.app/Contents/MacOS/Tailscale status"
        fi
        return 1
    fi
    fail "all three tiers failed"
    say ""
    say "  the manual fallback — static binaries:"
    say "      https://pkgs.tailscale.com/stable/#static"
    return 1
}

# Tests source this file for its functions; only a real invocation runs main.
if [ "$SOURCED" != 1 ]; then
    main "$@"
fi
