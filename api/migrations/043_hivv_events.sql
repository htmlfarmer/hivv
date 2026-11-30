-- Migration 043: HIVV-OBSERVATORY Phase 1 — the canonical event store.
-- Plan: HIVV_OBSERVATORY_PLAN.md §8, first dev tasks 1–3.
--
-- hivv_observatory_events is the ONE place subsystems land normalised,
-- correlated events so the Observatory can answer "given this trace /
-- task / home, what happened, in what order, and what did it touch?"
-- Eleven subsystems already record things; none of them can be joined
-- across.
--
-- ⚠ THE NAME IS DELIBERATE. This migration was first written as
-- `hivv_events` — and `hivv_events` ALREADY EXISTED (since 2026-09-07):
-- the agent-fleet audit table, a different shape entirely (event_type with
-- a 40-value vocabulary, agent_id/authorized_by FKs, perspective, payload,
-- is_demo, 21 rows) and still read by hivv-routes / dashboard-routes /
-- agent-routes. `CREATE TABLE IF NOT EXISTS` then silently did NOTHING,
-- every CREATE INDEX and ALTER below failed on columns that were not
-- there, and the store's INSERT errored — while the deploy still reported
-- OK, because the failure was in a migration nobody re-ran.
--
-- The lesson, worth keeping: **a CREATE TABLE IF NOT EXISTS whose name you
-- did not check for is not idempotent, it is invisible.** A table name is
-- a shared namespace; tests/test_obs_events.py now asserts this table does
-- not collide with any pre-existing one, and that the store writes the
-- SAME name the migration creates.
--
-- It does NOT replace what already exists: telemetry keeps counters and
-- histograms (aggregates), request-provenance keeps the per-request ledger
-- (the privacy boundary — digests only), task-queue keeps its state
-- machine, and hivv_events keeps the agent-fleet audit trail. This table
-- stores the EVENTS those subsystems emit, in the envelope defined by
-- api/lib/obs-event.js (schema 'hivv.event.v1').
--
-- The id columns are TEXT, not typed, on purpose: every format here is
-- one a subsystem ALREADY writes (trace = W3C 32-hex, task = tsk_+20-hex,
-- home = local_+16-hex, request = uuid-v4). Validation lives in
-- obs-event.js so the shape can be enforced without the database having
-- to know any subsystem's prefix.
--
-- attrs is JSONB and carries ONLY keys that passed telemetry's LABEL_ALLOW
-- allow-list — the same boundary telemetry uses, because two allow-lists
-- would drift and the whole point of one dictionary is that they cannot.

CREATE TABLE IF NOT EXISTS hivv_observatory_events (
    id            TEXT        PRIMARY KEY,          -- evt_<24 hex>
    ts            TIMESTAMPTZ NOT NULL,
    kind          TEXT        NOT NULL,             -- dotted: task.started
    source        TEXT        NOT NULL,             -- subsystem: task-queue
    outcome       TEXT        NOT NULL,             -- ok|error|timeout|denied|pending|cancelled|unknown
    severity      TEXT        NOT NULL,             -- debug|info|warn|error|critical
    trace_id      TEXT,                             -- W3C 32 hex
    span_id       TEXT,                             -- W3C 16 hex
    request_id    TEXT,                             -- uuid-v4
    task_id       TEXT,                             -- tsk_ + 20 hex
    home_id       TEXT,                             -- local_ + 16 hex
    agent_id      TEXT,                             -- agt_ + 16 hex
    node_id       TEXT,                             -- a bee's name
    duration_ms   INTEGER,
    attrs         JSONB       NOT NULL DEFAULT '{}'::jsonb,
    attrs_dropped INTEGER     NOT NULL DEFAULT 0    -- labels the allow-list refused
);

-- The three queries the Observatory actually makes: newest-first, by kind
-- over time, and "everything on this trace / task" (partial indexes — most
-- rows have no trace, and indexing NULLs would just bloat the tree).
CREATE INDEX IF NOT EXISTS idx_obs_events_ts    ON hivv_observatory_events (ts DESC);
CREATE INDEX IF NOT EXISTS idx_obs_events_kind  ON hivv_observatory_events (kind, ts DESC);
CREATE INDEX IF NOT EXISTS idx_obs_events_trace ON hivv_observatory_events (trace_id) WHERE trace_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_obs_events_task  ON hivv_observatory_events (task_id)  WHERE task_id  IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_obs_events_home  ON hivv_observatory_events (home_id)  WHERE home_id  IS NOT NULL;

-- The closed vocabularies as CHECKs — an open vocabulary is how 'warn' and
-- 'warning' become two series that never join. Same lesson as the incident
-- type list: if it ever extends, carry the FULL list forward (017/031/037).
-- NOTE the existing hivv_events uses 'warning', not 'warn' — these are two
-- different tables with two different vocabularies, deliberately.
ALTER TABLE hivv_observatory_events DROP CONSTRAINT IF EXISTS chk_obs_events_outcome;
ALTER TABLE hivv_observatory_events ADD CONSTRAINT chk_obs_events_outcome CHECK (outcome IN (
    'ok', 'error', 'timeout', 'denied', 'pending', 'cancelled', 'unknown'
));
ALTER TABLE hivv_observatory_events DROP CONSTRAINT IF EXISTS chk_obs_events_severity;
ALTER TABLE hivv_observatory_events ADD CONSTRAINT chk_obs_events_severity CHECK (severity IN (
    'debug', 'info', 'warn', 'error', 'critical'
));
