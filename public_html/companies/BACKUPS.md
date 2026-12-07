# Backups — making a copy, and getting it back

> A backup you have never restored from is a hypothesis. Every procedure
> below was executed against a real archive before it was written down.

## What is backed up

`hivv backup` collects three things, in order of how much a restore
depends on them:

| Part | Why it matters |
|---|---|
| `etc/hivv.env` | the **posture** — restore the data without it and you have a differently-configured box, not this one |
| `data/` | memory, files, instance-id — the company's records |
| `db.sql` | the PostgreSQL dump, when a database is configured |

**Never included:** `logs/` (they grow; they are not state) and
`backups/` itself (recursion — a backup of the backups).

## Two ways to back up — and which to use

Two implementations landed a day apart. They are **complementary**, not
duplicate — each covers what the other cannot:

| | `hivv backup` (this doc) | `companies/backup-hivv.sh` |
|---|---|---|
| Needs the CLI installed? | **yes** | **no** — standalone, runs from the bundle |
| Restore | **a command** (`backup restore`) | manual (`tar` + `pg_restore`, hint in the manifest) |
| Encryption | **yes** (`--passphrase-file`) | no — pair it with an encrypted `--dest` |
| Retention | not built in | **yes** (`--keep`, default 14) |
| Integrity | one sha256 for the archive | **per-part sha256 manifest** |

**Use `hivv backup` day to day** — it is the one with restore and
encryption, which are the parts you need at 3 a.m. Use the script when the
CLI is not there yet (air-gap bootstrap, a box being rebuilt) or when you
want rotating retention without writing a timer.

Both are LOCAL-ONLY: neither makes an outbound call. A backup that needs
the internet is not a backup.

## Making one

```bash
hivv backup                       # → $HIVV_DATA_DIR/backups/hivv-backup-<ts>.tar.gz
hivv backup --no-db               # skip the database dump
hivv backup --out /mnt/usb        # write somewhere else
hivv backup --passphrase-file ~/.hivv-backup.pass   # ENCRYPT it
hivv backup list                  # what exists
```

The report tells you exactly what happened — posture included or missing,
database included or skipped, encrypted or not, and the **sha256** so you
can verify the copy you carried across the room.

### Making it automatic (A2.7)

A backup that only exists when someone remembers is a backup that does not
exist. A systemd timer, daily at 03:15:

```ini
# /etc/systemd/system/hivv-backup.service
[Unit]
Description=HIVV backup
[Service]
Type=oneshot
ExecStart=/usr/local/bin/hivv backup --passphrase-file /etc/hivv/backup.pass
```

```ini
# /etc/systemd/system/hivv-backup.timer
[Unit]
Description=Daily HIVV backup
[Timer]
OnCalendar=daily
Persistent=true
[Install]
WantedBy=timers.target
```

```bash
sudo systemctl enable --now hivv-backup.timer
systemctl list-timers hivv-backup.timer     # prove it is scheduled
```

The passphrase file must be readable by the service user and **mode 0600**;
it is the one secret this whole scheme hangs on.

## Encryption (A1.16)

`--passphrase-file` wraps the archive in **AES-256-CBC + PBKDF2** through
`openssl` — an established implementation, never a hand-rolled cipher. The
passphrase rides **stdin**, never `argv` (argv is world-readable in
`/proc` for as long as the call runs).

Verified properties:

- the `*.enc` file does **not** contain the plaintext (grep it yourself —
  the test does);
- a wrong passphrase **refuses and writes nothing**;
- no passphrase on restore **refuses** rather than guessing.

## Restoring

```bash
hivv backup list                                    # what do I have?
hivv backup restore hivv-backup-20261206-010100.tar.gz.enc \
    --passphrase-file ~/.hivv-backup.pass --force   # --force: overwrite
```

Restoring into a **non-empty** directory refuses without `--force` — a
restore that silently overwrites the live data is a second disaster.

After the files land:

1. **database** (if `db.sql` was included):
   `psql -h localhost -U <user> -d <db> < db.sql`
2. **restart**: `hivv restart` (or `pm2 restart hivv-ai-gateway`)
3. **verify**: `hivv company verify-privacy` — the posture must read the
   same as before the incident. If it does not, you restored the data but
   not the contract.

## Encryption at rest (A2.8) — the disk under all this

Backups protect against *loss of file*; encryption at rest protects against
*loss of the machine*. They are different problems and both matter.

**Linux — full disk (recommended for a company box):**

```bash
# during install: "Encrypt the whole disk?" — the distribution's option
# on an existing LUKS volume:
sudo cryptsetup luksFormat /dev/sdX
sudo cryptsetup open /dev/sdX crypt0
```

**Linux — a single directory (when the disk is already provisioned):**

```bash
# fscrypt (ext4) or a small LUKS loop file mounted over the data dir
dd if=/dev/urandom of=/var/lib/hivv.enc bs=1M count=4096
sudo cryptsetup luksFormat /var/lib/hivv.enc
sudo cryptsetup open /var/lib/hivv.enc hivv-data
sudo mkfs.ext4 /dev/mapper/hivv-data
```

**macOS:** FileVault (whole disk) — `fdesetup status` must say *On*.

**Windows:** BitLocker — `manage-bde -status` must say *Protection On*.

**Cloud / VM:** encrypt the *volume*, not the instance: EBS `Encrypted=true`,
Azure Disk `encryption=EncryptionAtHost`, GCP `disk.encryption=CUSTOMER_MANAGED`.
A VM-level disk that the provider can read is not encryption at rest you own.

### Verify it — do not assume it

```bash
lsblk -o NAME,FSTYPE,MOUNTPOINT | grep -E 'crypt|luks'   # Linux
fdesetup status                                            # macOS
manage-bde -status C:                                      # Windows
```

## Honest limits

1. **The passphrase is the whole scheme.** Lose it and the `*.enc` archive
   is bytes. Store it somewhere the backup does not go (a password manager,
   a sealed envelope, a second admin).
2. **This does not back up the OS or the install itself** — it backs up
   *state*. Reinstall HIVV first, then restore (the air-gap bundle covers
   the offline case).
3. **A backup on the same disk protects against deletion, not against the
   disk.** The command says so every time it runs; believe it.
4. **`db.sql` needs `pg_dump`** at backup time and `psql` at restore
   time. Without the client the dump is skipped *and reported as skipped* —
   never silently.
5. **No key rotation on the archive.** One passphrase per archive; rotate by
   re-encrypting (`restore` to a temp dir, `create` with a new passphrase).
