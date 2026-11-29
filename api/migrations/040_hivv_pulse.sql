-- Migration 040: HIVV-PULSE — the capacity/storage history PULSE trains on
-- Plan: HIVV_PULSE_PLAN.md (P1).
--
-- WHY THIS EXISTS: the only per-bee CPU/mem/jobs series in the repo is the
-- orchestrator's healthHistory — RAM-only, 24h, lost on restart — and
-- system_load_history has been frozen since 2026-09-05 (its writer no longer
-- exists anywhere in the source). Availability already has a durable label
-- (hivv_honey_events kind='online_minute', hub-minted); capacity and storage
-- have NOTHING. These two tables are that missing history.
--
-- HUB-OBSERVED ONLY (same law as honey/GUARD): rows are written by the
-- gateway from roster heartbeats it has itself observed — a bee never writes
-- here. Missing metric = NULL, never 0 (missing ≠ zero).
--
-- Retention: the sampler (api/lib/pulse-store.js) prunes hivv_pulse_samples
-- older than 180 days on its daily tick. hivv_pulse_storage is one row per
-- UTC day and is kept whole (a trend needs its early points).

CREATE TABLE IF NOT EXISTS hivv_pulse_samples (
    node_id         VARCHAR(255) NOT NULL,
    ts              TIMESTAMPTZ  NOT NULL,          -- 5-min aligned (epoch floored to 5 min)
    cpu_pct         DOUBLE PRECISION,               -- NULL = bee never reported it
    mem_pct         DOUBLE PRECISION,
    active_jobs     INTEGER,
    gpu_util_pct    DOUBLE PRECISION,               -- mean across reported GPUs, NULL if none
    gpu_mem_free_mb DOUBLE PRECISION,               -- sum across reported GPUs, NULL if none
    payload         JSONB,                          -- per-GPU detail [{name,util_pct,mem_total_mb,mem_used_mb}]
    PRIMARY KEY (node_id, ts)
);

-- The series builder scans by time; the prune deletes by time.
CREATE INDEX IF NOT EXISTS idx_pulse_samples_ts ON hivv_pulse_samples(ts);

CREATE TABLE IF NOT EXISTS hivv_pulse_storage (
    day         DATE PRIMARY KEY,                   -- UTC day
    db_bytes    BIGINT,                             -- pg_database_size(current_database())
    files_bytes BIGINT,                             -- chat-attachment store (HIVV_UPLOAD_DIR)
    recorded_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
