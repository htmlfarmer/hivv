-- 049_hivv_eval_runs.sql — THE QUALITY LEDGER: measured model benchmark results.
-- Plan: the model-quality benchmark (this work). Complements, never replaces:
--   hivv_model_perf       = SPEED (ewma tok/s, latency) — perf.js
--   hivv_request_provenance = per-request ledger (digests only)
--   hivv_eval_runs        = QUALITY (did the model actually ANSWER correctly)
--
-- WHY: `hivv eval` already scores golden prompts deterministically, but each
-- box's runs live in ~/.local/share/hivv/evals/*.json — uncorrelated, no
-- trend, no hub view (HIVV_TEN_RECOMMENDATIONS.md named this exact gap:
-- "cmd_eval_run never POSTs results anywhere"). Without this table the hive
-- cannot publish best-reasoning / best-coding / best-multilingual models,
-- because there is nowhere for a community-submitted measurement to live.
--
-- THE LAWS (enforced in api/lib/eval-runs.js, pinned by tests):
--   1. A run names its SPEC: suite + suite_hash. Two runs are only compared
--      when their suite_hash matches — a changed suite never silently
--      compares against an old one (the CLI's compare law, now at the hub).
--   2. Raw prompts and raw answers NEVER enter this table. The suite lives
--      in the repo (eval-suites/); the answer text is dropped at the door.
--      Only per-case pass/fail, latency and the answering receipt survive.
--   3. null != 0: pass_rate NULL means "no cases ran", not "scored zero".
--   4. principal comes from keyScopesOf (verified scopes only) — a body
--      cannot forge an owner (HIVV-MEMORY law 1, inherited).
--   5. Local-first: pool === null serves reads from the local ring/file;
--      this table is the durable path, not the only path.
--
-- Category is stored as submitted, but the BOARD groups by suite_hash so a
-- renamed category cannot re-label old measurements.

CREATE TABLE IF NOT EXISTS hivv_eval_runs (
    id            BIGSERIAL   PRIMARY KEY,
    run_id        TEXT        NOT NULL,          -- caller-minted, dedupe key
    suite         TEXT        NOT NULL,          -- eval-suites/<name>.json
    suite_hash    TEXT        NOT NULL,          -- sha256 over cases only
    category      TEXT,                          -- knowledge|math|coding|json|...
    model         TEXT,                          -- pinned model, NULL = routed
    route_mode    TEXT,                          -- balanced|quality|fast|...
    answered_by   TEXT,                          -- X-Hivv-Answered-By receipt
    node_id       TEXT,                          -- submitting bee (may be NULL)
    principal     TEXT,                          -- verified scope, may be NULL
    pass_count    INTEGER     NOT NULL DEFAULT 0,
    total_count   INTEGER     NOT NULL DEFAULT 0,
    skipped_count INTEGER     NOT NULL DEFAULT 0, -- e.g. vision w/o a vision model
    pass_rate     REAL,                          -- NULL when nothing ran (law 3)
    avg_ms        INTEGER,                       -- NULL when nothing ran
    duration_ms   INTEGER,
    client        TEXT,                          -- 'cli' | 'web' | 'api'
    client_version TEXT,
    created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Dedupe: the same submission arriving twice (retry, double-post) counts once.
CREATE UNIQUE INDEX IF NOT EXISTS hivv_eval_runs_run_id
    ON hivv_eval_runs (run_id);

-- The board's two access paths: by suite (spec-honest comparison) and
-- recency (what has the hive measured lately?).
CREATE INDEX IF NOT EXISTS hivv_eval_runs_suite_at
    ON hivv_eval_runs (suite, created_at DESC);
CREATE INDEX IF NOT EXISTS hivv_eval_runs_category_at
    ON hivv_eval_runs (category, created_at DESC);
CREATE INDEX IF NOT EXISTS hivv_eval_runs_model_at
    ON hivv_eval_runs (model, created_at DESC) WHERE model IS NOT NULL;

-- Safe to re-run (idempotent), same shape as 043/048.
