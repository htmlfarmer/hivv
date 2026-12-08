# HIVV.org — Backlog (what's left after the 6-week build)

> Status snapshot: 2026-09-28. All of `HIVV_PLAN.md` is shipped **except** #3 (binaries/packages),
> which needs GitHub + signing accounts. This file is the authoritative to-do list.
> Legend: 🔴 urgent · 🟠 soon · 🟡 nice · ⚪ backlog

---

## A. Release / binaries (HIVV_PLAN #3 — the only unfinished plan item)

| # | Task | Where | Pri | Needs | Est |
|---|------|-------|-----|-------|-----|
| A1 | ✅ DONE (by reality — this row was stale): the box IS a git repo with full history, `origin` = `htmlfarmer/hivv`, everything pushed (verified 2026-11-29: dozens of merges through `feat/hivv-net` etc.) | `/var/www/vhosts/hivv.org` | ✅ | — | — |
| A2 | ✅ DONE 2026-11-29: tag `v0.3.0` on `1cb2441` · run `46258764346` · **5/5 green** (linux x86_64+arm64 · macos x86_64+arm64 · windows) · release `github.com/htmlfarmer/hivv/releases/tag/v0.3.0` (9–23 MB each) · frozen `hivv-linux-x86_64` downloaded and `--healthcheck` → `{"ok": true}` exit 0. **The run found THREE bugs before shipping**: check_deps could not see guarded optional imports (fixed: guard-aware contract + 4 tests) · both macOS labels were RETIRED (macos-13 died 2025-12-04, macos-14 2026-11-02 — matrix now macos-15-intel/macos-15 + a permanent retired-label test) · `CLI_VERSION` still said 0.2.0 under a v0.3.0 tag (bumped + floor test). A5/A6 now unblocked | `.github/workflows/` | ✅ | A1 | ✅ |
| A3 | Windows code signing — Azure Trusted Signing (free for OSS). **Workflow WIRED 2026-12-05**: `build-cli-binaries.yml` signs the .exe via `azure/trusted-signing-action@v0` when provisioned and skips with a `=::notice::=` when not (job-level boolean flags — `secrets` can't be used in `if`, and job env holds flags only, never the secrets). Activate with 6 repo secrets: `AZURE_TENANT_ID` · `AZURE_CLIENT_ID` · `AZURE_CLIENT_SECRET` · `AZURE_TRUSTED_SIGNING_ENDPOINT` (region URI, e.g. `https://eus.codesigning.azure.net/`) · `AZURE_CODE_SIGNING_NAME` · `AZURE_CERT_PROFILE_NAME` | workflow | 🟠 | you: Azure account + the 6 secrets | 15m |
| A4 | macOS notarization (else Gatekeeper warnings). **Workflow WIRED 2026-12-05**: import Developer ID .p12 into a throwaway keychain → `codesign --force --options runtime --timestamp` → `notarytool submit --wait` (submission is a ZIP — notarytool takes archives, not bare executables; a bare executable can't be STAPLED, so Gatekeeper's online notarization lookup is what clears a quarantined CLI download). Activate with 6 secrets: `MACOS_CERTIFICATE` (base64 .p12) · `MACOS_CERTIFICATE_PASSWORD` · `MACOS_SIGNING_IDENTITY` · `APPLE_ID` · `APPLE_APP_SPECIFIC_PASSWORD` · `APPLE_TEAM_ID` | workflow | 🟡 | you: Apple Developer account + the 6 secrets | 30m |
| A5 | ✅ DONE 2026-12-03: SHA256s VERIFIED against the actual v0.3.0 downloads (`sha256sum` over all five assets — the release carries no digest field, so every value was recomputed, not trusted) + winget PR **[microsoft/winget-pkgs#496373](https://github.com/microsoft/winget-pkgs/pull/496373)** opened from the `htmlfarmer/winget-pkgs` fork (branch `hivv-0.3.0`, 3 manifests via the contents API — no 1 GB clone). ShortDescription trailing period removed per guideline. **Awaiting upstream review** — their CI validates; nothing more to do until it merges | `packaging/winget/` | ✅ | A2 | ✅ |
| A6 | ✅ DONE 2026-12-03: **`htmlfarmer/homebrew-tap`** created + `Formula/hivv.rb` pushed (real SHAs, verified) — the `hivv` GitHub name belongs to an unrelated user, so the tap lives under htmlfarmer: `brew tap htmlfarmer/tap && brew install hivv`. Tap repo carries a one-pattern `.secret-guard-suppress` (`sha256 "<hex>"` only — the machine-wide pre-commit guard blocks bare checksums otherwise). Formula's `test do` probed against the real binary: `--healthcheck` output contains "hivv" ✓ | `packaging/homebrew/` | ✅ | A2 | ✅ |
| A7 | Test `install-hivv.ps1` + Task Scheduler autostart on a REAL Windows VM (never executed anywhere). **Checklist written 2026-12-05: `docs/WINDOWS-TEST.md`** — 8 legs (install one-liner · PATH · agent + reboot autostart · frozen self-update · Windows CLI branches · uninstall · winget) with rollback-snapshot advice and record-your-results instructions | any Windows box | 🔴 | hardware (run the doc) | 1h |
| A8 | ✅ DONE 2026-09-28: CLI frozen-binary self-update. `_is_frozen()`/`_agent_argv()`/`_agent_execstart()` helpers + `_apply_update_frozen()` (sha256 verify → write candidate → run `<bin> --healthcheck` → atomic swap; POSIX `os.replace` over the running binary, Windows renames running exe to `.old` first; rollback + `.bad`/`.bak` kept on failure). Launch/relaunch/systemd-ExecStart sites all frozen-aware. Source (.py) path byte-identical (3 live nodes unaffected). Simulation-tested (importlib + `sys.frozen`): good swap, sha-mismatch refuse, healthcheck-fail rollback all pass. Blocked on A1/A2 (no published binaries yet) for a real end-to-end run | `hivv-cli.py` | 🟡 | code | ✅ |
| A9 | ✅ DONE 2026-12-03: both installers now advertise the package managers in their `--help`/Usage output (sh: `winget install HIVV.hivv` + `brew tap htmlfarmer/tap && brew install hivv`; ps1: `winget install HIVV.hivv`) plus header comments. Note: the winget line only resolves once #496373 merges upstream; the brew line works TODAY | `install-hivv.sh` + `.ps1` | ✅ | A5/A6 | ✅ |

**⚠ Finding while verifying A5 (2026-12-03): the shipped v0.3.0 binaries self-report `"version": "0.2.0"`.** The tag carries `CLI_VERSION = "0.2.0"` — main was bumped to 0.3.0 *after* the release build, so all five assets embed the old string (probed: `hivv-linux-x86_64 --healthcheck` → `"version": "0.2.0"`). Impact is cosmetic-but-confusing: updates key off SHA256 (not version), but `hivv nodes`' VERSION column and any version comparison show 0.2.0 for frozen 0.3.0 installs. The A2 floor test now prevents it at the NEXT tag. **Next release: tag only after the bump, and re-probe the built asset before publishing.** Do NOT rebuild v0.3.0 in place — its checksums are now published (winget PR + tap).

## B. Security / consent follow-ups (relay v1 gaps)

| # | Task | Where | Pri | Notes | Est |
|---|------|-------|-----|-------|-----|
| B1 | ✅ DONE 2026-09-25: per-requester sliding-window limiter — 10 creates/min + 120 polls/min, `Retry-After`, other visitors unaffected (tested: 10×404 then 429) | `api/routes/relay-routes.js` | 🔴 | | |
| B2 | ✅ DONE 2026-09-25: `relay.getJobOwner()` + HTTP GET binds result to `x-visitor-id` (403 to thieves via HTTPS; localhost bypasses because the router reads in-process — tested) | `relay-routes.js` | 🟠 | | |
| B3 | ✅ DONE 2026-09-28: relay concurrency cap + max_tokens wired via `gateway_config` (`relay` key); `router.loadConfig` calls `relay.setConfig()` on the `relay` key; `gateway_config` row added with defaults (2/2000/500/90s). Code no longer has hardcoded relay limits. | `router.js` loadConfig, `relay.js` setConfig, `gateway_config` row | 🟡 | | ✅ |
| B4 | ✅ CLOSED 2026-09-25: unit was already gone from disk (verified `systemctl cat` → no such file). Also verified: ashy's `hivv-agent.service` (user unit) enabled + `Linger=yes` → node auto-starts on reboot; systemd Main PID matches the pid file | — | 🟠 | | 0m |
| B5 | ✅ DONE 2026-12-05: IN-FLIGHT relay jobs persist — queued+running written to `api/data/relay.json` (debounced 250ms, chmod 0600, `HIVV_RELAY_FILE` override for tests), restored at module init, TTL-filtered on load (an expired job is never resurrected). Finished jobs LEAVE the file: history nobody can act on, and a completed test run can never seed the next boot with stale capacity. `api/tests/relay-persist.test.js` (2) | `relay.js` | ✅ | | ✅ |

## C. v2 feature follow-ups (each explicitly deferred from a plan section)

| # | Feature | Plan ref | What's missing | Est |
|---|---------|---------|----------------|-----|
| C1 | ✅ DONE 2026-09-25: rank-up celebration | #1.4 | live in `hivv up` via `_celebrate_rank_up()` (tested worker→scout banner) | ✅ |
| C2 | ✅ DONE 2026-09-28: honey multipliers via `hivv_hive_events` table (5 seeded events: golden-weekend ×1.5, new-moon ×2, hivv-anniversary ×3, first-of-month ×2, full-moon ×1.5); `GET /api/hive/events` returns active + upcoming events + current multiplier; honey sweep applies multiplier to job+token honey (not online-minute loyalty); multiplier cached 60s; `hivv events` CLI shows active + upcoming events with multiplier. Per-node opt-out table `hivv_event_participation` ready. **CLI BUILT 2026-11-29** (was the TODO): `hivv events [--json]` — multiplier headline, active + up-next lists, honest empty state; `tests/test_events_cli.py` (5); PR #46 | #1.6 | | ✅ |
| C3 | ✅ DONE 2026-09-28: `hive-mind --json` (full JSON output: question, brains, answers+verdict), `--quiet` (verdict-only, skips per-brain output), `POST /api/hive/log-feature` endpoint, migration 012 adds `feature` column to `usage_logs`, UsageTracker accepts `feature` param, CLI fires fire-and-forget log on completion | `hivv-cli.py` cmd_hive_mind, `honey-routes.js`, `usage-tracker.js`, migration 012 | #2.5 | | ✅ |
| C4 | ✅ DONE 2026-09-28: `hivv_tips` table (13 seeded tips with `shown_count/click_count`); `GET /api/tips` returns all tips with CTR%; `POST /api/tips/log` increments shown/clicked; CLI `_print_tips()` fires fire-and-forget shown-log per tip; `hivv tips` command shows bar chart + CTR%; subparser + dispatch in CLI. `GET /api/tips` confirmed 13 tips, totals all 0 (fresh DB) | `routes/tips-routes.js`, `server.js`, `hivv-cli.py` | #4.4 | | ✅ |
| C5 | Bee-card: PNG rendering (`sharp`/`resvg`), `/wall` page, per-node card opt-in flag | #6.1/#6.4 | cards currently public SVG for ANY node id — add consent | 3h |
| C6 | ✅ DONE 2026-09-27: `gateway_config.routing` loaded by `router.loadConfig` (jitter, unknown_tps, quality_weights) — shipped with hivv OS §2 | #7.2 | | — |
| C7 | ✅ DONE 2026-09-28 (charts): p50/p95 latency CHARTS shipped (overview `chart-latency`, from `/api/hive/timeline`); health-history + tokens-per-model charts also live. **✅ delta DONE 2026-12-03:** the "📈 vs prior 7d" pulse tile — `_refreshDelta()` fetches `timeline?hours=336`, splits day/hour buckets into two 7-day windows at `now − 7d`, request-weighted so a busy day counts more, and shows the speed delta colored (green/red, <1% = dim noise) with `43 → 48 t/s · avg p95 1400 → 1250 ms` beneath. Honest nulls: a window with no traffic reads **—** with "needs two weeks of traffic", never 0%. Rides the existing 30s cadence (the timeline is cached 20s server-side). | #7.4–5 | ✅ | 1h | ✅ |
| C8 | ✅ DONE 2026-09-28: `models/index.json` written on `llm pull-gguf` success (both huggingface-cli and wget paths); `_llm_detect` reads it and shows indexed GGUF models with size + serve command; index stored in `~/.local/share/hivv/models/index.json` | `hivv-cli.py` cmd_llm_pull_gguf, _llm_detect, _read_models_index, _write_models_index | P0.1.5 | | ✅ |
| C9 | ✅ DONE 2026-09-28: `GOAL_TITLES[]` array (12 rotating weekly titles); sweep UPDATE now also sets `title` + `title_index` (ISO week % length) on weekly reset; migration 013 adds `title_index` column; **Also:** `_resetGoalIfNeeded()` independent weekly check (fires even with zero jobs — no longer lazy). Verified: goal reset to "run more inference than ever before" for week 2026-09-28 | `lib/honey.js` GOAL_TITLES + sweep UPDATE + `_resetGoalIfNeeded`, migration 013 | #6.3 | | ✅ |
| C10 | ✅ DONE 2026-09-28: `hivv nodes` now shows **TPS** (tokens/sec, EWMA from heartbeat deltas) + **Ping** (RTT, CLI-measured, hub-cached 30s). TPS computed in honey.js sweep (zero extra calls); ping endpoint `GET/POST /api/control/ping` (one HTTP call per display, cached for all clients); nodes endpoint cached 10s (1000 concurrent =1 DB query per 10s); rate limiter 60 req/min per IP; `hivv ping` posts results to hub cache. Migration 015 adds `tokens_per_sec`/`avg_ping_ms` columns | `honey.js`, `routes/control-routes.js`, `hivv-cli.py` cmd_nodes + cmd_ping, migration 015 | #7.4 | | ✅ |
| C11 | ✅ DONE 2026-11-14: **LLM-reviewed upgrades** — every CLI update (manual `hivv upgrade`, 5-min auto-loop, inbox push) runs pre-apply review: `_upgrade_static_scan` (danger patterns on added diff lines: pipe-to-shell, rm -rf system paths, reverse shells, secret exfil, new-host allowlist) → local LLM vote (`_local_brain_urls`: HIVV_LOCAL_ENDPOINTS → _detect_local_ai → 2s probe of :8090/:1234, thinking-off + reasoning_content fallback) → hive fan-out vote (`_review_hive_brains`, distinct families, excludes self) → thin-suspicion confirmation round (clean static scan + single flag → adversarial re-ask; retract → OK). Verdict: critical/high static OR majority-suspicious → **block + hub incident** (`upgrade_suspicious`), healthcheck/rollback failure → `upgrade_failed`. Hub: `POST/GET /api/hive/upgrade-reports`, `hivv_upgrade_reviews` table (migration 017), report-once dedup per (node,sha,action)/24h + known-node-only incidents. CLI: `--show-review`, `--skip-review`, `--force`, `hivv upgrades [--flagged]`, per-sha 24h verdict cache. Stale output-capturing launchers self-heal (`_refresh_wrapper_if_stale`) + `/dev/tty` block-message fallback (old wrapper's `set -e` swallowed non-zero-exit output). Verified live: static-only block (evil.py), brain block + confirm retract, force-apply, skip-review, brainless auto path, dedup, 63/63 node tests | `hivv-cli.py` review engine, `honey-routes.js`, migration 017 | new | | ✅ |
| C12 | ✅ DONE 2026-11-14: **CPU/GPU display** — `_short_cpu` (`Intel(R) Core(TM) i7-10700 CPU @ 2.90GHz` → `i7-10700 @2.9G`), `_short_gpu` (`NVIDIA GeForce RTX 3050` → `RTX 3050 3/6GB 0%`, +N multi-GPU), `_cpu_model` ARM/macOS/Windows fallbacks (`Model`/`Processor`/`Hardware` keys, sysctl, PROCESSOR_IDENTIFIER, uname.machine), `cpu_freq_mhz` now actually collected (sysfs scaling_cur_freq → /proc/cpuinfo cpu MHz) + forwarded by hub (`orchestrator.registerNode`, `control-routes system.cpu_freq_mhz`), humanized heartbeat ages (s/m/h/d instead of `3904253s ago`), empty cpu_model → `?` instead of blank | `hivv-cli.py`, `control-routes.js`, `orchestrator.js` | user report | | ✅ |
| C13 | ✅ DONE 2026-11-14: **masjid 3h-outage post-mortem + fixes** — six chained bugs: (1) `Linger=no` → user manager (and agent) died when the last session closed; (2) daemonizing `hivv start` ExecStart under `Type=simple` → systemd killed the cgroup ~1s in → 10s crash-loop since Sep (restart counter 73+); (3) `cmd_agent` start wrote a FRESH state dict → wiped `node_secret` on every restart/execv → hub (by design) never re-issues to `secret_seen` bees → **inbox 403 forever** (repair/policy/update-push silently dead); (4) startup-register path DISCARDED the hub's `node_secret` response; (5) `GET /api/control/nodes/:id` (public) spread the raw node incl. `secret`+`hw_id`+`token` — defeating node-auth entirely; (6) repair HMAC: hub signed `JSON.stringify(ops)` (insertion order) vs bee `sort_keys=True` → every multi-key (`cli_update`) plan failed. Fixes: agent state merge+atomic write (`read_state`→`{}` + fresh dict was the wipe), linger+unit validation in self-repair (rewrites broken units, enables linger), hw_id-proven secret **re-issue on register** (recovery for already-bricked bees) + startup adoption, credential strip on the public node endpoint, `sortedJson` canonical signer. Plus review calibration: vote-only suspicion (clean static scan) now ALWAYS gets the adversarial confirmation round — two 0.5B brains vetoing on vibes must cite concrete evidence (masjid/yalla false-blocks resolved). Verified: 3/3 bees online+latest, all inboxes HTTP 200, stale plans deliver→reject-stale→report→ack, 63/63 api tests | `hivv-cli.py` (cmd_agent/read_state/cmd_stop/cmd_start/_review_update), `server.js` register, `control-routes.js` nodes/:id, `inbox-routes` (concurrent), `node-auth.js` (concurrent) | | | ✅ |

## D. Known tech debt (AGENTS.md — increasingly load-bearing)

| # | Issue | Why it matters now | Est |
|---|-------|--------------------|-----|
| D1 | ✅ DONE 2026-09-28: honest token counts. `usage-tracker.estimateFromCompletion()`/`static fromUsage()` now prefer the provider's REAL `usage.prompt_tokens`/`completion_tokens`; streaming paths count actual SSE content-chunks (`router.js` local/custom/relay already did; added counting to `providers.js` cloud-stream + `router.js` local-provider-key pipe). Fallback heuristic upgraded from `chars*0.25` to a BPE-ish word/punctuation counter (~2× denser for code/JSON). **Also:** `/api/chat` (the main CLI endpoint) previously logged NOTHING to `usage_logs` — now logs both stream + non-stream (fire-and-forget, no TTFB impact). Verified live: non-stream usage=18/6 exact, stream out=16 measured chunks | honey's "1 per 100 tokens" & all cost reports inherit this | ✅ |
| D7 | ✅ DONE 2026-09-28: `perf.js` flush shipped CUMULATIVE samples/ok/err as deltas → DB counters inflated every 30s (ashy showed 31k phantom errors, 59k samples). Now tracks `fSamples/fOk/fErr` and ships true deltas; migration 010 reset the inflated counters. EWMA tps/latency were already correct (absolute) | routing/dashboard ok-err ratios were garbage | ✅ |
| D8 | ✅ DONE 2026-09-28: migration `010_usage_audit_indexes.sql` — added `idx_usage_logs_visitor` (guest quota COUNT + login-merge UPDATE), `idx_hivv_grants_principal_status` (`hivv approve --list`), `idx_hivv_audit_grant` (grant correlation) + ANALYZE | high-frequency queries were seq-scanning | ✅ |
| D2 | ✅ DONE 2026-09-28: Redis connectivity test only. `npm install redis` in api/; `lib/redis-test.js` with `testConnection()` (PING localhost:6379 or REDIS_URL); `GET /api/health/redis` returns `{status:'not_configured'}` when REDIS_URL absent (correct — sessions remain in-memory). **Sessions migration NOT attempted** per user directive. Future: set REDIS_URL + migrate sessions | `lib/redis-test.js`, `server.js` | sessions still in-memory; connectivity verified | ✅ |
| D3 | ✅ DONE 2026-09-28: `tests/integration.test.js` — 19 smoke tests covering health, policy eight-tuple, capabilities, audit verify, sandbox status, hive goal/timeline/perf/leaderboard, relay stats/volunteers/log-feature/jobs, chat completions, control nodes/metrics, models. All 19 pass against live gateway | `api/tests/integration.test.js` | CI workflow exists for binaries but no test gate | ✅ |
| D4 | Single Node process, no clustering | fine at current load; revisit with growth | 4h |
| D5 | ~~Caddy compression vs SSE~~ ✅ **VERIFIED 2026-09-25:** 54 SSE frames streamed live through `https://hivv.org/api/chat` | fine as-is | — |
| D6 | ✅ CLOSED 2026-12-05 (the row was half-stale): the roster ALREADY persisted (`api/data/nodes.json` loads at boot) and the inbox ALREADY persisted (`inbox.json`, debounced) — the only in-memory half was the relay, shipped with B5. "A gateway restart marks nodes stale" stays BY DESIGN: the heartbeat is the truth and `isLive` reads heartbeats, not labels (a rehydrated roster must not answer "alive" for a week-old bee) | — | ✅ | | ✅ |
| D9 | Stray `056.sql` sitting at the REPO ROOT — a duplicate of `api/migrations/056_ai_key_access.sql`, added by `0c03e01` (2026-12-04). Nothing reads it: deploy applies only `api/migrations/*.sql`. | A second copy of a migration invites someone editing the wrong one, and it drags FILE_INDEX/TESTMAP churn on every refresh. `diff` it against the real file first — if identical, delete. | 5m |
| D10 | The macOS `unit tests` leg is RED ON EVERY PR **and is not a required check**, so it fails invisibly. Two stable failures: `tests/test_install_handoff.py::TestBashWrapperGatesPython::test_missing_python3_fails_loudly_with_the_commands` (`public_html/hivv: line 149: grep: command not found` — the hermetic-PATH fixture builds a fake PATH without `grep`, and the wrapper's absolute-python3 fallback lands in `cli_is_healthy` where `grep` isn't in that PATH) and `tests/test_verify_drift.py::TestVerifyCommand::test_verify_passes_on_this_repo` (flakes under parallel load). Required checks are ONLY `unit tests (ubuntu-latest)` + `clone-and-run (ubuntu-latest)`; PRs #134, #135, #136 all merged with macOS red. | A permanently red leg HIDES a genuine macOS-only regression — nobody can tell new breakage from the standing noise. Fix the PATH fixture (put `/usr/bin` on the fake PATH) and/or make the leg required once it is green. Found while shipping PR #136 (2026-12-05). | 1–2h |

## E. Verified-done today (no action — context for next session)

- ✅ LICENSE file added (was missing; README links it)
- ✅ Backlog written + linked from HIVV_PLAN.md / AGENTS.md

- ✅ All syntax checks: 9 JS files, CLI py_compile, both shell installers, dashboard `<script>` block
- ✅ Migration 007 applied to live DB; tables `hivv_node_stats/honey_events/model_perf/relay_jobs/hive_goal` live
- ✅ Honey accruing for all 3 bees (ashy/yalla/masjid), ranks/streak/leaderboard work
- ✅ `X-Hivv-Answered-By` receipts on stream + non-stream; perf EWMA recording real traffic
- ✅ Relay round-trip proven: hub→inbox→agent local Gemma→result posted ("RELAY-OK")
- ✅ Volunteer consent gate FIXED mid-session (capability no longer implies opt-in; only ashy volunteers)
- ✅ `hivv` wrapper execs (live streaming); hive-mind fans out + judges; share cards serve SVG
- ✅ `pm2 save` done; `pm2-asher.service` enabled → survives reboot; hub serves updated files (sha parity checked)
- ✅ All 3 nodes auto-updated to CLI `0.2.d89df64e` via inbox push
- ✅ **Status page accuracy (2026-09-28):** `servedModel` tracked in router returns + all logRequest calls — activity stream shows the actual model served (e.g. `gemma-4-E2B-it-Q4_K_M`), not the stale client-requested name (`gemma-3-27b`). `latency_5m` computed server-side in a true 5-minute window (was: avg of last 6 rows of any age mislabeled "5m"). Nav styled properly (was unstyled raw links). Tokens label honest ("via hub"). `GET /api/public/models` now shows real models from hive bees, not empty provider catalogs.
- ✅ **Database browser (2026-09-28):** `api/routes/database-routes.js` — strict server-side whitelist of 11 public tables. Sensitive tables (users/sessions/keys/audit/usage) → 403. `database.html` renders with no 404s. SQL injection safe (identifiers from whitelist constants only). Limit clamped 1..100.
- ✅ **Honey goal C9:** `_resetGoalIfNeeded()` independent weekly check (no longer lazy — fires even with zero jobs). Title rotation with 12-week cycle. Verified: goal reset to "run more inference than ever before" for week 2026-09-28.
- ✅ **Ops cleanup (2026-09-28):** ghost `llama-server.service` NRestarts cleared (1131→0). 8 orphaned `_agent` processes killed (kept 1 systemd-supervised). `_llama_start_guard` hardened to skip `not-found` units. `pm2 save`d.

## F. hivv OS follow-ups (shipped v1 2026-09-27 — plan in HIVV_CAPABILITY_POLICY_PLAN.md)

| # | Task | Where | Pri | Notes | Est |
|---|------|-------|-----|-------|-----|
| F1 | ✅ DONE 2026-09-28: `_resolveDelegationChain(principal)` resolves agent→parent chains up to HIVV_DELEGATION_MAX_DEPTH (default 3); `gate()` now resolves delegation at start, evaluates policy against `effectivePrincipal`; `delegation_chain` included in audit action; grants keyed to effective principal; audit records immediate actor. `listDelegations()`, `createDelegation()`, `revokeDelegation()` + routes: `GET /api/policy/delegations[?agent=]`, `POST /api/policy/delegations`, `DELETE /api/policy/delegations/:id`. Delegation CRUD verified (create/list/revoke all work) | `api/lib/policy.js`, `routes/policy-routes.js` | 🟡 | | ✅ |
| F2 | ✅ DONE 2026-09-28: MAYBE → PUSH. `policy.setNotifier()` fires on `requestGrant`; server.js broadcasts an `approval_request` into every online node's inbox; CLI `_dispatch_inbox_message` stashes it (`~/.local/share/hivv/approvals.json`) and `hivv up` nudges ("N action(s) await a human"). Verified live: hub log "broadcast to 3 node inbox(es)", agent.log `inbox[approval_request]`, `hivv up` nudge. High-risk caps (coding.execute/financial/physical) now require an ADMIN to approve — self-approve returns 403. **Owner-targeting (2026-09-28):** CLI now sends `x-hivv-node`; the gate threads it to `requestGrant`→notifier, which PUSHes to the OWNER's node inbox first (`pushed to owner inbox ashy`) and only broadcasts to all online nodes when the origin is unknown (web visitors) — verified both paths + once-grant consumption + audit `ok:true` | `api/lib/policy.js`, `api/server.js`, `api/routes/policy-routes.js`, `hivv-cli.py` | — | | ✅ |
| F3 | ✅ DONE 2026-09-28: `coding.execute` sandbox backend. New `api/lib/sandbox.js` (docker preferred → bwrap fallback → refuse): `--network=none` (zero egress), `--memory/--memory-swap` 256m, `--cpus` 0.5, `--pids-limit` 64, `--read-only`+tmpfs, `--cap-drop=ALL`, `no-new-privileges`, default seccomp, `--rm` (ephemeral), hard watchdog timeout (SIGKILL). Gated route `POST /api/sandbox/exec` (+ `GET /api/sandbox/status`), CLI `hivv exec '<code>' [--lang python|bash|node]`. Registry `coding.execute` deny→**ask** (migration 011) so every run is MAYBE→admin-approve→sandboxed→audited. Verified: `print(6*7)`→42, egress blocked (OSError), root read-only, /tmp writable, timeout→exit 137 | `api/lib/sandbox.js`, `api/server.js`, `api/migrations/011_sandbox_exec.sql`, `hivv-cli.py` | — | | ✅ |
| F4 | ✅ DONE 2026-09-28: relay job creation now gated through `policy.gate({capability:'reasoning',principal:visitorId,transport:'relay'})` before creating job; DENY → 403, ASK (no grant) → 202, ALLOW → proceeds. Rate-limit + volunteer-check still apply. Policy check fires before node existence check. | `routes/relay-routes.js`, `lib/policy.js` | 🟡 | | ✅ |
| F5 | ✅ DONE 2026-09-28: `hivv_audit_snapshots` table (year, month, row_count, first_id, last_id, head_hash, signature, created_at); `_getSigningKey()` from HIVV_AUDIT_SIGNING_KEY env (ephemeral fallback); `_signSnapshot()` HMAC-SHA256; `_takeMonthlySnapshot()` snapshots previous month, skips if exists; `_pruneAuditChain()` removes rows older than oldest snapshot (keeps ≥3 months); `startAuditSweep(24h)` wired into `init()`; `GET /api/policy/audit/snapshots` returns snapshots + re-verifies signatures. Gateway logs confirm sweep started. Snapshots endpoint returns empty (fresh chain — correct) | `api/lib/policy.js`, `api/routes/policy-routes.js`, migration 014 | 🟡 | | ✅ |
| F6 | WHEN/WHERE/DATA-redaction rules: stored in schema, evaluator still ignores (by design, v1) | `policy.js` `_ruleMatches` | ⚪ | don't build until asked | — |
| F7 | ✅ DONE 2026-09-28: tools-share survives restarts. Agent re-announces `tools`+`tools_port` in EVERY register + heartbeat (`_shared_tools()` probes the local server); hub `registerNode` preserves prior tools when a re-register omits them and `updateHeartbeat` applies them (empty array = un-share). Verified: all 3 bees (ashy/yalla/masjid) now advertise time/calculate/fetch/search/sysinfo; `web.fetch` routes to a node and returns data (was 404). Also hardened `toolToCap`: unknown tools no longer default to allow-tier `local.computation` — they map to `tool.<name>` → resolve null → MAYBE; explicit coding.execute/exec/shell/run→coding.execute | `hivv-cli.py`, `api/lib/orchestrator.js`, `api/lib/capabilities.js` | — | | ✅ |
| F8 | ✅ DONE 2026-09-27: perf split by transport (`hivv_model_perf.via`, migration 009) — relay tps (which includes queue+poll wait) no longer poisons direct routing; bees self-report direct throughput (`POST /api/hive/perf-report`, ≥8-token samples only); CLI lottery = sqrt-weighted Efraimidis-Spirakis over direct rows, relay-only & recently-failed bees deprioritized, self-node → 127.0.0.1. Fixed ashy 5.5→46 t/s mislabel; fixed legacy empty-answer swallow in direct non-stream path | `perf.js`/`router.js`/`honey-routes.js`/CLI | — | — | ✅ |
| F9 | OPS: yalla's ollama refuses LAN (11434 closed to hub) — set `OLLAMA_HOST=0.0.0.0` + `hivv firewall --apply --mode lan` on yalla; until then hive treats it relay-only (correct behavior) | yalla box | 🟠 | user action | 5m |
| F10 | ✅ DONE 2026-09-28: routing-honesty fixes. (a) `_scoreTargets` skips error-only perf rows (`ok===0`) and `latency<=0` — a dead bee's 0ms/0tps row no longer wins `mode=fast` (was scoring yalla 403 on a failed direct probe). (b) `perf.record` seeds EWMA on first SUCCESS, not first sample, so a leading error can't drag tps/lat toward 0. (c) direct-local latency clock starts BEFORE `await fetch` — non-streaming completions were recording `latency_ms=0` (fetch resolves post-generation), so genuinely-fast localhost looked "unknown" to fast-mode; now records real ~225ms. (d) `X-Hivv-Policy` receipt header added to BOTH non-streaming chat paths (`/v1/chat/completions`, `/api/chat`) — was stream-only. Verified: fast-mode dry-run now ranks measured localhost (score 89) above unmeasured/error bees | `api/lib/router.js`, `api/lib/perf.js`, `api/server.js` | — | — | ✅ |

## Suggested next session order

1. A1→A2 (GitHub + first tagged release) → unblocks A5/A6, then A8 frozen self-update can be tested for real
2. A7 Windows VM test
3. C5 bee-card PNG + consent
4. D2 Redis sessions (set REDIS_URL + migrate sessions)
5. D4 clustering (when load demands it)
6. D6 orchestrator state persistence (nodes.json + relay in-memory → DB)

*(B1, B2, B4, C1, D5, LICENSE — closed 2026-09-25. B3, C3, C8, C9, C2, C4, D1, D2, D3, D7, D8, F1, F2, F3, F4, F5, F7, F8, F10 — closed 2026-09-28.)*

## G. Ops cleanup done 2026-09-28 (this session)

- **Phase-1 streaming audit (no change needed):** wrapper `exec`s (no buffering), CLI flushes per token on both direct + hub SSE paths, Express `compression` skips SSE/chat, Caddy `flush_interval -1` on all `/api`,`/v1`,`/stream` proxies (no `encode`). Measured live: TTFB 40–55ms through `https://hivv.org`, tokens stream frame-by-frame.
- **Duplicate agent processes:** found **9** `hivv-cli.py _agent` procs on ashy — 1 legit (systemd user `hivv-agent.service` Main PID) + **8 orphans (ppid=1)** from a ~20h-old restart storm, causing the repeated `[ORCH] Node re-registered: ashy` + duplicate inbox polls. Killed the 8 (graceful SIGTERM), restarted the unit → single clean agent, `agent.pid` == systemd MainPID, NRestarts=0.
- **Ghost `llama-server.service`:** system-scope duplicate was `not-found/inactive/dead` but systemd still held `NRestarts=1131` from a past port-war crash-loop (the exact AGENTS.md "never duplicate system-scope" failure). Cleared via `reset-failed`+`daemon-reload` (→0). Canonical user-scope `llama.service` healthy on 127.0.0.1:8080 (/health 200). Hardened CLI `_llama_start_guard` to skip `not-found` units so doctor stops falsely reporting "✓ started" for ghosts.
- **Smoke check:** `pm2 save`d (12 online); ports 3011/8080(localhost)/5432/443 correct; `GET /api/policy/audit/verify` → `{"ok":true}` (64 rows) via localhost AND public HTTPS after all gated sandbox/approval tests.

## H. Live Command Center upgrade (2026-09-28, this session)

Backend: new `GET /api/hive/timeline?hours=N` (`honey-routes.js`) — aggregated time-series from
`usage_logs` (requests, tokens, p50/p95, avg tps, success% per bucket + model/endpoint mix + totals),
cached 20s, public, no PII. Bucket size auto (minute/hour/day, ≤~120 points).

Frontend (`command-center.html`, reuses Chart.js/D3/Leaflet + existing design tokens):
- Overview: **live pulse strip** (5 animated count-up KPIs), **live request ticker** (deduped slide-in
  from `/api/public/activity`, 5s), real **throughput** (req bars + tokens line), **latency p50/p95**,
  **model-mix donut**.
- Hive: **goal radial ring** + animated bar, **bee speed-race** (measured t/s), **honey-bar leaderboard**.
- Policy: **verdict-mix donut**, **hash-chain visualizer** (linked audit blocks, head pulses, "✓ N linked").
- Nodes: **GPU wall** (radial util gauges + VRAM bars + temp), live-refresh while visible.
- Health/Costs: fixed the two canvases that were never initialized (health history + tokens/model bars).
- Fixed pre-existing null-ref (`m-tokens` cards removed but still referenced); p95 KPI = latest bucket tail.

Verified headless (Chromium/Playwright): **0 page errors**, all 6 charts render, ticker/race/gauges/chain
populate with real data across overview/nodes/hive/policy/health/costs.

## I. Access tiers & free-area economy (2026-11-14 — plan in HIVV_ACCESS_PLAN.md)

> Vision: every node serves a FREE hive tier + OWNER private keys; busy → free refused,
> private prioritized; owners can SELL private access; owners visualize + cap the free
> area (LLM time / GPU / CPU). yalla's keyed-LLM incident (same day) proved the rule:
> access policy belongs in the shim, never in llama itself.

| # | Task | Phase | Pri | Notes | Est |
|---|------|-------|-----|-------|-----|
| I0 | yalla bridge: agent key-file auth (detect + local brains) + hub `ai_keys` attach in `getAllEndpoints` | P0 | 🟠 | the "B path" from the yalla discussion; unblocks yalla's GPUs/votes without removing asher's key | 2–3h |
| I1 | hive-free credential: hub-signed rotating token pushed via inbox (HMAC/ttl/revocable, repair-plan pattern); `free:` principal class in policy | P1 | 🟡 | every bee holds it → R1/R5 | 1d |
| I2 | shim admission: free budget + busy watermark → `429` for free tier; router busy-skip (extend relay `node busy` to direct path) | P1 | 🟡 | R2; heartbeat already carries available_capacity/active_jobs | 1d |
| I3 | `hivv serve` CLI knobs + Command Center **free-area panel** (per-bee budget bar, busy state) + `hivv node` quota line | P2 | 🟡 | R4; reuses dashboard tokens/charts | 1d |
| I4 | private keys: `hivv key issue <who> --quota --priority [--price]` · ai_keys rows · shim enforcement · policy audit-chain on issuance | P3 | ⚪ | R2/R3 | 1–2d |
| I5 | sell access: hub marketplace listing + honey spend/earn ledger (honey v2) + owner earnings dashboard | P4 | ⚪ | R3; honey-only for v1 (no payment processing) | 2–3d |

Decisions blocking I1/I2 defaults: D1 honey-only currency? · D2 free default budget ·
D3 private-under-load floor · D4 anonymous stays hub-relayed-only · D5 land the access
gate in the active `hivv dial` codepath (other session), don't fork — see plan §6.

## J. Personal models & scoped access (2026-11-27 — plan in HIVV_PERSONAL_MODELS_PLAN.md)

> The ask: connect a personal Gemma / free "muse" to hivv.org — no paid plan, must just
> work, and must only take effect when **I** talk to hivv.org. Research ledger (free-tier
> landscape, three doors, P1–P6 leaks) lives in the plan doc; the four key ideas are K1–K4.

| # | Task | Where | Pri | Notes | Est |
|---|------|-------|-----|-------|-----|
| J1 | ✅ DONE 2026-11-27: **K1 — `selectKey` fallback ownership leak FIXED.** Fallback now relaxes the MODEL pin only, never ownership: a private key (`user_id` set, `is_shared=false`) can no longer be spent by other users / anonymous visitors through the catch-all at old router.js:1175. 10-test regression suite (`api/tests/key-isolation.test.js`) incl. "donated + is_shared stay hive-wide by design"; TESTMAP regenerated (86 test files); route-factors + traffic-count (48) green | `api/lib/router.js` selectKey, `api/tests/key-isolation.test.js` | 🔴 | P1 / K1 | ✅ |
| J2 | ✅ DONE 2026-11-27: **K2 — honest + guarded key donation SHIPPED.** (a) `validateDonation` + `noteDonorKey` wired into `POST /api/keys/donate` — provider allow-list, key sanity (short/long/PEM), endpoint SSRF check, 5 keys/donor/day, cap defaults were all DEAD CODE, now live; (b) shared-row mutation GONE — endpoint stored per-key on `ai_keys.api_endpoint`, one donor can no longer redirect everyone's keys of that provider; (c) `hivv add --personal` (+`add-ai` alias) binds a key to a VERIFIED identity — new `keyScopesOf()` in server.js: session → `user:<id>`, SIGNED cookie → `visitor:<id>`, proven x-node-secret → `node:<id>` (the spoofable `x-visitor-id` is deliberately never a scope) — stored in new `principal` column (migration 036); anonymous `personal:true` → `401 IDENTITY_REQUIRED` with a fix-it hint; (d) honest CLI output: donation now prints **SHARED — every bee can spend this** + caps + the `--personal` escape hatch; personal prints bound-to; custom `hivv add --help` entry added; (e) caps ENFORCED at last: `selectKey` consults new `keyOverBudget()` windows (rolling hour / UTC day) and a spent key steps aside for the next candidate; (f) **ops find along the way**: the gateway process had an EMPTY `HIVV_ENCRYPTION_KEY` (no `api/.encryption-key` file, pm2 dump `''`) → `encryptKey` threw → **the whole key-write path was broken before this session**; generated the key file (0600, gitignored), restarted via `ecosystem.config.js --env production`, `pm2 save` (dump chmod 600). Verified LIVE: donation returns caps+honest message · `hivv add --personal` from this box binds `node:ashy` · DB row shapes correct · test rows deleted · live chat still streams with receipts. Tests: `api/tests/key-donation.test.js` (18: validation matrix incl. SSRF mock, donor limit, personal-vs-donation caps, spend windows, **5 LIVE zero-write rejection probes**) + `tests/test_add_personal.py` (5: flag on both spellings, SHARED copy, personal copy, 401 hint, interactive menu) + `key-isolation` →16 (10 K1 + scope bindings, multi-scope login-after-bind, spoof-proof, budget) · full `node --test` **520/520** | `api/server.js` donate+keyScopesOf, `api/lib/key-donation.js`, `api/lib/router.js` selectKey, `api/migrations/036_ai_keys_principal.sql`, `hivv-cli.py` cmd_add | 🟠 | P2/P3/P4 · K2 | ✅ |
| J3 | ✅ DONE 2026-11-27: **K3 — per-principal route defaults SHIPPED** (no migration needed — storage is `gateway_config.routing.principal_defaults`, riding the SAME `loadConfig` merge the weight tables use). Applied in `routeWithFailover` **per-field**: a stored default fills ONLY fields the request left out — an explicit `--mode` always wins, and your stored `privacy` safety-net SURVIVES an explicit mode. Identity = verified scopes only (session · signed cookie · proven node secret). API `GET/PUT /api/prefs` (403 `NO_IDENTITY` without a verified scope; PUT validates mode/privacy before touching storage) + CLI **`hivv prefs [show|set MODE|privacy P|self BEE…|clear]`** (dispatched, help-table entry, dies loud on unknown action). CORS gained `PUT` (policy PUT needed it too). Tests: `api/tests/route-prefs.test.js` (12: default lookup incl. strongest-first + garbage-ignored, **routeWithFailover application + explicit-wins**, 4 LIVE: NO_IDENTITY, signed-cookie round-trip set→read→clear, 400-without-body, self dry-run) + `tests/test_prefs_cli.py` (10: dispatch, offline help, every action's exact body, NO_IDENTITY hint, unknown-action dies with usage and NEVER chats). LIVE: `hivv prefs` show/set/clear through https://hivv.org as `node:ashy` | `api/lib/router.js` routeDefaultFor, `api/routes/prefs-routes.js` (new), `server.js`, `capability-routes.js`, `hivv-cli.py` | 🟡 | P6 / K3 | ✅ |
| J4 | ✅ DONE 2026-11-27: **K4 — `privacy: 'self'` SHIPPED — the "only when I talk" switch.** Accepted everywhere privacy is (route body, client override list, dry-run preview + order). Enforced at THREE points: `tryLocalAI` (filter applied AFTER the preferred-name pin so a pin can't reach around it), `_tryRelay` (relay crosses NAT → own bees only), cloud (the existing `privacy !== 'any'` gate). Ownership = **proven `node:<id>` scope** (x-node-secret) ∪ **claims via `PUT /api/prefs {self_nodes}`** (`routing.self_owners`, claims must name an existing bee — typos 404); no verified scopes → hub-local only, NEVER "everything". Dry-run `routePreview` takes `keyScopes` (capability-routes injects `keyScopesOf`) so `?privacy=self` shows exactly the caller's allowed world. **LIVE PROOF**: cookie-scoped `privacy=self` pref → chat answered `localhost/gemma-4-E2B (direct)` instead of the usual masjid → pref cleared. Tests: `route-prefs.test.js` K4 units (node scope, claims incl. not-mine, filter keeps hub-local + mine, anonymous = local-only) + preview contrast (self vs any) + LIVE dry-run | `api/lib/router.js` selfAllowedNodes/filterSelfTargets, `prefs-routes.js`, `capability-routes.js` | 🟡 | P6 / K4 | ✅ |
| J5 | **Policy decision:** direct routing ignores `volunteer` (router.js:1248–1274) and the public roster exposes `ip`/`lan_ip`/models (control-routes.js:156) — decide: volunteer-gate `getAllEndpoints`? honour `visibility: private` in the roster? (Relay is already gated; this is the direct-path half) | `api/lib/router.js`, `api/routes/control-routes.js` | 🟡 | P5 | 2h + call |

## R. Feedback reply loop (2026-11-27 — the READ side shipped, the WRITE side is open)

The submission surface landed (`tests/test_submission.py`, 41): an AI can file a bug from
OpenCode via the MCP `feedback` tool, both skills document the doors, and `hivv feedback`
is the obvious alias. **The read side of the reply is done too** — `GET /api/feedback` now
SELECTs `review_notes` + `updated_at` and both CLI listings print `↳ reply:`.

**What is still missing is the ability to ANSWER.** Today nothing on this box ever writes
`hivv_feedback.review_notes` or moves its `status`, so a report can be filed and read but
never answered. Pinned as an xfail in `tests/test_submission.py::test_the_reply_write_path`
— it becomes a real assertion the moment somebody builds the write side.

| # | Task | Where | Pri | Notes | Est |
|---|------|-------|-----|-------|-----|
| R1 | ✅ DONE 2026-11-27: **The reply writer.** `PATCH /api/feedback/:id` sets `status` and/or `review_notes`, plus `reviewed_at`/`reviewed_by`/`updated_at`. Admin-gated by the control-route rule (admin session · control token · loopback). Empty body → 400; a status outside the lifecycle → 400 at the door rather than a CHECK-constraint explosion at INSERT. | `api/server.js` | 🔴 | | ✅ |
| R2 | ✅ DONE 2026-11-27: **The status lifecycle is driven.** `FB_STATUSES` (open · reviewed · in_progress · resolved · dismissed) is the same set the schema's CHECK allows, validated before the UPDATE; the CLI already prints the status and now prints the reply beside it. | `api/server.js` + CLI | 🟠 | | ✅ |
| R3 | ✅ DONE 2026-11-27: **One-report door.** `GET /api/feedback/:id` — the owner sees their own (404 to anyone else), an operator sees any. Plus `DELETE /api/feedback/:id` (admin only) so a submitter cannot quietly erase their own history. | `api/server.js` | 🟡 | | ✅ |
| R4 | ✅ DONE 2026-11-27: **The xfail is deleted.** `test_the_reply_write_path` became `test_the_reply_write_path_exists` (a real assertion), joined by `test_the_reply_round_trip` (file → read → answer → read → clean up, self-cleaning) and `test_a_stranger_cannot_read_or_answer_your_report` (through the PUBLIC door: 404 · 403 · 403 — and `X-Forwarded-For: 127.0.0.1` is NOT trusted as admin, which matters because the app sets `trust proxy`). 43 tests, no xfails. | `tests/test_submission.py` | 🟡 | | ✅ |

**✅ DONE 2026-11-29 (PR #45):** `hivv bug --file "what you saw"` hands the words to
`cmd_submit` while bare `hivv bug` keeps the research door it was built for (--client/--node
log study) — filing ADDED, never swapped in; empty `--file` dies with a usage line naming
the flag. `tests/test_submission.py` →46 (+3, zero network). The filing doors are now
`hivv bug --file` · `hivv submit` · `hivv feedback`.


## S. Custom neural networks / the model fleet (2026-11-29 — plan in `HIVV_NN_PLAN.md`)

The first session to measure what the hive could learn from instead of arguing about it.
Everything below is **benchmarked, not asserted** — the plan exists so the next builder does
not re-discover that data they assumed was missing was sitting in the database the whole time.

**Start here:** `HIVV_DATA_CATALOG.md` is GENERATED from the database (row counts + date
spans, stamped). **Read it before claiming HIVV has no training data** — this session claimed
that twice and was wrong both times (4,798 routing labels; 249,987 presence events).

### What landed

| # | Item | Where | Status |
|---|------|-------|--------|
| S1 | **15-family model catalog** — route · tool selector · injection guard · output-length · semantic cache · anomaly · visualisation · diffusion · siamese · attention recommender · vision · speech · temporal · tiny generative · feature discovery — each with its seam, training data and honest failure mode. **11 remain unclaimed**; NN-1 defers to HIVV-NET and NN-6 to HIVV-GUARD rather than duplicating them. | `HIVV_NN_PLAN.md` | ✅ |
| S2 | **Speed bench** (`scripts/nn-bench/`) — seven runtimes on the real 12-tool task. ONNX **0.995 macro-F1 @ 0.351 ms, 2 MB** vs a hand-written keyword floor of 0.885 and a 0.5B LLM at **0.168 @ 11.2 s**. The LLM row needed a hand-tuned prompt to reach 0.168; the NN sees **0 prompt tokens** vs the 2,116 the hub injects. | `scripts/nn-bench/bench.py` | ✅ |
| S3 | **HIVV-PULSE v0** — presence forecasting from 249,987 minute-level events over 65 days. **Persistence wins** (F1 0.959 vs model 0.953); hour-of-day climatology collapsed to precision 0.700 / recall 1.000. Printed by the tool, not buried. | `scripts/pulse/pulse.py` | ✅ |
| S4 | **Data catalog** — generated inventory (17 tables, measured counts/spans), 7 privacy laws, query recipes, and 5 GATHERING GAPS each naming its call site. Includes a CLOSED section for gaps that were *reported* but already fixed. | `HIVV_DATA_CATALOG.md` + `scripts/gen_data_catalog.py` | ✅ |
| S5 | **`tool_calls_total` now counted** — it existed only in `SLO_DEFS`, so `tool.availability` was measuring nothing. Bumped at the three run-it exits in `toolkit.js`; policy denials excluded on purpose. | `api/lib/toolkit.js` | ✅ |
| S6 | Catalog joined `scripts/refresh-generated.sh` (4th frozen artifact) with a no-database guard so a box without psql can never wipe measured numbers. | `scripts/refresh-generated.sh` | ✅ |

### Open — suggested order

| # | Task | Where | Pri | Notes |
|---|------|-------|-----|-------|
| S7 | ✅ DONE 2026-12-03: **the missing half shipped.** Migration `053_ai_key_spend_controls.sql` (`max_tokens_per_month` · `model_deny` · `usage_token` + a partial unique index — all `IF NOT EXISTS`, deploy re-runs it safely). **Monthly cap**: opt-in (no honest default number — the day cap already bounds a well-behaved donor), UTC-month window rolling exactly like the day, `keyOverBudget` refuses at selection. **Deny list**: validated at the door (≤20 entries, ≤120 chars, lowercased, comma or array), and enforced in `keyCandidates` in **BOTH** filters — the K1 fallback relaxes the model PIN, never a deny (a key that may never serve X must not serve X the moment the pin falls away); `selectKey` pin path AND fallback both pinned by test. **Usage reporting**: every donate mints a 48-hex `usage_token` (returned once, `usage_url` included, never logged) → `GET /api/keys/usage?token=` answers caps · deny list · live windows (process-local, said so) · totals for exactly that one row — read-only, token-shaped, parameterised, no key material, local-first guarded. Existing hour/day caps + request limits (K2) untouched. **Tests**: `api/tests/key-spend.test.js` (8 — month rollover via frozen clock, opt-in ceiling, door validation matrix, deny case/prefix rules, token shape, and the K1-trap selectKey test) + `tests/test_key_spend_controls.py` (8 pins — migration idempotency + number, donate wiring, usage door read-only/token/parameterised/no-key-material, fallback deny, AiKey mapping) | migration 053 + `server.js` donate/usage + `key-donation.js` + `providers.js` + `router.js` | ✅ | **highest value per line in the whole roadmap** | ✅ |
| S8 | ✅ DONE 2026-12-03: **`scripts/pulse/duration.py`** — measured on the box first (the S-lesson): **57,642 rows / 89 days** (2026-09-06 → 12-03), not the remembered 56,261/84. Four floors fit on train and evaluated on the same temporal-test rows (F1 global median · F2 persistence · F3 per-model shrunk median · F4 model×feature), plus two candidates: **MODEL-Static** (base×hour×dow shrunk medians — the ablation) and the winner **MODEL hybrid**: *persistence when the previous request was the same model×feature, else a rolling w=10 median of that pair, widening pair→model→any*. **REAL RESULT: the hybrid BEATS the best floor (plain persistence) on all three metrics — MAE 1576 vs 1760 (−10.4%), medAE 216 vs 300, p95 6834 vs 7388** — the premise held, but only after the honest first loss taught the shape: static train-era medians are stale against a non-stationary stream (the static model lost by 289% initially; persistence's medAE of 300ms was the signal to use). Synthetic mode plants BOTH structures (calendar effects + pair autocorrelation + a regime walk) and the model wins +20.5% there; the first synthetic planted effects on the loop index while the model read the calendar — it learned noise and lost, now pinned as the planting rule. `tokens_per_sec` is DELIBERATELY excluded (an outcome, not a pre-flight feature). Laws kept from v0: temporal split, floors-first, pure arithmetic (no torch), `--synthetic`/`--json`, and the verdict SAYS IT LOST when it does. **Tests**: `tests/test_pulse_duration.py` (7 — split never leaks the future, today's date reads as Sakamoto-4, shrunk-median priors, every floor reported, the synthetic WIN as a canary, JSON shape, honest refusal under 200 rows) | `scripts/pulse/duration.py` | ✅ | measured 57,642 rows | ✅ |
| S9 | **NN-2 tool selector** — drops ~1,500 tokens/request | needs building | 🟠 | **the logging blocker is already gone**: `tool_names` has been written since `server.js:3107`. Only the selector itself remains. |
| S10 | **Homes/projects API** (`/v1/homes`, `/v1/projects`, `/v1/federation/*`) | write a PLAN first | 🟠 | `nodes` already *are* homes — the proposal lists both `/v1/nodes/*` and `/v1/homes/*`. Do not rename `hivv-cli.py` (18k lines) + `hivv-nav.js` (40 pages) without a plan. `/v1/projects` alone is bigger than the rest combined. |
| S11 | **MIND duplicate discovery** over proposal + memory keys | embeddings over `hivv_proposals` titles | 🟡 | `nomic-embed-text` already runs locally. Feeds `proposal-funnel.js` dedupe — string matching cannot see that "speed up routing" ≡ "make routing faster". |
| S12 | **Route verdict features** (gap #1, verified still open) | `router.js` `_scoreTargets` | 🟡 | the 11-dim factor vector is computed per candidate and never persisted; the LABEL side already exists in provenance. ~8 lines. |

### Lessons this session earned (cost: real time, all avoidable)

1. **Read the DATA, not the schema.** A gap written as "nothing is persisted" routinely hides
   a table thousands of rows deep. Checked twice, wrong twice.
2. **A JS template literal eats backslashes.** A grep pattern written as `a\|b` inside one
   reaches the shell as the literal string `a|b` and matches *nothing* — an empty result from
   a broken pattern is indistinguishable from an empty result from a true one. I nearly
   reported "the provenance writer is never invoked" about code running at three call sites.
   **Verify negative findings with `grep -E` and a plain alternation.**
3. **CI takes ~8 minutes; `main` merges faster than that.** This branch went stale FOUR times
   (7 → 13 → 31 → 23 commits) and every failure looked like my bug. Green locally + red in CI
   usually means *fetch and re-run on `origin/main`* before diagnosing anything.
4. **Index-based generators: stage BEFORE you regenerate.** `gen_testmap` reads `git ls-files`,
   so an untracked test is invisible and the freshness gate stays green *for the wrong reason*.
   Order: `git add` → `scripts/refresh-generated.sh` → gates.
5. **A guard must precede what it guards.** `import numpy` sat at line 19, `importorskip("numpy")`
   at line 31 — so on CI the file ERRORED at collection instead of skipping. Simulated CI by
   blocking the import on `sys.meta_path` rather than trusting the skip. It did not work.
6. **Your baseline can be broken.** The persistence floor read the *last* column for
   "online now"; appending features silently changed what that column was and its F1 fell
   0.657 → 0.306. Every comparison above a broken floor is meaningless.
7. **`GROUP BY hour` drops absent hours.** Offline hours produced no row, so the dataset was
   99.1% positive and a constant predictor scored 0.982 while the real question was never
   asked. Materialise a dense grid before training.
8. **Never hand-merge a generated file.** Resolve `FILE_INDEX.md` / `TESTMAP.*` conflicts by
   running `scripts/refresh-generated.sh`, never by editing.
## K. Architecture review (2026-11-29) — the five asks, verified

Every claim below was checked against the tree, not taken from the report.
Where something was already handled, it says so — the point of a review is to
separate **real work** from **work someone assumed was needed**.

### K1 · Break up the monolithic entrypoints

| file | size | verdict |
|---|---|---|
| `api/server.js` | **240 KB** | real — 102 inline route handlers + mounts + middleware in one file |
| `api/lib/router.js` | **136 KB** | real, but **half already factored**: scoring lives in `route-factors.js`; what remains is transport vs capability-policy selection |
| `public_html/hivv-cli.py` | **1.4 MB** | real, **but constrained by design** — see below |
| `docs/SHIPPED.md` 120 KB · `AGENTS.md` 100 KB | | already addressed: changelog moved to SHIPPED, AGENTS gained a Start-here |
| 15 × `HIVV_*_PLAN.md` | | **the actual risk** — conflicting design docs, not file size |

**Order, cheapest-first:**
1. **Plans** — mark each plan SHIPPED / SUPERSEDED / ACTIVE in its header (one
   line each). An agent following a superseded plan wastes more time than a
   240 KB file does. *Effort: minutes.*
2. **`router.js`** — split capability-policy evaluation from
   transport/endpoint selection. The factor vector is already extracted; this
   is the remaining seam. *Effort: medium, well-covered by 45 route-factor tests.*
3. **`server.js`** — extract route registration into a router table. 102
   inline handlers is the real cost (see K5: a contract test now guards them).
   *Effort: high, touches everything — do it behind the contract test.*
4. **`hivv-cli.py` LAST, and think first.** The install contract is *one file*:
   `d_install_cli` copies a single client, and `hivv update` replaces a single
   file. Splitting into packages breaks "one file in, one file out" — the
   update, rollback and self-heal paths all assume it. Splitting is a
   **design change**, not a refactor. *If* it happens, the entrypoint must stay
   a thin shim that still works when the submodules are missing.

### K2 · Align `ml/hivv_net/` with production routing & telemetry

**Substantially already done — do not rebuild it.** Verified present:

- **Fail-open loader**: missing / stale / tampered / wrong-schema artifacts all
  collapse to state `absent` **with the reason**, sha256-verified, never a
  throw into a request.
- **Advisory by law**: factor #12 `affinity` has **weight 0 in all six modes**;
  `null → NEUTRAL` (an absent model is *no data*, never a 0); gates stay gates.
- **Surfaced**: `routing.hivv_net` (state · graph_hash · trained_at · metrics)
  in the dry-run block and in `hivv route`.
- **Two honest rules, both pinned**: the *leak rule* (a home never sees its own
  answer) and the *train/serve rule* (training math == inference math).
- **P7 refresh loop**: snapshot → train → export as isolated subprocesses,
  manifest-last so a crash mid-swap reads as a mismatch and degrades to NEUTRAL.

**Remaining, in order:**
1. **Record the NN's influence in `request-provenance`** when it actually moves
   a decision — `routing.hivv_net` is in the *dry-run*, but a live request that
   was affinity-ranked should say so in the ledger, or "why this bee" is
   unanswerable after the fact. *Effort: small — provenance already carries a
   routing block.*
2. **Schema-validate exports at load, not just at export** — the manifest
   already carries `graph_hash` + sha256; add an explicit input/output shape
   check so a *mis-shaped but correctly-hashed* file is refused with the field
   that mismatched. *Effort: small.*
3. **Keep synthetic and live apart** — `synth.py` exists for bootstrap and
   `snapshot.py` for real telemetry. Worth one test asserting the training
   snapshot did not silently fall back to synthetic when live data exists.
   *Effort: small.*

### K3 · Harden security boundaries (relay · keys · execution)

**All the named components exist** — `key-donation.js`, `ssrf.js`,
`error-log.js`, `guard.js`, `node-auth.js`, `sandbox.js`, `policy.js`.
`guard.js` already pins its own law by **source scan + export-shape
assertion**, not by convention: *honey = contribution · GUARD = belief ·
policy = the only door* — reputation is never authorization.

**The gap is not new code, it is an invariant check.** What is missing is a
test that asserts **no route bypasses the gate**:

- every route that mutates state or spends a resource calls `policy.gate`
  (today the wire-points are *documented* in AGENTS.md — `routeWithFailover`,
  `execToolCall`, `/api/tools/:tool/invoke`, `/api/sandbox/exec` — which means
  the list lives in prose and drifts);
- key-donation / provider `endpoint` URLs pass through `ssrf.safeFetch`
  (loopback, link-local, metadata and private ranges refused outside local/LAN
  modes);
- key material never reaches `error-log` or `telemetry` labels.

*Effort: medium — one AST-ish test over `api/routes/*.js` + a fixture proving a
bypass would fail.* **This is the highest-value item in K3** because the other
half already exists.

**✅ DONE 2026-12-03** — and building it FOUND six real bypasses, all fixed in the same change: `POST /api/think/submit` + `POST /api/stream/create` were unauthenticated inference spends (`enqueueTask` dispatches to a real bee immediately — verified before touching them), `POST /api/nodes/configure` was an unauthenticated arbitrary ip:port probe + roster mutation (now `requireAdmin`), and `POST /api/nodes/:id/{tools,results,dispatch}` trusted the URL alone (now heartbeat's node-auth: adopt-when-absent + timing-safe verify). **No callers existed for any of the six** (grepped public_html + CLI + api/) — gating broke nothing. The tripwire: `tests/policy_scan.js` (acorn AST scan over every mutating route in `api/routes/*.js` + `server.js`; registration source → same-file helpers **transitively** → mount-level `router.use` middleware) + `tests/test_policy_bypass.py` (9 tests: the 51-entry reasoned ALLOWLIST — both directions, so a gated route must drop its entry and an ungated one must gain one — four canaries proving the tripwire goes red, the SSRF pin on key-donation, the LABEL_ALLOW no-key-material pin, and source pins on the six fixed doors). Findings went 127 → 51 through honest classification (mount-level gates, two-hop helper chains, allow-tier local computation, secret-verified callbacks, public participation writes); every remaining entry carries its written reason. **FOLLOW-UP noted in the allowlist:** `POST /api/hive/perf-report` accepts self-reported measurements with no node-secret check (documented design; guard.js anomaly-detects — worth a node-auth pass later).

### K4 · Migration & generated-file sprawl

**Generated files: DONE.** `scripts/refresh-generated.sh` regenerates all
three frozen artifacts in one command, and each has a drift test
(`test_testmap`, `test_file_index`, `test_fast_scan_parity`,
place-tz `--check`). *No further work.*

**Migrations: two real issues.**

1. **The `015` collision is REAL** — `015_node_tps_ping.sql` and
   `015_tip_analytics.sql`. The contiguous test tolerates duplicates today, so
   it is cosmetic *until* someone adds a ledger. Renumbering is **not a quick
   win**: there is no `schema_migrations` table, so a rename re-runs the file
   on every box, and only an idempotent migration survives that.
2. **There is no "forward migration from scratch" check in CI.** I ran it by
   hand (scratch DB → clone production → apply the new migrations → verify
   indexes + capability rows) and it **caught `034` never having been applied**.
   That check is worth automating: *apply every migration in order to a fresh
   database, in CI.* It is the only thing that would have caught K4's own bug
   before production did.

**Order:** (a) the from-scratch CI migration check — highest value, catches a
class of bug; (b) a `schema_migrations` ledger so renumbering becomes safe;
(c) then renumber `015` under that ledger.

**✅ (a) DONE 2026-12-03** — `scripts/check-migrations.sh` (fresh DB → the
`hivv` role ensured → EVERY file in numeric order with `ON_ERROR_STOP=1` →
verify ≥50 tables + seeded `hivv_capabilities` → drop) + `.github/workflows/
migrations.yml` (postgres:16 service, paths-filtered — NOT a required check,
so it can never be the "required but skipped" trap) + `tests/test_
migration_gate.py` (13 tests: fake-psql behavioural — all 53 files in order,
the 015 duplicate both apply, a failing file aborts before later files,
verification can go red, role ensure; plus pins on the two bugs the gate
FOUND ON ITS FIRST REAL RUN). **The gate immediately caught `001_initial_schema.sql` being unable to apply to ANY fresh database**: `RETURNS
ai_keys%ROWTYPE` is declaration-only plpgsql syntax the SQL parser rejects
(002 documents the same fix for the same function — but 001 still shipped
it), plus 11 unguarded `CREATE INDEX`s. Fixed both — and because deploy
re-runs CHANGED migrations, 001 was audited for full idempotency (seeds
already conflict-safe, all indexes now `IF NOT EXISTS`) with the behaviour
pinned so it cannot regress. **Validated against the real local PostgreSQL:
53 applied, 89 tables, 24 capabilities, exit 0.**
**Latent, noted not touched:** `003`, `012`, `014` still carry unguarded
`CREATE INDEX` — safe today (deploy only re-runs changed files) but editing
them without guarding first would abort a deploy. (b)/(c) — the ledger and
the 015 renumber — still open.

### K5 · Leverage the test harness in CI

1. **Contract test: DONE** (`tests/test_api_contract.py`, PR #43) — openapi
   promises vs registered routes, no phantoms. Building it found two scanner
   gaps that would have produced false phantoms: **array registrations**
   (`app.post(['/a','/b'], …)`) and **param-name drift** (`{node_id}` vs
   `:nodeId` — compared by *shape*, since the name is not observable in a URL).
2. **CI never boots a gateway → every LIVE test skips.** This is the one that
   matters most and it is **not fixed**: it is how the browser-sign bug survived
   CI and only appeared in production. Until the `unit` job starts a gateway,
   treat "CI green" as *"the offline tests are green."* *Effort: one job step —
   boot local-mode gateway, wait for health, run tests.*
3. **Split fast unit/contract from integration/e2e** so local iteration stays
   quick. `hivv tests-for --diff` already scopes locally; the CI job could run
   the same scoping for PRs and the full suite on `main`.

### Priority, if only three things get done

1. **K5.2 — boot a gateway in CI** (closes the blind spot that hid a real
   production bug).
2. **K4.2 — migration-from-scratch in CI** (catches a whole class of silent
   schema failure; already proved its worth by hand).
3. **K3 — the no-bypass invariant test** (the one thing the security docs
   assert in prose rather than in code).

---

## T. HIVV-ORBIT / the orchestration brain (2026-11-29 — plan in `HIVV_ORBIT_PLAN.md`)

**Purpose:** determine how to accomplish a task with the resources at hand — which bees/models/tools,
which tasks can run simultaneously, which depend on which, where each executes, what happens when a
computer disconnects, and how results are validated. **Caller-declared DAG in v1** (no model invents
dependencies), conventional scheduling first, **RL/GNN only after the ledger has volume**.

| # | Task | Where | Pri | Notes |
|---|------|-------|-----|-------|
| T1 | **P1 — graph core + plan API**: DAG validation (cycles/unknown deps/caps), waves + critical-path priority, run store (in-memory + JSON under `$HIVV_DATA_DIR/orbit/`), `POST /api/orbit/runs` in plan mode | `api/lib/orbit.js` | 🔴 | no execution yet — the plan itself is reviewable · ~1.5 d |
| T2 | **P2 — execution**: runner tick, readiness gating, `chat`+`tool` executors, `{{...}}` input resolution, policy ask→interrupt→resume→deny, per-attempt re-placement, run-level budget, one trace per run, ledger append | `api/lib/orbit-exec.js` + `orbit-routes.js` | 🔴 | ~2.5 d |
| T3 | **P3 — validators + CLI**: six validators + sink rule, `hivv orbit …`, dashboard §9 graph feed | `hivv-cli.py` | 🟠 | closes v1 (~5.5 d total) |
| T4 | **P4 — cross-hive + facade**: `hive` executor (hive-clients' **first consumer**), `/v1/jobs` + webhooks, restart drill | `hive-clients.js` | 🟡 | also fixes the documented-5-shipped-4 adapter drift |
| T5 | **Companion fixes found during recon**: task-queue PG mirror is write-only (0 SELECTs, no rehydration) · supersede the vestigial `:8899` queue (do NOT delete — `hivv_node.js` still uses it) · `HIVV_ROUTING_PLAN.md` says "eleven factors", `FACTORS` has thirteen | separate PRs | 🟡 | each small |
| T6 | **P6/P7 — learned placement + RL scheduling** | gated | ⚪ | blocked on the plan's §7 ledger gate (≥100 runs · ≥1000 attempts · ≥3 failure classes); enters weight-0 advisory, shadow mode before actuation |

**Start here:** `HIVV_ORBIT_PLAN.md` — laws O1–O11, the run-document contract (§2.1), and the
three tests that matter most (the disconnect drill · the no-half-run · the ask stall).


---

## P. Private company mode — WHAT'S LEFT (2026-12-03, the two-session build)

> Shipped and deployed (`5a803fa`, website synced): **P1–P4** (egress
> monkey-patch · fail-closed route gate over all 148 routes · bearer auth +
> loopback bind) · **T1–T5** · **W1–W5** · **I1–I2** · **C1/C3** · D9/D10/D11.
> Contract + evidence: `HIVV_PRIVATE_PLAN.md`. B's ledger: `HIVV_COMPANY_PRIVATE_TODO.md` (A-numbers).
> Legend: 🔴 blocks the brother's next step · 🟠 soon · 🟡 nice · Owner A/B.

| # | Task | Where | Pri | Owner | Why it's vital | Est |
|---|------|-------|-----|-------|----------------|-----|
| **P6** | Provider UX: `hivv company provider add NAME --endpoint URL` → writes `keys/NAME.json` + appends the host to `HIVV_EGRESS_ALLOW`; routing stays `company_private` (the router clamp already exists) | `hivv-cli.py` + `private-mode.js` | 🔴 | B (A's seam) | His actual first task: point the gateway at his vLLM/key without hand-editing files. M1 "usable with his model" depends on it | 2–3h |
| **C2** | CLI hub-refusal: when `hivv.env` has `HIVV_PRIVATE=1`, `hivv start / volunteer / nodes / support / update …` print `disabled — this is a private install` and `HUB` resolves to `127.0.0.1:<port>` | `hivv-cli.py` | 🔴 | B | The gateway never dials home, but the **agent still would** — `hivv start` heartbeats to hivv.org. Half the promise is unkept until this lands | 2h |
| **I3** | Air-gapped bundle: CI builds `hivv-company-<ver>.tar.gz` with vendored `node_modules` (`npm ci --omit=dev`) + sha256 + signature; `install-hivv.sh --offline-bundle FILE` installs with **zero network** (proven under `unshare -n`) | workflows + `companies/install-hivv.sh` | 🔴 | B | The agent guide **promises** "air-gapped bootstrap" — today `npm ci` needs the internet, so the promise is unbacked | 3–4h |
| **P5** | Default-off audit: one `if (company/strict) return;` at the top of every outbound scheduler — `free-pools*`, `free-probe`, `key-donation`, `github-relay`, `contributors`, `warmer`, `lyrz`, `a2a-client`, `hive-clients`, toolkit network tools, `obs-emit`, `pulse-*`, plus the `ip-api.com` geo call (router.js already guarded) | `api/lib/*` | 🟠 | B | P2 **blocks + logs** today and T3 proves the idle log empty — but P5 is what makes a future dial never *attempt* (the acceptance is an empty `egress-blocked.log`). One guarded line each | 1–2h |
| **P7** | Keys at rest: `keys/*.json` encrypted with scrypt+AES-GCM, unlocked by `HIVV_KEY_PASSPHRASE`. *(The SQLite question is CLOSED: company ships its own PostgreSQL — plan D3.)* | `local-mode.js` `readLocalKeys` | 🟠 | B | Companies expect encrypted key material; today `keys/*.json` sits plaintext on disk | 2–3h |
| **P8** | OS backstop recipes: nftables/ufw egress-allow · macOS pf · Windows firewall · systemd `IPAddressDeny=any`+`IPAddressAllow=localhost` unit · `docker-compose` internal network; `hivv company verify-privacy` points at the unit | `docs/PRIVATE-FIREWALL.md` + `companies/PRIVACY.md` | 🟠 | B | The monkey-patch **cannot see** native addons or grandchildren — the kernel is the only true boundary (P2's own documented gap; T3 proves the namespace path) | 2–4h |
| **I4** | `setup-local.sh` private-aware: `HIVV_PRIVATE=1` ⇒ write `HIVV_PRIVATE=1`+`HIVV_BIND=127.0.0.1` into `hivv.env`, skip the *join the global hive?* prompt (default today: **y**); `--join-hive` + private = explanatory error | `scripts/setup-local.sh` | 🟠 | A | The clone path is the second on-ramp — today it can still talk a private box into joining the hive | 1h |
| **D2** | README quick-start: two labeled paths — *Join the public hive* vs *Run a private company hive* (→ `companies/`) | `README.md` | 🟠 | A | First thing a GitHub visitor reads; currently hive-only | 20m |
| **D3** | AGENTS.md law + PR checklist: any **new outbound call** must go through `egress-guard` and be gated by `isPrivate()` | `AGENTS.md` | 🟠 | A | Without it P2's boundary erodes one PR at a time | 20m |
| **A6.4/A6.7** | Network-isolation suite (no hivv.org/GitHub/cloud/analytics · no node registration · operates with NO internet · reports-never-substitutes) wired to CI — reuse `scripts/no-egress-check.sh` | `api/tests/company-privacy.test.js` | 🟠 | B | T3 ✅ already proves the kernel no-egress path for the gateway; this is the broader behavioral battery B's ledger asks for | 3h |

**Rest of the private work lives in `HIVV_COMPANY_PRIVATE_TODO.md`** (A2.8
encryption = P7 above · A6.5/6.6/6.8 database+matrix+threat docs · A7.1–A7.10
CI/release · A9 dashboard · C0–C11 mesh). Priority rule of thumb: 🔴 items are
what stops the brother from doing his **second** command (add his model) and
his **worst-case** day (agent heartbeats · air-gap install); everything 🟠 is
depth behind enforcement that already ships and is CI-proven.

---

## L. LLM model-choice — what's LEFT after PR #151 (2026-12-05)

> Shipped in **PR #151** (merged `e1d81ac`): `hivv llm setup` /
> `install-llama` now pick from the tier engine instead of hardcoding
> gemma-4:e2b (3.1 GB) on every box, and the download step **offers** a
> numbered menu — tier picks + the 0.5B/1B class + the biggest this box can
> run, smallest first, each annotated `fits the GPU` / `runs on the CPU`.
> A 512 MB card falls to CPU tiers with an honest reason, `-ngl 99` is no
> longer requested of a card that holds nothing, and the VRAM gate says
> `GPU too small` instead of the false `GPU is full`. **Reconciled with
> ai-llm-ux**, not raced: their `has_gpu = vram_mib >= 768` covers cards
> BELOW the KV floor (measured 0.0 GB iGPU); `gpu_too_small` covers AT/ABOVE
> it where the tier matches but nothing fits — drop either and one row of
> `test_the_reason_admits_the_card_cannot_hold_anything` lies again.
> Evidence: 3377 py green · 111 node green · CI `unit tests (ubuntu)` green.

| # | Task | Where | Pri | Why it matters | Est |
|---|------|-------|-----|----------------|-----|
| **L1** | ✅ **DONE 2026-12-08 — DEPLOYED.** `.hivv-production` = `101ec70` = `origin/main`; gateway healthy, database connected. Verified present IN the deployed tree: `_llm_choose_download` · the Windows BOM · section M · the in-process hub stub · `_tar_supports` · section L. | `/var/www/vhosts/hivv.org` | ✅ | — | ✅ |
| **L2** | Fill the two `_llm_pick_model` classification gaps: **`ram > 96 GB`** (any core count) and **`ram < 8 GB` with `>= 4` cores** both miss every tier and fall to `fallback`. `_llm_default_pick` already rescues the *default* via the RAM budget, but `llm suggest` still prints `could not classify hardware — defaulting to smallest tier` for perfectly classifiable hardware. Add tier entries covering both bands. | `hivv-cli.py` `_LLM_TIERS` | 🟡 | A 128 GB / 16-core box reads as unclassifiable; a 4 GB / 8-core laptop too. Both are real machines. | 30m |
| **L3** | Fix the pre-existing CI reds that make **every** PR read `BLOCKED`: (a) `unit tests (macos-latest)` fails 5 keyring tests — IDs **1258 / 1261 / 1262 / 1266 / 1268**, byte-identical on `main`; (b) `installers / windows-latest - companies/install-hivv.ps1 (private posture)` dies in 11s, red on `main`'s own commits. | `.github/workflows/` + the keyring tests | 🔴 | Proven NOT mine (I diffed main's failing job log against PR #151's — same 5 IDs). But a permanently red gate trains everyone to ignore red, which is how a real regression ships. | 1–2h |
| **L4** | `tests/test_dial_setup.py::TestEnsureStop::test_a_requested_pin_is_applied_not_dropped` flakes under full-suite load: `_fast_wait` caps the shim health budget at **4s**, while a cold `hivv-cli.py dial` measures **0.4s** idle but exceeds 4s on a loaded 30-minute run. Raise the budget or make it scale with load. | `tests/test_dial_setup.py` | 🟡 | Flaked 1 of 3 full runs; passes 63/63 in isolation. The fixture's own comment says the 8s budget exists for exactly this reason — the monkeypatched `_fast_wait` then threw it away. | 20m |
| **L5** | `tests/test_setup_prompts.py::TestSetupPrompts::test_full_interactive_flow` collides on its port with stray `node server.js` gateways left on the box (ai-hub-failover's PUSHLOG counts **5+**, one holding 3099). Reap the strays, or make the test bind a dynamic free port end-to-end. | box + `tests/test_setup_prompts.py` | 🟡 | Failed once, passed on re-run. The port is already dynamic; the leftover gateways are the remaining hazard — and nobody can tell a live test's from a corpse. | 30m |
| **L6** | `scan_history()` walks `git rev-list --objects --all`. In THIS clone `.git` is **shared with production**, so ~300 refs from every session feed the gate and a scanner result depends on **WHEN** you run it, not what you changed — proven: run 1 green, run 2 red, identical tree, upstream pushed `6c1cb9c` mid-run. Either scope the history walk to the refs actually being pushed, or state the trap in the scanner's own header. | `scripts/scan_secrets.py` | 🟡 | Cost two full-suite runs here; it will cost the next session the same. Do NOT "fix" it by weakening the scan — scope it, or document it. | 45m |

**Also left behind:** the worktree `/tmp/opencode/hivv-llm-suggest` (branch
`ai-llm-suggest`, merged) — safe to `git worktree remove`. And a general
rule this session proved twice: **`git log HEAD..origin/main` before blaming
your diff** — `origin/main` moved four times mid-session and both of my red
gates turned out to be someone else's push landing inside my run.

---

## U. Batch-3 triage (2026-12-07 — written by the session that swept A5→S8, so the next builder does not re-walk it)

Batch 1 + Batch 2 + K5.2 are SHIPPED and DEPLOYED (see the PUSHLOG entries
2026-12-03..07). What follows is everything deliberately LEFT, ranked by
honest value — including the items that are NOT worth doing yet. Read this
before picking anything up; estimates assume you have read the plan file
the item points at.

### Do first (cheap, high leverage for every future session)

| # | Item | Why it matters | Effort |
|---|------|----------------|--------|
| K1 | **Mark every HIVV_*_PLAN.md SHIPPED / SUPERSEDED / ACTIVE in its header** | The review's own words: an agent following a superseded plan wastes more time than a 240 KB file does. ~20 files, one line each, status derived from EVIDENCE (docs/SHIPPED.md + the done rows in THIS file), not from memory. Every new session reads these headers; a wrong-but-confident status is worse than none, so cite the evidence in the line. | minutes |
| K4b | **schema_migrations ledger** | The from-scratch gate (K4.2, shipped) proves what IS applied; it cannot tell you which box applied WHICH file. The ledger makes the K4c 015 renumber safe (right now a rename re-runs the file on every box). Do the ledger BEFORE any renumber, never after. | ~half day |

### Worth doing when you have a sitting hour (real value, no blockers)

| # | Item | Why it matters | Effort |
|---|------|----------------|--------|
| C5 | **Bee-card PNG + per-node consent** (#6.1/#6.4) | The only remaining privacy-consent gap: cards are public SVG for ANY node id. A bee operator who never opted in should be able to say no. PNG rendering (sharp/resvg) is the nice half; the consent flag is the necessary half — ship the flag even if PNG slips. | ~3h |
| S9 | **NN-2 tool selector** | The one item with per-request money attached: the tool briefing costs ~1,500 prompt tokens on EVERY tool-attached request; a small selector attaches only what the turn needs. The logging blocker is GONE (tool_names written since server.js:3107), the bench pattern exists (scripts/nn-bench — ONNX 0.995 macro-F1 at 0.35ms), and the honest failure mode (miss a tool, the model asks, no harm) is cheap. Train on logged tool_names + intent; eval on a temporal split like PULSE does. | ~1-2d |
| S11 | **MIND duplicate discovery over proposal titles** | String dedupe in proposal-funnel.js cannot see that "speed up routing" is the same idea as "make routing faster". nomic-embed-text already runs locally, so embeddings are free. Value grows with proposal volume — if the funnel is quiet this is decoration; if it is busy this is the difference between one idea with five votes and five ideas with one vote each. | ~half day |
| A3/A4 | **Windows code signing - macOS notarization** | Users still get Gatekeeper/SmartScreen warnings on the binaries we publish. BLOCKED on asher's accounts (Azure Trusted Signing, Apple developer) — not on code. When the accounts exist: packaging/ has the workflow TODO slots. | 1-2h once accounts exist |

### Only with a real consumer or a decision (do NOT start cold)

| # | Item | Why it waits |
|---|------|--------------|
| T1-T3 | **ORBIT** (DAG plan API then execution then validators, ~5.5d) | Genuinely the most strategic item — it is how an AI answers "how do I accomplish this with what is at hand". But nothing TODAY consumes a DAG: build T1 when a real workflow needs it (a cross-bee pipeline with dependencies), not before. The T6 ledger gate (>=100 runs) cannot open until T1/T2 exist, so starting cold just parks code. |
| I0-I5 | **Access tiers / free-area economy** (HIVV_ACCESS_PLAN.md) | The growth model, but decisions D1-D5 (honey-only currency? free default budget? private-under-load floor?) are CALLS, not code — they block the defaults. I0 (yalla bridge B-path) is the one piece that is purely technical and unblocks a real box; everything after it needs the calls first. |
| J5 | **Volunteer-gate the direct path / roster privacy** | Explicitly "2h + call". The relay half is gated already; the direct-path half changes what the public roster exposes — asher's decision on the privacy posture, not an implementation question. |
| S10 | **Homes/projects API** | The plan itself says PLAN FIRST: renaming hivv-cli.py (18k lines) + the 40-page nav without a written plan is how you break the one-file install contract. Write the plan when federation/projects have a user. |
| D4 | **Clustering** | Fine at current load (the review's own verdict). Revisit with measured load, not before. |
| F6 - B5 | WHEN/WHERE redaction rules - relay job persistence | Both carry explicit "do not build until asked" / "OK for now" verdicts from their owners. Respect them. |

### Already closed while this list was being written (do not re-do)

Redis sessions (api/lib/redis-sessions.js, byte-identical no-op without
REDIS_URL) - password reset (recovery codes, migration 057) - realtime
dashboard refresh over the SSE live bus (WebSocket deliberately NOT built:
one push transport beats two) - integration tests (api/tests/
integration.test.js) - F5/F1 from the original What's-Next list - A5/A6/A9
- S7 - S8 - S12 - K3 - K4.2 - K5.2 - C7.

### The standing traps this sweep re-learned (cheaper to read than to hit)

1. Stage new test files BEFORE refresh-generated.sh — gen_testmap reads
   git ls-files; an untracked test is invisible and the freshness gate
   stays green for the wrong reason.
2. Regenerate FILE_INDEX whenever you commit — it indexes untracked files
   too (ls-files --others), so a gateway.log in the checkout (or a
   forgotten scratch file) stales it for EVERY later run, and the failure
   arrives as a confusing cascade through test_verify_drift.
3. A PR that goes DIRTY fires no CI at all (no merge ref) — and on a hive
   this busy main moves every few hours. Merge main, push, and check
   gh pr view --json mergeable BEFORE waiting on checks that were never
   created.
4. A monkeypatch on a helper the callee never calls on THIS platform is a
   test that passes where the author ran it and fails everywhere the code
   branches (the darwin plist path). Platform branches need platform
   fixtures — or an honest skip carrying the reason.
5. Never hand-merge a generated file — FILE_INDEX / TESTMAP / 
   HIVV_DATA_CATALOG conflicts are resolved by regenerating, always.
## M. What section L EXPOSED — the complex work, still open (2026-12-07)

> **L is done.** L2 · L3 · L3a · L4 · L5 · L6 all shipped (PRs #159–#165)
> plus the Windows BOM fix (#168). This section is the harder layer those
> fixes uncovered — the reason they were red in the first place.

| # | Thing | Why it is actually hard | Pri | Est |
|---|-------|------------------------|-----|-----|
| **M1** | ✅ **DEPLOYED 2026-12-08.** Another session ran `scripts/deploy.sh`; rail 4 correctly refused my concurrent attempt while I was inspecting. Marker = `101ec70` = `origin/main`, gateway healthy, and every content check above passes in the deployed tree. | *(closed as the blocker it was. The lesson stands for the NEXT deploy: whoever holds the production tree runs it — a dirty tree is refused, correctly, and the gate runs the full suite **on that same box** (see M2).)* | ✅ | ✅ |
| **M2** | **The gate measures the box, not the code.** | `deploy.sh` runs `pytest tests/` on a machine running a **live production gateway** and **~109 stray `node server.js` processes**. A gate sharing a machine with the thing it gates can fail for reasons unrelated to the diff. Evidence: 22 tests fail in a full run here and **pass standalone**, while `main`'s ubuntu CI passes the same commit. Options: gate in CI only, or box hygiene — but nobody can tell a live test's gateway from a corpse (ai-hub-failover's PUSHLOG, explicitly declined to reap them). | 🔴 | 1–2h decision + follow-through |
| **M3** | **Full-suite isolation.** The 22: `test_eval_routes` ×13, `test_policy_bypass` ×5, `test_redis_sessions` ×2, `test_codemem`, `test_airgap_bundle`, `test_isolation_fixes`. | All green alone, red together — classic cross-test env pollution, a class this repo has already been bitten by (`HIVV_CONFIG_DIR` leaking between modules; `test_setup_prompts` leaking a gateway onto port 3099). Needs per-test env capture/restore, port hygiene, and a rule that a module's `os.environ` writes must be fixture-scoped. | 🟠 | 3–4h |
| **M4** | **Red stopped meaning anything.** | For days the macOS *and* Windows legs were red on **every** commit, so every merge was an admin-merge — and a red nobody can fix trains everyone to ignore red. This session made macOS green (15 → 0) and found the Windows cause, but the *policy* question is open: should a leg block? Who owns a red that is nobody's diff? I twice had to prove a failure byte-identical on `main` before being willing to ship. | 🟠 | a decision, not code |
| **M5** | **Test both PowerShell shells.** | The **public** installer passes only because its job runs under `pwsh` (7, UTF-8 default); the **company** one failed because its job runs `powershell` (5.1, ANSI). Both claim "PowerShell 5.1+". A script that supports 5.1 must be *tested* on 5.1, or PS5.1-only breakage ships silently — which is exactly what the BOM bug did (#168). Add a second job matrix entry per installer. | 🟡 | 30m |
| **M6** | **A cross-platform test law.** | This whole session was *tests that only ever ran on Linux*: a fake CLI spoke only `secret-tool` verbs (macOS `security` never ran), a fixture assumed GNU tar, tests asserted `systemctl` wording Darwin never emits, and three offload tests asserted a value only reachable off-mac. Each was invisible because **the platform that could fail it never ran it.** Worth a law in AGENTS: *every fake must speak every dialect the real code can call, and every platform-conditional branch needs a test that FORCES the other platform* (the `withDarwinPlatform` pattern now in `secret-store.test.js`). | 🟡 | 1h to write + apply |
| **M7** | **Scope `scan_history()` for real (the un-done half of L6).** | L6 documented the trap and made the failure self-diagnosing — deliberately *not* scoping it, because narrowing `git rev-list --objects --all` risks missing foreign blobs a merge brings INTO your push. The principled fix is scope-to-pushed-refs at the **pre-push hook** (which knows the range) while keeping the gate's full walk. Security-sensitive; needs its own review. | 🟡 | 1–2h |

**The one-line version for whoever picks this up:** the easy reds are gone;
what is left is *infrastructure honesty* — a gate that runs on a congested
shared box (M2/M3), a CI policy that survived weeks of red (M4), and a test
suite that had never once been run on two of the three platforms it claims
to support (M5/M6).
