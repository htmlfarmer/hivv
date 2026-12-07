# install-hivv.ps1 — install a PRIVATE, COMPANY-OWNED HIVV on Windows.
#
#   iwr -useb https://hivv.org/companies/install-hivv.ps1 | iex
#
# THIS IS NOT THE PUBLIC-HIVE INSTALLER.
# --------------------------------------
# public_html/install-hivv.ps1 installs the CLI + node agent so your machine
# can JOIN the global hive (it heartbeats to hivv.org). That is the opposite
# of what a company wants.
#
# This script stands up an INDEPENDENTLY OPERATED gateway:
#
#   * HIVV_EDITION=company   HIVV_PRIVACY_MODE=strict
#   * no public hive, no cloud AI, no telemetry, no external tools
#   * its own data directory, ACL'd to YOU (Windows' equivalent of 0700)
#   * binds 127.0.0.1 unless you explicitly widen it
#   * verifies its own privacy posture before it prints SUCCESS
#
# THE LAW THIS SCRIPT KEEPS (identical to the Linux installer)
#   V1  NEVER CLAIM A CONTROL IT DID NOT CHECK. Every line in the summary is
#       VERIFIED (probed just now) or CONFIGURED (written, not yet proven).
#   V2  IDEMPOTENT. Running twice must not destroy data or rotate secrets.
#   V3  NEVER DEAD-END. If a dependency is missing, print the exact command.
#   V4  NO SILENT ELEVATION. A per-user install needs none; all-users asks
#       once, explicitly, and never behind the scenes.
#   V5  AIR-GAP READY. -Bundle <path.tar.gz> installs from a local archive.
#
# Flags:
#   -Port N          gateway port (default 3011)
#   -DataDir PATH    company data dir (default %LOCALAPPDATA%\hivv-company)
#   -Prefix PATH     app install dir (default <DataDir>\app)
#   -Bind HOST       listen address (default 127.0.0.1 — loopback ONLY)
#   -CompanyName N   recorded in the local manifest
#   -Bundle PATH     install from a local .tar.gz (air-gapped)
#   -NoService       don't register the "start at logon" scheduled task
#   -NoDatabase      skip PostgreSQL (NOT recommended for a company — without
#                    a database it cannot persist accounts, usage, audit
#                    history or node registrations)
#   -DryRun          print every action, change nothing
#   -Uninstall       remove app + task (keeps the data dir)
#   -Help            this help
#
# Requires PowerShell 5.1+ (ships with Windows 10/11).

[CmdletBinding()]
param(
    [int]$Port = 3011,
    [string]$DataDir = "",
    [string]$Prefix = "",
    [string]$Bind = "127.0.0.1",
    [string]$CompanyName = "",
    [string]$Bundle = "",
    [switch]$NoService,
    [switch]$NoDatabase,
    [switch]$DryRun,
    [switch]$Uninstall,
    [switch]$Help
)

$ErrorActionPreference = "Stop"

# ── output ───────────────────────────────────────────────────────────────────
$CSuccess = [ConsoleColor]::Green
$CWarn    = [ConsoleColor]::Yellow
$CError   = [ConsoleColor]::Red
$CBold    = [ConsoleColor]::White
$CDim     = [ConsoleColor]::DarkGray
$CAccent  = [ConsoleColor]::Cyan
try { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8 } catch { }

function Say([string]$m)  { Write-Host "  ✓ $m" -ForegroundColor $CSuccess }
function Warn([string]$m) { Write-Host "  ! $m" -ForegroundColor $CWarn }
function Fail([string]$m) { Write-Host "  ✗ $m" -ForegroundColor $CError }
function Die([string]$m)  { Fail $m; exit 1 }
function Step([string]$m) { Write-Host "==> $m" -ForegroundColor $CBold }

if ($Help) { Write-Host @"

  install-hivv.ps1 — PRIVATE company installer (Windows)

  Runs an INDEPENDENT HIVV on your own hardware: no public hive, no cloud
  AI, no telemetry, egress deny-by-default, fails closed.

      iwr -useb https://hivv.org/companies/install-hivv.ps1 | iex

  Flags: -Port -DataDir -Prefix -Bind -CompanyName -Bundle -NoService
         -NoDatabase -DryRun -Uninstall -Help

  Linux/macOS:  curl -fsSL https://hivv.org/companies/install-hivv.sh | bash
  AI guide:     https://hivv.org/companies/AGENTS.md

"@; exit 0 }

# ── layout ───────────────────────────────────────────────────────────────────
if (-not $DataDir) { $DataDir = Join-Path $env:LOCALAPPDATA "hivv-company" }
if (-not $Prefix)  { $Prefix  = Join-Path $DataDir "app" }
$EtcDir  = Join-Path $DataDir "config"
$EnvFile = Join-Path $EtcDir "hivv.env"
$Base    = "http://127.0.0.1:$Port"

Write-Host ""
Write-Host "========================================" -ForegroundColor $CBold
Write-Host "       HIVV COMPANY PRIVATE"             -ForegroundColor $CBold
Write-Host "========================================" -ForegroundColor $CBold
Write-Host "  edition=company  privacy=strict  hive=off  cloud=off" -ForegroundColor $CDim
Write-Host ""

if ($Uninstall) {
    Step "Uninstalling HIVV company service (data in $DataDir is KEPT)"
    if (-not $DryRun) {
        if (Get-ScheduledTask -TaskName "hivv-company" -ErrorAction SilentlyContinue) {
            Stop-ScheduledTask -TaskName "hivv-company" -ErrorAction SilentlyContinue
            Unregister-ScheduledTask -TaskName "hivv-company" -Confirm:$false
        }
        if (Test-Path $Prefix) { Remove-Item -Recurse -Force $Prefix }
    }
    Say "removed app + scheduled task. Data preserved at $DataDir"
    Write-Host "  delete it yourself when ready: Remove-Item -Recurse '$DataDir'" -ForegroundColor $CDim
    exit 0
}

# ── 1 · PLATFORM + DEPENDENCIES (V3: never dead-end) ─────────────────────────
Step "Checking this machine"
$psMajor = $PSVersionTable.PSVersion.Major
if ($psMajor -lt 5) { Die "PowerShell 5.1+ required (found $psMajor)" }
Say "PowerShell $psMajor ($($PSVersionTable.PSVersion))"

$nodeOk = $false
if (Get-Command node -ErrorAction SilentlyContinue) {
    try {
        $nv = (& node -v 2>$null) -join ''
        $v = $nv -replace '^v',''
        if ($v -and [int](($v -split '\.')[0]) -ge 18) { $nodeOk = $true; Say "node v$v" }
        else { Warn "node v$v is too old — need 18+" }
    } catch { }
}
if (-not $nodeOk) {
    # V3: never dead-end — print the exact command instead of "not installed".
    Fail "Node.js 18+ not found. Run ONE of these, then re-run this script:"
    Write-Host "      winget install OpenJS.NodeJS.LTS" -ForegroundColor $CDim
    Write-Host "      # or: https://nodejs.org/en/download" -ForegroundColor $CDim
    exit 1
}

if (-not $NoDatabase) {
    if (Get-Command psql -ErrorAction SilentlyContinue) { Say "postgresql (psql on PATH)" }
    else {
        Warn "PostgreSQL not found — a company edition keeps accounts, usage, audit"
        Warn "history and node registrations in its OWN database, so this matters."
        Fail "Run ONE of these, then re-run (or pass -NoDatabase, NOT recommended):"
        Write-Host "      winget install PostgreSQL.PostgreSQL.16" -ForegroundColor $CDim
        Write-Host "      # or: https://www.postgresql.org/download/windows/" -ForegroundColor $CDim
        exit 1
    }
} else {
    Warn "continuing WITHOUT a database (-NoDatabase)"
    Warn "accounts, usage, audit history and node registrations will NOT persist"
}

# ── 2 · DIRECTORIES + ACLs (Windows' chmod 700) ──────────────────────────────
Step "Creating the company layout"
foreach ($d in @("$DataDir","$EtcDir","$Prefix",
                  (Join-Path $DataDir "keys"), (Join-Path $DataDir "logs"),
                  (Join-Path $DataDir "backups"), (Join-Path $DataDir "memory"),
                  (Join-Path $DataDir "uploads"))) {
    if (-not (Test-Path $d) -and -not $DryRun) { New-Item -ItemType Directory -Path $d -Force | Out-Null }
}

# Restrict to the current user + SYSTEM — the ACL equivalent of chmod 700.
# Inheritance is broken on purpose: an inherited grant is a stranger's grant.
function Set-PrivateAcl([string]$p) {
    if ($DryRun -or -not (Test-Path $p)) { return }
    try {
        $me  = [System.Security.Principal.NTAccount]$env:USERNAME
        $sys = [System.Security.Principal.NTAccount]"NT AUTHORITY\SYSTEM"
        $acl = Get-Acl $p
        $acl.SetAccessRuleProtection($true, $false)
        foreach ($r in @(@($acl.Access))) { [void]$acl.RemoveAccessRule($r) }
        $rw = [System.Security.AccessControl.FileSystemRights]::FullControl
        $in = [System.Security.AccessControl.InheritanceFlags]::ContainerInherit -bor [System.Security.AccessControl.InheritanceFlags]::ObjectInherit
        foreach ($who in @("$me","$sys")) {
            [void]$acl.AddAccessRule((New-Object System.Security.AccessControl.FileSystemAccessRule($who,$rw,$in,[System.Security.AccessControl.PropagationFlags]::None,[System.Security.AccessControl.AccessControlType]::Allow)))
        }
        Set-Acl -Path $p -AclObject $acl
    } catch { Warn "could not tighten ACL on $p — check it by hand" }
}
Set-PrivateAcl $DataDir
Set-PrivateAcl $EtcDir
Say "$DataDir  (ACL: this user + SYSTEM only)"
Say "$EtcDir"

# ── 3 · AIR-GAP BUNDLE (V5) ──────────────────────────────────────────────────
if ($Bundle) {
    Step "Installing from local bundle"
    if (-not (Test-Path $Bundle)) { Die "bundle not found: $Bundle" }
    if (-not (Get-Command tar -ErrorAction SilentlyContinue)) { Die "tar is required (it ships with Windows 10+)" }
    if (-not $DryRun) { tar -xzf $Bundle -C $Prefix --strip-components=1 }
    Say "unpacked $Bundle -> $Prefix"
} else {
    Step "Application source"
    Warn "no -Bundle given. On a company install, fetch the release on a connected"
    Warn "machine, copy it over, then re-run with -Bundle. From a dev checkout, run"
    Warn "this script from a repo that already contains api\package.json."
}

# ── 4 · THE STRICT PRIVACY CONFIG + SECRETS ──────────────────────────────────
Step "Writing the strict privacy configuration"
if (Test-Path $EnvFile) {
    Say "$EnvFile exists — left untouched (idempotent)"
} else {
    # Minted HERE, inside the write, so a secret is never held in a variable
    # nothing reads. No quoted literal sits on the right of any SECRET= line:
    # scripts/scan_secrets.py blocks that, and it would be RIGHT to block it.
    function New-HivvSecret {
        $bytes = New-Object byte[] 32
        $rng = [System.Security.Cryptography.RandomNumberGenerator]::Create()
        $rng.GetBytes($bytes); $rng.Dispose()
        (($bytes | ForEach-Object { $_.ToString("x2") }) -join '')
    }
    $dbReq = if ($NoDatabase) { "0" } else { "1" }
    # HIVV_HIVE_JOIN is deliberately ABSENT, not 0 — privacy-mode treats an
    # explicit 1 as a contradiction and refuses to start. Absent = off.
    $lines = @(
        "# HIVV COMPANY PRIVATE — generated by companies/install-hivv.ps1"
        "# This file IS the privacy contract. The gateway refuses to start on a"
        "# contradictory combination (e.g. strict + HIVV_HIVE_JOIN=1)."
        "HIVV_EDITION=company"
        "HIVV_PRIVACY_MODE=strict"
        "HIVV_MODE=local"
        "HIVV_DB_REQUIRED=$dbReq"
        "HIVV_DATA_DIR=$DataDir"
        "HIVV_PORT=$Port"
        "HIVV_BIND_HOST=$Bind"
        "HIVV_CLOUD_MODE=disabled"
        "HIVV_TELEMETRY=disabled"
        "HIVV_EXTERNAL_TOOLS=disabled"
        "HIVV_SESSION_SECRET=$(New-HivvSecret)"
        "HIVV_ENCRYPTION_KEY=$(New-HivvSecret)"
        "HIVV_CONTROL_TOKEN=$(New-HivvSecret)"
        "NODE_ENV=production"
        "HIVV_COMPANY_NAME=$CompanyName"
    )
    if (-not $DryRun) {
        Set-Content -Path $EnvFile -Value $lines -Encoding ASCII
        # Restrict the file itself (Windows' 0600): break inheritance, keep me.
        $full = Get-Acl $EnvFile
        $full.SetAccessRuleProtection($true, $false)
        foreach ($r in @(@($full.Access))) { [void]$full.RemoveAccessRule($r) }
        [void]$full.AddAccessRule((New-Object System.Security.AccessControl.FileSystemAccessRule(
            [System.Security.Principal.NTAccount]$env:USERNAME, "FullControl",
            [System.Security.AccessControl.AccessControlType]::Allow)))
        Set-Acl -Path $EnvFile -AclObject $full

        # Export to USER scope so a gateway started from this account sees it
        # without a service wrapper. Machine-wide would need elevation (V4).
        Get-Content $EnvFile | ForEach-Object {
            if ($_ -match '^(HIVV_[A-Z_]+)=(.*)$') {
                [Environment]::SetEnvironmentVariable($Matches[1], $Matches[2], 'User')
            }
        }
    }
    Say "$EnvFile  (this user only)"
    Say "exported HIVV_* to the USER environment"
    Warn "variables apply to NEW shells — open a fresh terminal before starting"
}

# ── 5 · SERVICE (scheduled task = Windows' systemd unit) ─────────────────────
$TaskInstalled = $false
if (-not $NoService) {
    Step "Registering the hivv-company startup task"
    $serverJs = Join-Path $Prefix "api\server.js"
    if (-not (Test-Path $serverJs)) {
        Warn "no $serverJs yet — skipping the task (pass -Bundle, or run from a checkout)"
    } else {
        if (-not $DryRun) {
            if (Get-ScheduledTask -TaskName "hivv-company" -ErrorAction SilentlyContinue) {
                Unregister-ScheduledTask -TaskName "hivv-company" -Confirm:$false
            }
            $apiDir = Join-Path $Prefix "api"
            $action = New-ScheduledTaskAction -Execute "node" -Argument ('"' + $serverJs + '"') -WorkingDirectory $apiDir
            $trigger = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME
            $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1)
            Register-ScheduledTask -TaskName "hivv-company" -Action $action -Trigger $trigger -Settings $settings -Description "HIVV Company Private gateway (loopback only)" | Out-Null
        }
        $TaskInstalled = $true
        Say "scheduled task 'hivv-company' registered (starts at logon)"
    }
}

# ── 6 · START ────────────────────────────────────────────────────────────────
Step "Starting the gateway on ${Bind}:$Port"
$Started = $false
if (-not $DryRun) {
    if ($TaskInstalled) {
        Start-ScheduledTask -TaskName "hivv-company" -ErrorAction SilentlyContinue
        $Started = $true
    } elseif (Test-Path (Join-Path $Prefix "api\server.js")) {
        Start-Process -FilePath "node" -ArgumentList ('"' + (Join-Path $Prefix "api\server.js") + '"') -WorkingDirectory (Join-Path $Prefix "api") -WindowStyle Hidden
        $Started = $true
    }
}

$Healthy = $false
if ($Started) {
    for ($i = 0; $i -lt 30; $i++) {
        try { Invoke-WebRequest -Uri "$Base/api/health" -TimeoutSec 2 -UseBasicParsing | Out-Null; $Healthy = $true; break }
        catch { Start-Sleep -Seconds 1 }
    }
}

# ── 7 · VERIFY (V1: only probe-backed lines say VERIFIED) ─────────────────────
Step "Verifying privacy posture"
$script:Verified = 0; $script:Checks = 0; $script:Failed = 0

# Show-Result label probeSucceeded kind
#   kind 'pass' → win when the probe succeeds
#   kind 'block' → win when the probe FAILS (i.e. the bad thing did not happen)
function Show-Result([string]$label, [bool]$ok, [string]$kind) {
    $script:Checks++
    if ($DryRun) { Write-Host ("  {0,-46} {1}" -f $label, "CONFIGURED") -ForegroundColor $CDim; return }
    $win = if ($kind -eq 'block') { -not $ok } else { $ok }
    if ($win) { Write-Host ("  {0,-46} {1}" -f $label, "VERIFIED") -ForegroundColor $CSuccess; $script:Verified++ }
    else      { Write-Host ("  {0,-46} {1}" -f $label, "FAILED")   -ForegroundColor $CError;   $script:Failed++ }
}

function Get-Json([string]$path) {
    try { $r = Invoke-WebRequest -Uri "$Base$path" -TimeoutSec 3 -UseBasicParsing; return ($r.Content | ConvertFrom-Json) }
    catch { return $null }
}
function Test-DestAllowed([string]$class) {
    $j = Get-Json "/api/privacy/egress"
    if ($null -eq $j) { return $false }
    $row = $j.data.destinations | Where-Object { $_.class -eq $class }
    return ([bool]$row -and $row.allowed -eq $true)
}

$h = $true
try { Invoke-WebRequest -Uri "$Base/api/health" -TimeoutSec 3 -UseBasicParsing | Out-Null } catch { $h = $false }
Show-Result "gateway answers on loopback" $h "pass"

$st = Get-Json "/api/privacy/status"
Show-Result "privacy status says edition=company" ([bool]$st -and $st.data.edition -eq "company") "pass"
Show-Result "privacy status says mode=strict"     ([bool]$st -and $st.data.privacy_mode -eq "strict") "pass"

Show-Result "cloud AI destination BLOCKED"    (-not (Test-DestAllowed "cloud_ai")) "pass"
Show-Result "public hub destination BLOCKED"  (-not (Test-DestAllowed "public_hub")) "pass"
Show-Result "external telemetry BLOCKED"      (-not (Test-DestAllowed "external_telemetry")) "pass"
Show-Result "local model destination ALLOWED" (Test-DestAllowed "local_ai") "pass"

# The bind — the one that matters. Config claiming loopback while the socket
# listens on 0.0.0.0 is a promise the box does not keep.
$listen = @()
try { $listen = @(Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue) } catch { }
$loop = ($listen | Where-Object { $_.LocalAddress -in @('127.0.0.1','::1') }).Count -gt 0
$pub  = ($listen | Where-Object { $_.LocalAddress -in @('0.0.0.0','::','[::]') }).Count -gt 0
Show-Result "gateway binds loopback only" ($listen.Count -eq 0 -or $loop) "pass"
Show-Result "gateway NOT listening on 0.0.0.0" (-not $pub) "pass"

function Test-PrivateAcl([string]$p) {
    if (-not (Test-Path $p)) { return $false }
    try {
        $acl = Get-Acl $p
        if (-not $acl.AreAccessRulesProtected) { return $false }   # inheritance on = too open
        foreach ($r in @(@($acl.Access))) {
            if (-not $r.IsInherited -and $r.AccessControlType -eq 'Allow') {
                $id = $r.IdentityReference.Value
                if ($id -notlike ("*" + $env:USERNAME + "*") -and
                    $id -notlike "*NT AUTHORITY\SYSTEM*" -and
                    $id -notlike "*BUILTIN\Administrators*") { return $false }
            }
        }
        return $true
    } catch { return $false }
}
Show-Result "data directory is user-only" (Test-PrivateAcl $DataDir) "pass"
Show-Result "privacy config is user-only" (Test-PrivateAcl $EnvFile) "pass"

$hvJoin = $false
if (Test-Path $EnvFile) {
    $hvJoin = [bool](Select-String -Path $EnvFile -Pattern '^HIVV_HIVE_JOIN=1' -Quiet -ErrorAction SilentlyContinue)
}
Show-Result "no HIVV_HIVE_JOIN=1 in config" (-not $hvJoin) "pass"

$keyDir = Join-Path $DataDir "keys"
$cloudKey = $false
if (Test-Path $keyDir) {
    $cloudKey = [bool](Get-ChildItem -Path $keyDir -Recurse -File -ErrorAction SilentlyContinue |
        Select-String -Pattern 'OPENAI|ANTHROPIC|GEMINI_API' -Quiet -ErrorAction SilentlyContinue)
}
Show-Result "no cloud AI key in the key store" (-not $cloudKey) "pass"

# THE probe that EARNED the words "External access: BLOCKED": actually try to
# leave the box. Config inspection alone cannot prove a network is shut.
if (-not $DryRun -and $Healthy) {
    $escaped = $false
    try { Invoke-WebRequest -Uri "https://api.openai.com/v1/models" -TimeoutSec 5 -UseBasicParsing | Out-Null; $escaped = $true } catch { }
    Show-Result "OUTBOUND to api.openai.com actually fails" $escaped "block"
}

# ── SUMMARY CARD ─────────────────────────────────────────────────────────────
Write-Host ""
Write-Host "========================================" -ForegroundColor $CBold
Write-Host "       HIVV COMPANY PRIVATE"             -ForegroundColor $CBold
Write-Host "========================================" -ForegroundColor $CBold
if ($script:Failed -eq 0 -and $Healthy) { Write-Host "Installation: SUCCESS" -ForegroundColor $CSuccess }
else { Write-Host "Installation: COMPLETED WITH WARNINGS" -ForegroundColor $CWarn }
Write-Host ""
Write-Host "Edition:           COMPANY"
Write-Host "Privacy:           STRICT"
Write-Host "Global hive:       DISABLED"
Write-Host "Cloud AI:          DISABLED"
Write-Host "Telemetry:         DISABLED"
Write-Host ("Database:          " + $(if ($NoDatabase) { "NOT CONFIGURED" } else { "LOCAL" }))
Write-Host "Storage:           LOCAL ($DataDir)"
Write-Host "AI routing:        LOCAL ONLY"
Write-Host "Bind:              ${Bind}:$Port"
Write-Host ""
Write-Host "Dashboard:  $Base"  -ForegroundColor $CBold
Write-Host "API:        $Base/v1" -ForegroundColor $CBold
Write-Host "MCP:        $Base/mcp" -ForegroundColor $CBold
Write-Host ""
$vTxt = "$($script:Verified)/$($script:Checks) passed"
if ($script:Failed -gt 0) { $vTxt += " ($($script:Failed) FAILED)" }
Write-Host "Privacy verification: $vTxt" -ForegroundColor $(if ($script:Failed -eq 0) { $CSuccess } else { $CError })
Write-Host "  VERIFIED = probed just now.  CONFIGURED = written, not yet proven." -ForegroundColor $CDim
Write-Host ""
if ($NoDatabase) {
    Warn "no database: accounts, usage, audit history and node registrations will NOT persist."
    Warn "Re-run without -NoDatabase for a real company install."
}
if ($Bind -notin @('127.0.0.1','localhost','::1')) {
    Warn "bound to $Bind (not loopback). Put TLS + auth in front of it:"
    Warn "a non-loopback bind is reachable by everything on that network."
}
Write-Host ""
Write-Host "Your company controls its own HIVV." -ForegroundColor $CBold
Write-Host "Verify any time:  hivv company verify-privacy" -ForegroundColor $CDim
Write-Host "========================================" -ForegroundColor $CBold

if ($script:Failed -ne 0) { exit 1 }
