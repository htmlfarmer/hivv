#!/usr/bin/env pwsh
# scripts/setup-local.ps1 — clone-and-run setup for a SELF-HOSTED HIVV on Windows.
#
# Mirror of scripts/setup-local.sh for native Windows (PowerShell 5+).
# It installs the API dependencies, creates a local data directory, and starts
# the gateway in LOCAL-FIRST mode:
#
#   * NO PostgreSQL required
#   * NO internet required after the clone
#   * Local models on 8080/8090/11434/1234 are discovered automatically
#   * The public hive is contacted ONLY if you pass -JoinHive
#
# Usage:
#   .\scripts\setup-local.ps1
#   .\scripts\setup-local.ps1 -Check
#   .\scripts\setup-local.ps1 -JoinHive
#   .\scripts\setup-local.ps1 -Port 3011 -NoStart
#   .\scripts\setup-local.ps1 -NoAuto      # don't auto-install missing deps
#
# Missing dependencies (Node.js, Python) are installed automatically with
# winget/scoop/choco when possible. When they can't be, the exact command to
# type is printed.

[CmdletBinding()]
param(
    [int]$Port = 3011,
    [string]$DataDir = '',
    [switch]$JoinHive,
    [switch]$NoStart,
    [switch]$Check,
    [switch]$Quiet,
    [switch]$NoAuto
)

$ErrorActionPreference = 'Stop'
$RepoRoot = Split-Path -Parent (Split-Path -Parent $MyInvocation.MyCommand.Path)
$ApiDir = Join-Path $RepoRoot 'api'

function Write-Step($m) { if (-not $Quiet) { Write-Host "==> $m" -ForegroundColor Cyan } }
function Write-Ok($m)   { if (-not $Quiet) { Write-Host "  [ok] $m" -ForegroundColor Green } }
function Write-Warn($m) { if (-not $Quiet) { Write-Host "  [!] $m"  -ForegroundColor Yellow } }
function Write-Fail($m) { Write-Host "  [x] $m" -ForegroundColor Red }
function Write-Cmd($m)  { if (-not $Quiet) { Write-Host "    `$ $m" -ForegroundColor Cyan } }

# ── ask a numbered question, never hang ───────────────────────────────────
# The bash twin is d_ask_choice in scripts/lib/deps.sh — same contract:
# MENU to the host, INDEX back to the caller, and a piped/CI/-Check/-Quiet
# run takes the DEFAULT silently instead of waiting for a keyboard that is
# not there. Returns the 1-based index.
function Read-Choice {
    param([string]$Question, [string[]]$Options, [int]$Default = 1)
    if ($Check -or $Quiet) { return $Default }
    try { if ([Console]::IsInputRedirected) { return $Default } } catch { return $Default }
    Write-Host ""
    Write-Host "  $Question" -ForegroundColor White
    for ($i = 0; $i -lt $Options.Count; $i++) {
        Write-Host ("    {0}) {1}" -f ($i + 1), $Options[$i])
    }
    $a = ''
    try { $a = Read-Host ("  ? choice [{0}]" -f $Default) } catch { return $Default }
    if ([string]::IsNullOrWhiteSpace($a)) { return $Default }
    $n = 0
    if ([int]::TryParse($a.Trim(), [ref]$n) -and $n -ge 1 -and $n -le $Options.Count) { return $n }
    return $Default
}

function Test-IsElevated {
    try {
        $id = [Security.Principal.WindowsIdentity]::GetCurrent()
        return ([Security.Principal.WindowsPrincipal]$id).IsInRole(
            [Security.Principal.WindowsBuiltInRole]::Administrator)
    } catch { return $false }
}

# ── I4: a private (company) install never joins the public hive ──────────
# Same law as the bash scripts: HIVV_HIVE_JOIN=1 under strict is a
# STARTUP REFUSAL (privacy-mode L2), so refuse -JoinHive here instead of
# writing a config the gateway will reject. Detection honours BOTH D9
# spellings from the environment AND the env file the installer writes.
function Test-PrivateInstall {
    if ($env:HIVV_PRIVATE -match '^(1|true|yes|on)$') { return $true }
    if ($env:HIVV_EDITION -eq 'company') { return $true }
    $paths = @()
    if ($env:HIVV_DATA_DIR) { $paths += (Join-Path $env:HIVV_DATA_DIR 'hivv.env') }
    if ($env:USERPROFILE) {
        $paths += (Join-Path $env:USERPROFILE '.local\share\hivv\hivv.env')
        $paths += (Join-Path $env:USERPROFILE '.config\hivv\hivv.env')
    }
    $paths += 'C:\ProgramData\hivv\hivv.env'
    foreach ($p in $paths) {
        if ($p -and (Test-Path $p)) {
            $c = Get-Content $p -Raw -ErrorAction SilentlyContinue
            if ($c -and ($c -match '(?m)^HIVV_PRIVATE=(1|true|yes|on)' -or $c -match '(?m)^HIVV_EDITION=company')) {
                return $true
            }
        }
    }
    return $false
}
if ($JoinHive -and (Test-PrivateInstall)) {
    Write-Fail "-JoinHive contradicts this private install (HIVV_PRIVATE/HIVV_EDITION=company):"
    Write-Host "  a company instance never registers with the public hive" -ForegroundColor Yellow
    exit 2
}

# ── PATH refresh (winget writes to the registry, not the live session) ──
function Update-PathFromRegistry {
    $parts = @()
    foreach ($scope in @('Machine', 'User')) {
        try {
            $p = [Environment]::GetEnvironmentVariable('Path', $scope)
            if ($p) { $parts += $p }
        } catch { }
    }
    if ($parts.Count -gt 0) {
        $env:Path = ($parts -join ';') + ';' + $env:Path
    }
}

# ── package manager detection ──────────────────────────────────────────
function Get-PackageManager {
    foreach ($m in @('winget', 'scoop', 'choco')) {
        if (Get-Command $m -ErrorAction SilentlyContinue) { return $m }
    }
    return $null
}

# ── Node.js installer ──────────────────────────────────────────────────
function Install-Node {
    $pm = Get-PackageManager
    if (-not $pm) {
        Write-Host "  [x] no package manager found (winget/scoop/choco)" -ForegroundColor Red
        Write-Host ''
        Write-Host '  Install Node.js 18+ with one of these, then re-run:' -ForegroundColor Yellow
        Write-Cmd 'winget install OpenJS.NodeJS.LTS'
        Write-Cmd '# or: scoop install nodejs'
        Write-Cmd '# or: choco install nodejs-lts'
        Write-Host ''
        return $false
    }

    Write-Host "  -> installing Node.js with $pm (this can take a minute)..." -ForegroundColor DarkCyan
    switch ($pm) {
        'winget' {
            & winget install --silent --accept-source-agreements --accept-package-agreements `
                --id OpenJS.NodeJS.LTS 2>&1 | Out-Null
        }
        'scoop' { & scoop install nodejs 2>&1 | Out-Null }
        'choco'  { & choco install nodejs-lts -y 2>&1 | Out-Null }
    }
    Update-PathFromRegistry

    # winget may install to a path the session didn't know about yet
    $candidates = @(
        "$env:ProgramFiles\nodejs\node.exe",
        "${env:ProgramFiles(x86)}\nodejs\node.exe",
        "$env:LOCALAPPDATA\Programs\nodejs\node.exe",
        (Join-Path $env:LOCALAPPDATA 'Microsoft\WinGet\Links\node.exe')
    )
    foreach ($c in $candidates) {
        if ($c -and (Test-Path $c)) {
            $env:Path = (Split-Path $c) + ';' + $env:Path
            break
        }
    }
    return [bool](Get-Command node -ErrorAction SilentlyContinue)
}

# ── Python installer ───────────────────────────────────────────────────
function Install-Python {
    $pm = Get-PackageManager
    if (-not $pm) {
        Write-Warn 'python not found — the hive CLI will not run (the API still will)'
        Write-Host '  Install Python 3.8+ (optional) with one of these:' -ForegroundColor Yellow
        Write-Cmd 'winget install Python.Python.3.12'
        Write-Cmd '# or: scoop install python'
        Write-Cmd '# or: choco install python'
        return $false
    }
    Write-Host '  -> installing Python...' -ForegroundColor DarkCyan
    switch ($pm) {
        'winget' {
            & winget install --silent --accept-source-agreements --accept-package-agreements `
                --id Python.Python.3.12 2>&1 | Out-Null
        }
        'scoop' { & scoop install python 2>&1 | Out-Null }
        'choco'  { & choco install python -y 2>&1 | Out-Null }
    }
    Update-PathFromRegistry
    return [bool](Get-Command python -ErrorAction SilentlyContinue)
}

if (-not $Quiet) {
    Write-Host ''
    Write-Host '  HIVE — a distributed AI network (at home and around the world)' -ForegroundColor DarkYellow
    Write-Host ''
}

# ── 1. platform ──────────────────────────────────────────────────────────
Write-Step "Checking platform"
Write-Ok "$([System.Environment]::OSVersion.VersionString) / $env:PROCESSOR_ARCHITECTURE"

# ── 2. node ──────────────────────────────────────────────────────────────
Write-Step "Checking Node.js"
$nodeCmd = Get-Command node -ErrorAction SilentlyContinue
if ($nodeCmd) {
    $nodeVersion = (node --version).TrimStart('v')
    $nodeMajor = [int]($nodeVersion.Split('.')[0])
    if ($nodeMajor -lt 18) {
        Write-Warn "node $nodeVersion is too old — HIVV needs node 18+"
        $nodeCmd = $null
    }
}
if (-not $nodeCmd) {
    if ($NoAuto) {
        Write-Fail 'node not found — install Node.js 18+ then re-run'
        Write-Host ''
        Write-Host '  Install Node.js 18+ with one of these, then re-run:' -ForegroundColor Yellow
        Write-Cmd 'winget install OpenJS.NodeJS.LTS'
        Write-Cmd '# or: scoop install nodejs'
        Write-Cmd '# or: choco install nodejs-lts'
        Write-Host ''
        exit 1
    }
    if (Install-Node) {
        Write-Ok "node $((node --version).TrimStart('v')) installed"
    } else {
        Write-Fail 'could not install Node.js automatically'
        Write-Host ''
        Write-Host '  Install Node.js 18+ with one of these, then re-run:' -ForegroundColor Yellow
        Write-Cmd 'winget install OpenJS.NodeJS.LTS'
        Write-Cmd '# or: scoop install nodejs'
        Write-Cmd '# or: choco install nodejs-lts'
        Write-Host ''
        exit 1
    }
} else {
    Write-Ok "node $((node --version).TrimStart('v'))"
}

if (-not (Get-Command npm -ErrorAction SilentlyContinue)) {
    Write-Fail 'npm not found — it ships with Node.js'
    exit 1
}
Write-Ok "npm $(npm --version)"

# ── 3. python (for the CLI) ─────────────────────────────────────────────
Write-Step "Checking Python"
$py = Get-Command python -ErrorAction SilentlyContinue
if (-not $py) { $py = Get-Command py -ErrorAction SilentlyContinue }
if ($py) {
    Write-Ok "python found ($($py.Source))"
} elseif (-not $NoAuto -and (Install-Python)) {
    Write-Ok 'python installed'
} else {
    Write-Warn 'python not found — the hive CLI will not run (the API still will)'
    Write-Host '  Install Python 3.8+ (optional) with: winget install Python.Python.3.12' -ForegroundColor DarkGray
}

# ── 4. local model servers ──────────────────────────────────────────────
Write-Step "Probing for local model servers"
$found = $false
foreach ($p in @(8080, 8081, 8082, 8090, 11434, 1234, 5000, 8000)) {
    try {
        $r = Invoke-WebRequest -Uri "http://127.0.0.1:$p/v1/models" -TimeoutSec 1 -UseBasicParsing
        if ($r.StatusCode -eq 200) { Write-Ok "model server on 127.0.0.1:$p"; $found = $true }
    } catch { }
}
if (-not $found) {
    Write-Warn "no local model server found"
    # The OFFER is gated on -not $Check, the same way setup-local.sh gates
    # on CHECK_ONLY: -Check validates and changes nothing, so it must not
    # even raise the question. (Read-Choice would take the default anyway —
    # this keeps the output identical to the bash twin.)
    if (-not $Check) {
    Write-Host ""
    Write-Host "  A local model is what makes this machine useful to the hive." -ForegroundColor White
    Write-Host "  It stays on your computer — open weights, no big-tech, no API bill."
    # Offer the install (skipped by -Check: nothing may change). The scope
    # wording is Windows-honest: shared files YES, auto-start at boot NO —
    # there is no service manager here, so the option does not promise one.
    $LlmChoice = Read-Choice 'Install a local AI model?' @(
        'Yes - install llama.cpp + a recommended open model (best fit for this CPU, ~1-2GB)'
        'Yes - install Ollama instead (simpler, one session at a time)'
        "No - I'll add a cloud API key later (no local model)"
    ) 3
    if ($LlmChoice -eq 1 -or $LlmChoice -eq 2) {
        $LlmScope = Read-Choice 'Where should the model live?' @(
            'Just for me - files in your home, starts when you run hivv start llm'
            'System-wide - ONE shared copy for every user in ProgramData (needs admin)'
        ) 1
        # --scope is passed as SEPARATE tokens. A single '--scope user'
        # string would reach argparse as one argv and be rejected; an array
        # risks PowerShell binding it as one object. Bare tokens are exact.
        $ScopeLabel = 'user'
        if ($LlmScope -eq 2) {
            $ScopeLabel = 'system'
            if (-not (Test-IsElevated)) {
                Write-Warn 'System-wide needs an elevated shell - installing for you only'
                $ScopeLabel = 'user'
            }
        }
        Write-Host ""
        # NOTE the name: PowerShell variables are case-insensitive, so a
        # local $Py would silently overwrite the $py resolved back in step 3.
        $LlmPy = Get-Command python -ErrorAction SilentlyContinue
        if (-not $LlmPy) { $LlmPy = Get-Command py -ErrorAction SilentlyContinue }
        $CliScript = Join-Path $RepoRoot 'public_html\hivv-cli.py'
        if ($LlmChoice -eq 1) {
            Write-Step "Installing llama.cpp + a recommended model..."
            if ($LlmPy) {
                & $LlmPy.Source $CliScript llm setup --yes --scope $ScopeLabel
                if ($LASTEXITCODE -eq 0) { Write-Ok "Local model installed (--scope $ScopeLabel)" }
                else { Write-Warn "llama.cpp setup did not finish - retry with: hivv llm setup --scope $ScopeLabel" }
            } else {
                Write-Warn 'python not found — the local model CLI needs it:'
                Write-Cmd 'winget install Python.Python.3.12'
                Write-Cmd 'hivv llm setup'
            }
        } else {
            Write-Step "Installing Ollama..."
            if (Get-Command winget -ErrorAction SilentlyContinue) {
                winget install --id Ollama.Ollama -e --accept-source-agreements --accept-package-agreements
            } elseif (Get-Command choco -ErrorAction SilentlyContinue) {
                choco install ollama -y
            } else {
                Write-Warn 'no package manager found - install Ollama from https://ollama.com/download'
            }
            if (Get-Command ollama -ErrorAction SilentlyContinue) { Write-Ok 'Ollama installed' }
            else { Write-Warn 'Ollama install did not finish - retry from https://ollama.com/download' }
        }
    } else {
        Write-Host "  Skipped — you can add one any time:"
        Write-Cmd 'hivv llm setup'
        Write-Cmd 'hivv add openai <your-key>'
    }
    Write-Host ""
    }
}

# ── 5. data directory ───────────────────────────────────────────────────
if (-not $DataDir) {
    $base = $env:LOCALAPPDATA
    if (-not $base) { $base = Join-Path $HOME 'AppData\Local' }
    $DataDir = Join-Path $base 'hivv'
}
Write-Step "Preparing local data directory"
foreach ($sub in @('', 'keys', 'logs')) {
    $p = if ($sub) { Join-Path $DataDir $sub } else { $DataDir }
    New-Item -ItemType Directory -Force -Path $p | Out-Null
}
Write-Ok $DataDir

# ── 6. dependencies ──────────────────────────────────────────────────────
Write-Step "Installing API dependencies"
Push-Location $ApiDir
try {
    if (Test-Path 'package-lock.json') {
        npm ci --silent --no-audit --no-fund 2>$null
        if ($LASTEXITCODE -ne 0) { npm install --silent --no-audit --no-fund }
    } else {
        npm install --silent --no-audit --no-fund
    }
} finally {
    Pop-Location
}
if (Test-Path (Join-Path $ApiDir 'node_modules')) {
    Write-Ok "node_modules ready"
} else {
    Write-Fail "npm install failed"
    exit 1
}

# ── 7. environment file ──────────────────────────────────────────────────
$EnvFile = Join-Path $DataDir 'hivv.env'
Write-Step "Writing environment"
if (Test-Path $EnvFile) {
    Write-Ok "$EnvFile (kept — your settings are preserved)"
} else {
    $secret = node -e 'console.log(require("crypto").randomBytes(32).toString("hex"))'
    $lines = @(
        '# HIVV local-first environment (generated locally)',
        'HIVV_MODE=local',
        'HIVV_DB_REQUIRED=0',
        "HIVV_DATA_DIR=$DataDir",
        "HIVV_PORT=$Port",
        "HIVV_HIVE_JOIN=$(if ($JoinHive) { '1' } else { '0' })",
        'HIVV_HIVE_URL=https://hivv.org',
        "HIVV_SESSION_SECRET=$secret",
        'NODE_ENV=production'
    )
    Set-Content -Path $EnvFile -Value ($lines -join "`n") -Encoding UTF8
    Write-Ok "$EnvFile (created)"
}

if ($Check) {
    Write-Step "Check complete — nothing was started"
    exit 0
}

# ── 8. start ─────────────────────────────────────────────────────────────
if ($NoStart) {
    Write-Step "Setup complete (not started)"
    Write-Host "  start it with: `$env:HIVV_DATA_DIR='$DataDir'; `$env:HIVV_PORT=$Port; node api\server.js"
    exit 0
}

Write-Step "Starting the local gateway"
$Log = Join-Path $DataDir 'logs\hivv-local.log'
Push-Location $ApiDir
try {
    $env:HIVV_MODE = 'local'
    $env:HIVV_DB_REQUIRED = '0'
    $env:HIVV_DATA_DIR = $DataDir
    $env:HIVV_PORT = "$Port"
    $env:HIVV_HIVE_JOIN = if ($JoinHive) { '1' } else { '0' }
    $env:NODE_ENV = 'production'
    $proc = Start-Process -FilePath 'node' -ArgumentList 'server.js' `
        -WorkingDirectory $ApiDir -RedirectStandardOutput $Log `
        -RedirectStandardError (Join-Path $DataDir 'logs\hivv-local.err.log') `
        -PassThru -WindowStyle Hidden
    Set-Content -Path (Join-Path $DataDir 'hivv.pid') -Value $proc.Id
} finally {
    Pop-Location
}

Start-Sleep -Seconds 3
try {
    $h = Invoke-WebRequest -Uri "http://127.0.0.1:$Port/api/health" -TimeoutSec 5 -UseBasicParsing
    if ($h.StatusCode -eq 200) {
        Write-Ok "gateway is healthy on http://127.0.0.1:$Port"
        Write-Host "  health : http://127.0.0.1:$Port/api/health"
        Write-Host "  partner: http://127.0.0.1:$Port/api/partner/manifest"
        Write-Host "  openai : http://127.0.0.1:$Port/v1"
        Write-Host "  logs   : $Log"
        Write-Host "  stop   : Stop-Process -Id $($proc.Id)"
    }
} catch {
    Write-Fail "gateway did not come up — see $Log"
    if (Test-Path $Log) { Get-Content $Log -Tail 20 }
    exit 1
}

# ── 9. put the `hivv` COMMAND on PATH ─────────────────────────────────────
# A clone holds a working CLI, but NOT on PATH — `hivv chat` said "command
# not found" right after a successful setup, while the next lines told the
# user to run `hivv chat`. Install the standard layout:
#     %USERPROFILE%\.local\bin\hivv.cmd          ← wrapper
#     %USERPROFILE%\.local\lib\hivv\hivv-cli.py  ← client
# In that layout `hivv update` updates the INSTALLED copy instead of
# overwriting the source tree it was run from.
Write-Step "Installing the hivv command"
# ── install SCOPE — ASK, don't decide (the same law as setup.sh) ──────────
# Just-for-me needs no elevation and touches nothing outside your profile;
# system-wide puts the command in Program Files and on the MACHINE path so
# every account gets `hivv`. A piped/-Check/-Quiet run takes the default.
$CliPrefix = Join-Path $env:USERPROFILE '.local'
$CliScope  = 'user'
$ScopeChoice = Read-Choice 'Where should HIVV be installed?' @(
    'Just for me (recommended to start) - lives in %USERPROFILE%\.local, no password, nothing to undo'
    'System-wide (for everyone) - lives in Program Files, every user gets hivv (needs admin)'
) 1
if ($ScopeChoice -eq 2) {
    if (Test-IsElevated) {
        $CliScope = 'system'
        $CliPrefix = Join-Path $env:ProgramFiles 'hivv'
        Write-Ok 'Install scope: system-wide (all users on this machine)'
    } else {
        Write-Warn 'System-wide needs an elevated shell - installing for you only'
    }
} else {
    Write-Ok "Install scope: just for you ($env:USERPROFILE)"
}
$CliBin    = Join-Path $CliPrefix 'bin'
$CliLib    = Join-Path $CliPrefix 'lib\hivv'
try {
    New-Item -ItemType Directory -Force -Path $CliBin, $CliLib | Out-Null
    $CliTarget = Join-Path $CliLib 'hivv-cli.py'
    # NEVER write through a link: Copy-Item to a linked path follows it, so
    # installing would overwrite whatever the link points at. A link is the
    # user's explicit choice (`hivv link`) — keep it, install the rest.
    if (Test-Path -PathType Link $CliTarget) {
        Write-Warn "kept existing link: $CliTarget -> $((Get-Item $CliTarget).Target)"
    } else {
        Copy-Item (Join-Path $RepoRoot 'public_html\hivv-cli.py') $CliTarget -Force
    }
    Copy-Item (Join-Path $RepoRoot 'public_html\hivv.cmd')   (Join-Path $CliBin  'hivv.cmd')    -Force
    Write-Ok "hivv installed -> $CliBin\hivv.cmd"

    # Make the bin dir reachable in FUTURE shells (registry PATH).
    # USER scope writes the per-user PATH; SYSTEM scope writes the MACHINE
    # path — the whole point of system-wide is that OTHER accounts resolve
    # `hivv` too, and a User-scope entry would only ever reach you.
    $pathScope = if ($CliScope -eq 'system') { 'Machine' } else { 'User' }
    $regPath = [Environment]::GetEnvironmentVariable('Path', $pathScope)
    if (-not $regPath) { $regPath = '' }
    if ($regPath -notlike "*$CliBin*") {
        [Environment]::SetEnvironmentVariable('Path', ($regPath.TrimEnd(';') + ';' + $CliBin), $pathScope)
        Write-Ok "Added $CliBin to your PATH ($pathScope scope, new terminals)"
    }
    if ($env:Path -notlike "*$CliBin*") { $env:Path = $env:Path + ';' + $CliBin }
    if (Get-Command hivv.cmd -ErrorAction SilentlyContinue) {
        Write-Ok "'hivv' resolves -> $CliBin\hivv.cmd"
    } else {
        Write-Warn "'hivv' is not on PATH in this shell - open a new terminal, or run:"
        Write-Cmd "`$env:Path = `$env:Path + ';$CliBin'"
    }
} catch {
    Write-Warn "could not install the hivv command - you can still run it from the clone:"
    Write-Cmd "python `"$RepoRoot\public_html\hivv-cli.py`" chat `"hello`""
}

# ── 10. local tool server — this box's tools, for its chats AND the hive ────
# Default YES: a box without its tool server answers "what time is it?" from
# memory alone, and "hivv tools on" is what lets OTHERS use this box's tools
# (a relayed ask runs them here). ASKed, not decided — the same law as the
# scope / LLM / hive questions. Read-Choice takes its default silently when
# piped, so an unattended install still ends up with tools ON.
if (-not $Check) {
    $hivvCmd = Get-Command hivv.cmd -ErrorAction SilentlyContinue
    if (-not $hivvCmd) { $hivvCmd = Get-Command hivv -ErrorAction SilentlyContinue }
    if ($hivvCmd) {
        Write-Host ""
        Write-Host "  Local tool server?" -ForegroundColor White
        Write-Host "    Serves the clock, calculator, timezones and more - to your"
        Write-Host "    chats on this box, and (when the hive is on) to other bees."
        $c = Read-Choice "Enable it now? (hivv tools on)" @("Yes - start it now", "No - skip (enable later: hivv tools on)") 1
        if ($c -eq 1) {
            try {
                & $hivvCmd.Source tools on
                if ($LASTEXITCODE -eq 0) { Write-Ok "tool server on - check it: hivv tools status" }
                else { Write-Warn "could not start it - try later: hivv tools on" }
            } catch {
                Write-Warn "could not start it - try later: hivv tools on"
            }
        } else {
            Write-Ok "skipped - enable any time: hivv tools on"
        }
    }
}
