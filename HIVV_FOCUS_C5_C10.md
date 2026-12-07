# HIVV — FOCUS TODO: C5 Memory Network + C10 Security Testing

**Created 2026-12-06.** This is the *execution* list for the next stretch of
work. [`HIVV_COMPANY_PRIVATE_TODO.md`](HIVV_COMPANY_PRIVATE_TODO.md) stays the
single source of truth for every idea ever raised — this file does not replace
it, it **selects** from it. Anything not listed here is explicitly
[parked](#parked--everything-else-on-hold-with-a-reason), with the reason
recorded, so nothing is lost and nothing competes for attention.

**Want to pick up a task?** [`HIVV_PRIVATE_HANDOFF.md`](HIVV_PRIVATE_HANDOFF.md)
has the short list — self-contained, each naming its test, no permission needed.

Jump to: [C5 waves](#part-1--c5--hivv-memory-network) ·
[C10 matrix](#part-2--c10--security-testing) ·
[PARKED](#parked--everything-else-on-hold-with-a-reason)

> **Why these two.** C5 is the promise the whole company story rests on —
> *RAG stays client/company-side*. C10 is how we find out whether everything
> built since 2026-12-03 actually holds. One builds, one verifies; together
> they are the difference between claiming privacy and demonstrating it.

> **The law of this file:** every item names the test that closes it. An item
> with no test stays open, however good the code looks.

---

## Ground truth (audited 2026-12-06 — verify, don't re-build)

C5 is marked ⬜ in the master file, which overstates the gap. What already
exists and must NOT be rebuilt:

| Already true | Where |
|---|---|
| **Embedding never dials out** — probes are loopback-only by law, every
| failure falls back to the deterministic engine, no match ever blocks |
| `api/lib/embed.js` (three hard rules at the top) |
| **Every memory READ passes one permission choke-point** |
| `api/lib/hivv-mem.js` `_canRead` / `_visibleWhere` |
| **Access grants exist** — per-principal `read`/`write` rows, item- or |
| scope-level | `hivv_mem_access` |
| **Delete / purge / export paths exist** |
| `api/lib/hivv-mem.js` (17 mentions) |
| **Deterministic local semantic search** — 384-d hashed concept vectors, |
| IDF, no model required | `api/lib/match.js` |
| **Documents never leave** — a MIND card is an advertisement, never a |
| document | `api/lib/mind.js` law 1 |

**The real gaps** (what this file actually builds): memory has no *vector*
index of its own, nothing is encrypted at rest, no tenant-isolation test
proves two principals cannot cross-read, and no test has ever scanned a live
log for a leaked prompt.

---

# PART 1 · C5 — HIVV-MEMORY NETWORK

RAG stays company-side. Four waves; M1 is the floor and M4 is honestly
research, not shipping.

## Wave M1 — the local memory floor (prove it before encrypting it)

- [ ] **M1.1** **Pin the no-egress law with a test.** `embed.js` *says*
      loopback-only; nothing asserts it. Drive a real match with a fake
      non-loopback `HIVV_MATCH_EMBED_URL` and prove the call is refused —
      the test that fails if someone "just adds a hosted embedder" later.
      → closes the *local embedding* claim in the master file.
- [ ] **M1.2** **A vector index for memory itself.** MATCH searches
      documents; `hivv-mem` searches with FTS/trgm. Add a local vector
      store so a memory can be found by meaning, with the SAME fallback law
      as `embed.js`: no embedder → deterministic answer, never a 500.
- [ ] **M1.3** **Permission check on every WRITE** (reads are covered).
      `_canRead` guards reads; writes must pass the same choke-point, and a
      denied write must be *refused*, not silently dropped.
      → folds in master **A3.10**'s testable half.
- [ ] **M1.4** **Tenant isolation, proven.** Two principals, one box: A
      writes, B reads → **404, not 403** (existence itself is what
      visibility protects — MIND's law 5, applied to memory). Cross-tenant
      search returns nothing of A's. This is the test that makes *tenant
      isolation* a fact rather than a bullet.

## Wave M2 — encrypted storage (the sharding promise)

- [ ] **M2.1** **Memory encrypted at rest** — AES-256-GCM, key from
      `api/lib/crypto/secret-store.js` (keyring-first, the S1 laws already
      shipped). A stolen database file must yield ciphertext.
- [ ] **M2.2** **Encrypted backup of memory** — `hivv backup
      --passphrase-file` already encrypts the archive; add the test that
      *decrypts it and finds the memory readable*, and the negative that an
      unencrypted archive is refused when the policy says encrypted-only.
- [ ] **M2.3** **Shard encryption, keys never on the storage node.** *If*
      indices are sharded across internal company nodes: each chunk is
      encrypted **client-side** (AES-256-GCM) and the key is held **only by
      the querying client**. The storage node sees ciphertext and a key id —
      never the key. → the master file's exact wording; this is the item
      that would be easiest to quietly get wrong.
- [ ] **M2.4** **Key rotation for memory keys** without losing the ability
      to read what was written under the old key (re-wrap, don't re-encrypt
      in place — a crash mid-rotation must not orphan data).

## Wave M3 — lifecycle & sharing (unauthorized retrieval is the threat)

- [ ] **M3.1** **Deletion · retention · export policies** — a retention
      clock that actually fires, an export that carries only what the
      requester may see, and a delete that leaves no copy in an index, a
      cache, or a backup manifest.
      → folds in master **A3.11**.
- [ ] **M3.2** **Unauthorized retrieval / deletion refused AND audited.**
      Every denial lands in the local audit chain (`hivv_audit`, the
      hash-chained one) so an operator can answer *who tried*.
- [ ] **M3.3** **Selective sharing, with revocation that bites.** Grant a
      principal read on one item, then revoke — the very next read must
      fail. The access table exists; the *test that revoke takes effect*
      does not.
- [ ] **M3.4** **Original documents stay with their owners** — pin MIND's
      law 1 for the company edition: a card carries title + declared-public
      abstract + tags, and a planted full document in the store must never
      reach a response.
- [ ] **M3.5** **Provenance on every memory read** — *why* this hit: engine,
      rank, terms. → folds in master **A3.13** (MIND already carries `why`;
      memory should not be quieter than knowledge).

## Wave M4 — research, honestly labelled (investigate → write up → decide)

- [ ] **M4.1** **Partially homomorphic encryption for vector search** —
      evaluate; do NOT ship. PHE over vectors is slow and the leakage
      story is subtle. Deliverable is a short memo with a recommendation.
- [ ] **M4.2** **Real leakage properties of any searchable-encryption
      scheme** — access-pattern leakage, volume leakage, the standard
      attacks. The master file says *evaluate before shipping*; M4.2 is the
      evaluation that decides whether M2.3's design is sound.

> **Honest note:** M4 may well conclude *don't*. That is a successful
> outcome — a documented refusal to ship a scheme whose leakage we cannot
> control beats an untested one that looks impressive.

---

# PART 2 · C10 — SECURITY TESTING

A test matrix: one row per bullet of the master file, each mapped to the file
that closes it. Most bullets have *some* coverage; the job is to find the
untested claim and pin it.

| # | Master bullet | State today | Closes with |
|---|---|---|---|
| C10.1 | peer identity · transport · signature · **replay** | replay + signature pinned in `identity.test.js`; **encrypted transport untested** | `api/tests/c10-transport.test.js` |
| C10.2 | unauthorized workers cannot access jobs · memory isolation | partial (inbox 403 matrix in `node-auth.test.js`) | `api/tests/c10-unauthorized.test.js` |
| C10.3 | **company installs cannot join the global network** | strong — zero-connection test in `company-privacy.test.js` | extend with the *install-time* refusal |
| C10.4 | **external fallback disabled** · **private keys never transmitted** | fallback pinned; **key-transmission never scanned for** | `tests/test_no_key_exposure.py` |
| C10.5 | key rotation · worker revocation · **deleted tasks unreachable** | rotation exists (M2.4); revocation + unreachable-deleted **untested** | `api/tests/c10-lifecycle.test.js` |
| C10.6 | **no sensitive information in logs** | **never tested** — the biggest hole in this table | `tests/test_no_prompt_in_logs.py` |
| C10.7 | malicious workers · interruption · corrupted results · **duplicate delivery** | envelope tamper pinned; fault injection **absent** | `api/tests/c10-faults.test.js` |
| C10.8 | compromised peer · storage node · backup/recovery | recovery docs exist; **no drill** | `tests/test_recovery_drill.py` |

## The two that matter most

- [ ] **C10.6 — no sensitive information in logs.** Drive real traffic
      (chat, memory write, a denied request) against a live gateway, then
      **grep the actual log files** for the prompt bytes, the memory body,
      and any key material. A privacy claim that survives only because we
      never looked at the logs is not a privacy claim. Also asserts the
      existing digest-only law (`request-provenance` stores SHA-256, never
      raw prompts).
- [ ] **C10.2 — unauthorized workers cannot reach jobs or memory.** A
      worker with a *valid* identity but no grant: job payload refused,
      memory read 404, result submission rejected. Valid identity ≠
      authorization — the same law `policy.js` enforces, now proven at the
      work and memory doors specifically.

## The rest of the matrix

- [ ] **C10.1** encrypted-transport test: a peer connection that is not
      TLS/noise-protected is refused, and a replayed frame is rejected
      (replay already pinned at register/heartbeat — extend to the data
      plane).
- [ ] **C10.4** no-key-exposure scan: after driving traffic, assert no
      private key, token, or `x-node-secret` appears in any response body,
      log line, or error message (extends the A2.5 response scan to *logs*).
- [ ] **C10.5** lifecycle: rotate a key → old data still readable →
      revoked worker can no longer submit → a deleted task's payload is
      unreachable through every app interface that ever served it.
- [ ] **C10.7** fault injection: a worker returns a corrupted result
      (signature fails → rejected, not accepted), the network drops
      mid-job (task returns to pending, never double-counted), and the same
      result is delivered twice (idempotent — counted once).
- [ ] **C10.8** recovery drill: restore from an encrypted backup into a
      clean directory, prove the data reads and the keys still work, and
      prove an *unencrypted* restore is refused when policy says otherwise.

---

# PART 3 — VITAL, AND NOT ALREADY OWNED BY C5/C10

Three items I judge essential because they are the *acceptance* for
everything else. Everything else in the master file is parked below.

- [x] **V1 · A8.5 air-gap end-to-end — SHIPPED 2026-12-06.**
      `scripts/airgap-e2e.sh`, **19/19 PASS with zero egress**, in CI beside
      `no-egress-check.sh`. The run the master file had been asking for since
      the start: boot inside `unshare -rn` (the kernel refuses outbound
      connections, asserted before anything starts) → write a memory → stop →
      backup **cold** → restore into a clean dir → boot the restored install →
      read that memory back **byte-for-byte** → idle → assert the egress log
      was empty in *both* phases. Validates A0.10, A6.4, C4, C5-M1 and the
      installer in one go, exactly as intended.

      **It found two real bugs on its first run** — which is the whole
      argument for running it rather than trusting the components:
      1. `no-egress-check.sh` still listed `/mcp` as a door that must 404,
         but **Q4 moved it to PRIVATE_KEEP**. A kept door answering `405` to a
         GET is correct; the script was calling correct behaviour a failure.
      2. The archive check grepped the **outer wrapper** for
         `hivv-mem/store.json`, which only exists in the inner `data.tar.gz` —
         so it reported *"the memory would be lost"* while the restore was
         quietly succeeding. **A test that fails while the thing under test
         works is worse than no test.**

      Both fixed, both pinned in `tests/test_airgap_scripts.py` (5), **both
      canary-proven red-and-green** — and the canary caught that the *first*
      version of the archive pin could not fail at all, because it looked for
      `store.json` on the same line while the bug had them on adjacent ones.
      Read the pre-flight notes below before touching it: several were
      written *by* running it.

      **V1 PRE-FLIGHT NOTES (scouted 2026-12-06 — read before starting):**

      *What already exists* — `scripts/no-egress-check.sh` proves most of V1
      already: it boots a STRICT private gateway inside a `unshare` network
      namespace (kernel as the backstop, so a monkey-patch gap cannot leak
      bytes the namespace cannot send), then drives health · static · docs ·
      chat-without-token→401 · chat-with-token passes auth · dropped doors
      404, and finishes with **the assertion that matters** —
      `egress-blocked.log` must be absent or empty, because P2/P5's
      acceptance is that nothing even *tries* to leave. It runs with
      `HIVV_DB_REQUIRED=0 HIVV_DATA_DIR=$TMP`, and deliberately keeps
      `HIVV_HIVE_JOIN=1` so the run proves a *forced* join still never dials.

      *The actual gap* — three things it does not do: *write a memory*, *back
      it up*, *restore it*. That is the whole of V1's new work.

      *How to write a memory there* — memory writes check **identity before
      the gate** (the 2,187-pending-grants lesson), and a no-DB namespace has
      no session table. Identity comes from `keyScopesOf()`, which accepts a
      **signed `hivv_visitor` cookie** — signed with `.session-secret` in
      `HIVV_DATA_DIR`, the file the gateway creates on first boot. So: let
      the gateway boot once, read that secret, sign the cookie, POST
      `/api/memory/remember`. A registered bee (`x-node-secret`) is the
      other route and needs no cookie, but enrolment is more moving parts.
      A `NO_IDENTITY` 403 here is *correct behaviour*, not a bug — do not
      weaken the check to make the test pass.

      *Backup needs no gateway* — `hivv backup` is tar + openssl over
      `$HIVV_DATA_DIR`; it runs cold, inside the same namespace, with the
      gateway stopped or running. That makes V1 a **sequence**, not a
      concurrent load test: boot → chat → write memory → stop → backup →
      wipe dir → restore → boot → read the memory back → assert the egress
      log is still empty.

      *The last assertion is the point* — every step above must leave
      `egress-blocked.log` empty. A restore that quietly reaches for a key
      server, or a boot that phones home for a model list, is exactly what
      this run exists to catch.
- [ ] **V2 · C8's memory doors, with auth.** `/v1/memory/{vaults,share,search}`
      is what makes M1–M3 *usable* rather than merely true. Auth + tenant
      boundary on those three doors only — the rest of C8 is parked.
- [ ] **V3 · A6.5's memory-ACL half.** The DB-isolation half shipped; the
      *employee isolation + document/memory ACL* half was blocked on the
      identity epic. M1.4 and M3.3 unblock it: isolation can now be proven
      with the principals that exist today, without waiting for SSO.

---

# PARKED — everything else, on hold, with a reason

Each item stays fully described in
[`HIVV_COMPANY_PRIVATE_TODO.md`](HIVV_COMPANY_PRIVATE_TODO.md); only the
*decision to defer* lives here. Nothing is deleted, nothing is ticked.

| Parked | Why not now |
|---|---|
| **A2.9–A2.13** identity · RBAC · SSO · recovery · audit | an epic needing product decisions (which SSO? which roles?) — and V3 now makes its *testable* half reachable without it |
| **A3.14–A3.15** problem-solving system · subsystem policy inheritance | feature work; A3.15's inheritance claim is already largely true and gets covered by C10's matrix |
| **A3.5 / A3.7 / A3.8** model discovery edge cases · quantization metadata · failover | UX polish on `hivv models`; no privacy or security consequence |
| **A3.9 / A3.10 / A3.11 / A3.12 / A3.13** | **not parked — folded into C5** M1.3, M1.4, M3.1, M1.2, M3.5 |
| **A4.5** company config/users/storage API | superseded in scope by V2 (three memory doors); the rest waits on the identity epic |
| **A7.7 / A7.8 / A7.10** generated OpenAPI · docs-vs-release · signed bundles | release engineering; valuable, but it polishes a thing we have not finished verifying |
| **A9.1–A9.4, A9.6–A9.7** dashboard panels | observability polish; A9.5 (privacy) shipped and that is the one with a privacy consequence |
| **A8.7 / A8.8 / A8.10** users collaborate · projects work · observatory local | acceptance rows that depend on the parked identity + orchestration epics |
| **A8.6** conversations and memory remain local | **not parked — unblocked by C5**: it says *needs A3.9–A3.13*, and those are exactly waves M1–M3. It becomes tickable when C5 closes, which is one more reason C5 is the focus |
| **C1** libp2p · QUIC · NAT traversal | large infrastructure bet with no current requirement — company installs are LAN/Tailscale today and relay already covers NAT |
| **C2 remainders** `hubSigningKey()` → secret-store migration | **deliberately parked for safety**: a read-legacy-then-migrate is needed or it orphans every install's identity. Worth doing, not worth doing fast |
| **C2 interop** cross-language Python client tests | valuable; blocked behind the same C2 remainder in practice |
| **C3 remainders** human approval · retries/merge · worker selection | designs, not patches — approval changes the dispatch flow and retries touch the forward-only law (W4). Cancellation + expiry shipped; these need their own sitting |
| **C6 remainder** organization identities (an org principal above a bee's key) | identity-epic dependent, same as A2.9 |
| **C8 non-memory doors** network/work/crypto/observatory `/v1/*` | only `/v1/memory/*` is vital now (V2); the rest follows the work and trust stories |
| **C11** the work exchange | depends on C3 approval (parked) and C6 org identity (parked) — it is two dependencies deep |
| **A2.6** separate DB credentials | needs a company database to test against; this box runs the public hive's |
| **A8.16** backups and recovery work | the *building* is done (`hivv backup`, BACKUPS.md); C10.8's drill is the proof, so it is tracked there instead of twice |
| **A8.18** external AI can discover the install | its own box is `[ ]` even though the line carries an inline ✅ — an inconsistency worth naming rather than inheriting. The underlying chain **did** ship (A5.18 agent cards `[x]`, A5.19 `quickstart.json` `[x]`, Wave 1's 13/13), so this is a **tick-with-evidence** item for whoever next opens the master file, not new work — but it should be *verified against a live hivv.org*, not ticked on my say-so |

---

## Execution order (my recommendation)

1. ~~**V1 air-gap run**~~ ✅ **done 2026-12-06** — and it earned its
   place at the front: it found two real bugs on the first run (a kept door
   asserted as dropped, and an archive check that failed while the restore
   worked). Everything below is now built on a proven base.
2. **C10.6 log scan + C10.2 unauthorized worker** — the two biggest holes
   in the matrix, both cheap.
3. **M1 (floor)** — pin no-egress, then vector index, then isolation tests.
4. **M2 (encryption)** — at-rest, backup, shard keys, rotation.
5. **M3 (lifecycle)** — retention, audit, revocation, provenance.
6. **C10 remainder + V2/V3** — close the matrix once the floor is proven.
7. **M4 research last** — it may change M2/M3's design, so read it before
   calling the encryption story done.

> Re-evaluate this order after V1. If the air-gap run finds the installer
> broken, everything below it waits.

---

*Back to the full list: [`HIVV_COMPANY_PRIVATE_TODO.md`](HIVV_COMPANY_PRIVATE_TODO.md)*