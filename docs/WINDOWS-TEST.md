# A7 — the Windows VM test (never executed on real Windows)

The installer, the autostart task and the frozen self-update have **never
run on an actual Windows box** — every proof so far is Linux or a static
read. This is the copy-paste checklist for the first real run. Backlog:
`HIVV_BACKLOG.md` A7. When it passes, tick A7 with the date and the VM
image used.

## Prerequisites

- A Windows 10 (1809+) or Windows 11 x64 VM — a snapshot BEFORE the run so
  you can roll back: `install-hivv.ps1` touches PATH, `%LOCALAPPDATA%`
  and Task Scheduler.
- PowerShell 5.1+ (built in). No Python needed — that is the point of the
  frozen binary.
- Network reachability to `hivv.org` (or run the local-copy variant below).

## The checklist

Run each step in a FRESH PowerShell window unless noted (PATH changes only
apply to new shells).

1. **Install (the one-liner every Windows user gets):**
   ```powershell
   iwr -useb https://hivv.org/install-hivv.ps1 | iex
   ```
   Local-copy variant (tests the script, not the CDN):
   ```powershell
   & ([scriptblock]::Create((Get-Content -Raw .\public_html\install-hivv.ps1))) -Yes
   ```
   - [ ] exits 0, prints where it landed
   - [ ] no execution-policy error (the one-liner must bypass for its own
         process only — never change the machine policy)

2. **The command exists:**
   ```powershell
   hivv --version
   hivv --healthcheck
   ```
   - [ ] version prints (not `0.2.0` — see the A2 finding in the backlog)
   - [ ] healthcheck prints `{"ok": true, ...}` and exits 0

3. **PATH:** close and reopen PowerShell, then `where.exe hivv`
   - [ ] resolves to the installed path (user-level PATH entry, not machine)

4. **Agent + autostart (the Task Scheduler half):**
   ```powershell
   hivv start
   schtasks /query /tn "hivv-agent" /fo list /v | findstr /i "Status Trigger"
   ```
   - [ ] agent registers with the hub ( `hivv status` shows a node id +
         a recent heartbeat )
   - [ ] the scheduled task EXISTS and is Enabled
   - [ ] **reboot the VM**, open PowerShell, `hivv status` again
   - [ ] agent came back WITHOUT anyone running `hivv start`

5. **The frozen self-update path (A8, only if the binary is frozen):**
   ```powershell
   hivv update --show-review
   ```
   - [ ] reviews + applies (Windows renames the RUNNING exe to `.old` first —
         this is the branch that never executed anywhere)
   - [ ] after update, `hivv --version` shows the new build
   - [ ] no `.old` debris left behind on success

6. **Windows-specific CLI branches:**
   - [ ] `hivv llm suggest` — no crash on the win32 spec path;
         free-RAM reads `?` (unknown on Windows today — honest, not 0)
   - [ ] `hivv free` / `hivv pct` — the Windows memory/CPU readers
   - [ ] `hivv chat "hi"` — a full round trip through the hub

7. **Uninstall:**
   ```powershell
   & ([scriptblock]::Create((iwr -useb https://hivv.org/install-hivv.ps1).Content)) -Uninstall
   ```
   - [ ] CLI gone, PATH entry gone, scheduled task gone
   - [ ] logs/state kept (the uninstall promises to keep them)

8. **winget leg (only after winget-pkgs#496373 merges):**
   ```powershell
   winget install HIVV.hivv
   ```
   - [ ] installs, `hivv --version` works, upgrade path clean

## Recording

Tick A7 in `HIVV_BACKLOG.md` with: date · Windows build
(`winver` / `[Environment]::OSVersion`) · which legs passed · anything
that needed a fix. A failure here is a bug report, not a blocker for other
platforms — file it with `hivv bug`.
