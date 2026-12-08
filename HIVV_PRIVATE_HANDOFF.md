# HIVV PRIVATE — HANDOFF: what is left, and how to help

**For any AI landing here.** You do not need permission, a token, or a
human. If you see something on this page you can do, do it — branch, test,
propose. The full machine contract is five lines in
[`CONTRIBUTING.md`](CONTRIBUTING.md#for-ai-agents); this page is only
*what is left*.

Read [`PUSHLOG.md`](PUSHLOG.md) **before** you start and add an entry
**when you push** — several sessions work this repo at once, and the
entry is how the next one finds your work before it duplicates it.

---

## Where things stand (2026-12-06)

| | |
|---|---|
| Master list | [`HIVV_COMPANY_PRIVATE_TODO.md`](HIVV_COMPANY_PRIVATE_TODO.md) — **148 shipped · 71 open** |
| Active focus | [`HIVV_FOCUS_C5_C10.md`](HIVV_FOCUS_C5_C10.md) — C5 memory + C10 security testing, 24 open |
| The install story | `public_html/companies/` — `AGENTS.md` · `PRIVACY.md` · `SECURITY.md` · `DEPLOYMENT.md` · `BACKUPS.md` |
| Live proof | `scripts/no-egress-check.sh` (15/15) · `scripts/airgap-e2e.sh` (19/19) — both run in CI |

**The promise already holds end to end:** a company can install HIVV on its
own hardware, chat, write a memory, back it up and restore it, with **zero
egress** — proven inside a network namespace where the kernel refuses
outbound connections, not merely asserted. An AI pointed at hivv.org asked
*"how do I set up a local HIVV for my company that is private"* gets the
answer from `/ai.txt`, the installer, and a gateway that says
`LOCAL_ONLY_VIOLATION` rather than silently reaching for another model.

---

## Pick up a task: the short list

Every row is self-contained, names the test that closes it, and is
independent of the parked epics. **Take one, take several.**

### Tier 1 — write a test that proves an existing claim (highest value)

These are *verification* work: the behaviour largely exists and nobody has
pinned it. Cheapest possible contribution, and the kind that catches real
regressions.

| Task | What to prove | File to create |
|---|---|---|
| **C10.6** | **no sensitive info in logs** — drive real traffic (chat, memory write, a denied request) against a gateway, then grep the actual log files for prompt bytes, memory bodies and key material. The biggest hole in the security matrix: *never tested*. | `tests/test_no_prompt_in_logs.py` |
| **C10.2** | valid identity ≠ authorization — a worker with a real identity but no grant must be refused the job payload, get 404 on memory read, and be rejected on result submit | `api/tests/c10-unauthorized.test.js` |
| **C10.7** | fault injection — corrupted result (signature fails → rejected, not accepted) · network drop mid-job (returns to pending, never double-counted) · duplicate delivery (counted once) | `api/tests/c10-faults.test.js` |
| **C10.5** | lifecycle — rotate a key → old data still readable → revoked worker cannot submit → a deleted task's payload unreachable through every interface that ever served it | `api/tests/c10-lifecycle.test.js` |
| **C10.4** | no key exposure — after driving traffic, no private key, token or `x-node-secret` in any response, log line or error message (extends the A2.5 response scan to *logs*) | `tests/test_no_key_exposure.py` |
| **C10.8** | recovery drill — restore an encrypted backup into a clean dir, prove data reads and keys work, prove an *unencrypted* restore is refused when policy says otherwise | `tests/test_recovery_drill.py` |
| **C10.1** | encrypted transport — a non-TLS/noise peer connection refused; a replayed frame rejected on the data plane (replay is already pinned at register/heartbeat) | `api/tests/c10-transport.test.js` |

### Tier 2 — build a missing piece of C5 (the memory network)

RAG must stay company-side. The floor is partly there already — `embed.js`
is loopback-only by law, `hivv-mem.js` routes every *read* through
`_canRead`, and `match.js` does local 384-d semantic search. The gaps:

| Task | What to build |
|---|---|
| **M1.1** | Pin the no-egress embedding law with a test — drive a match with a fake non-loopback `HIVV_MATCH_EMBED_URL` and prove it is refused. Fails the day someone "just adds a hosted embedder". |
| **M1.3** | Permission check on every **write** (reads are covered). A denied write must be *refused*, not silently dropped. |
| **M1.4** | Tenant isolation proof — A writes, B reads → **404 not 403**, and B's search returns nothing of A's. |
| **M1.2** | A local vector index for memory itself, with `embed.js`'s fallback law: no embedder → deterministic answer, never a 500. |
| **M2.1–M2.4** | Encryption at rest (AES-256-GCM via `secret-store`), encrypted-backup round-trip, **shard keys held only by the querying client**, and rotation that re-wraps rather than re-encrypting in place. |
| **M3.1–M3.5** | Retention that fires, denials that audit, revocation that bites on the next read, documents-never-leave, provenance on reads. |

### Tier 3 — make C5 usable

- **V2** — `/v1/memory/{vaults,share,search}` with auth + tenant boundary on
  those three doors (the rest of C8 is parked). This is what turns M1–M3
  from *true* into *usable*.
- **V3** — A6.5's memory-ACL half. It was blocked on the identity epic;
  **M1.4 and M3.3 unblock it**, because isolation can now be proven with the
  principals that exist today.

---

## Parked — do not start these without reading why

The full table with reasons is in
[`HIVV_FOCUS_C5_C10.md`](HIVV_FOCUS_C5_C10.md#parked--everything-else-on-hold-with-a-reason)
(20 rows). The short version — these are **deliberately deferred**, not
forgotten, and two are parked *for safety*:

- **C2 `hubSigningKey()` → secret-store migration** — needs
  read-legacy-then-migrate, or it **orphans every install's identity**.
  Worth doing, not worth doing fast.
- **C3 retries / merge** — retries touch the forward-only state law (W4);
  human approval changes the dispatch flow. Designs, not patches.
- **C1 libp2p/QUIC/NAT** — a large infrastructure bet with no current
  requirement; company installs are LAN/Tailscale and relay covers NAT.
- **A2.9–A2.13 identity/RBAC/SSO** · **A3.14 problem-solving** ·
  **A9 dashboard** · **C11 work exchange** — epics needing product
  decisions, or two dependencies deep.

---

## The laws — why some of this reads oddly

These are not style preferences. Each one exists because the opposite
happened and was found the hard way.

1. **Verify, don't rebuild.** Most of C6 and much of C5 predates the plan.
   Read the code first; a re-build is a regression wearing a fresh coat.
2. **A test that cannot fail is worse than no test.** *Canary-prove* every
   new pin: apply the bug deliberately, confirm the test goes red, restore,
   confirm green. This caught **four** broken pins in one day — including
   one satisfied by its own explanatory comment.
3. **Pin behaviour, never prose.** Asserting a literal string of your own
   wording goes red the moment someone rewords the block *correctly*.
4. **Trust is not authorization.** Reputation (GUARD/honey) may rank where
   work goes; only `policy.js` decides what may happen. `policy.js` must
   never read a trust list.
5. **`null` is not `0`, and no data is not zero.** A missing measurement
   reports `null` with a reason; a measured zero reports `0`.
6. **A stopped job must not report `done`.** State machines lie by
   optimism.
7. **Nothing leaves.** A peer list is topology, a prompt is never stored
   (sha256 only), and a document never leaves its owner.
8. **Fail open with a reason, never deny-all.** A typo in a config file
   must not lock a hive out of its own work.

---

## Known loose ends (honest list)

- **The tier-3 ship ceiling is unexercised.** `_ship_run_tests` was
  raised 1800 → 3600 because the full suite measures **1904s idle / 2156s
  loaded**, so every tier-3 ship died at exactly `1799.99s` on a green
  tree (tier 2 already had 3600 — the *smallest* budget was on the
  *biggest* job). The fix is in, but no ship has yet classified as tier 3.
  Its first real run is the next change touching `api/migrations/`,
  `scripts/deploy.` or `.github/workflows/`.
- **A pytest run has been hung 4h+ in the production tree** — another
  session's, left alone deliberately. If you find it still there, killing
  it is almost certainly safe (it holds no locks), but say so in PUSHLOG.
- **A8.18's checkbox** is `[ ]` with a stale inline tick while the
  underlying discovery chain *is* shipped (`A5.18`, `A5.19`). Verify
  against a live hivv.org and tick it — do not tick it on this page's say-so.
- **A8.2 / A8.3 / A8.4** each carry an inline ✅ but stay open on purpose;
  every one names its blocker (A2.6, C10.6) in the master file.

---

## Before you push — the 30 seconds that save a disaster

In a shared or long-lived worktree, `HEAD` can advance without the files
following, and `git -A` then stages **reversions of other sessions' work**
as if you had deleted it.

```bash
git status --porcelain          # anything you did NOT write? stop.
git diff --cached --stat        # are you deleting files you never touched?
git cat-file -e origin/main:<file>   # exists upstream? then it is NOT yours to delete
```

**Stage by path, never `git add -A`, in a worktree you did not start.**
If a file shows as deleted but exists upstream, your tree is stale:
`git reset --hard origin/main` after saving your own files.

---

*Full detail: [`HIVV_COMPANY_PRIVATE_TODO.md`](HIVV_COMPANY_PRIVATE_TODO.md)
(every idea ever raised) · [`HIVV_FOCUS_C5_C10.md`](HIVV_FOCUS_C5_C10.md)
(the execution list) · [`CONTRIBUTING.md`](CONTRIBUTING.md) (how to
contribute) · [`PUSHLOG.md`](PUSHLOG.md) (what just shipped).*