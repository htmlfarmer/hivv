-- Migration 043: HIVV-OBSERVATORY Phase 1 — the canonical event store.
-- Plan: HIVV_OBSERVATORY_PLAN.md §8, first dev tasks 1–3.
--
-- hivv_events is the ONE place subsystems land normalised, correlated
-- events so the Observatory can answer "given this trace / task / home,
-- what happened, in what order, and what did it touch?" Eleven subsystems
-- already record things; none of them can be joined across.
--
-- It does NOT replace them: telemetry keeps counters and histograms
-- (aggregates), request-provenance keeps the per-request ledger (the
-- privacy boundary — digests only), task-queue keeps its state machine.
-- This table stores the EVENTS they emit, in the envelope defined by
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

CREATE TABLE IF NOT EXISTS hivv_events (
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
CREATE INDEX IF NOT EXISTS idx_events_ts    ON hivv_events (ts DESC);
CREATE INDEX IF NOT EXISTS idx_events_kind  ON hivv_events (kind, ts DESC);
CREATE INDEX IF NOT EXISTS idx_events_trace ON hivv_events (trace_id) WHERE trace_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_events_task  ON hivv_events (task_id)  WHERE task_id  IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_events_home  ON hivv_events (home_id)  WHERE home_id  IS NOT NULL;

-- The closed vocabularies as CHECKs — an open vocabulary is how 'warn' and
-- 'warning' become two series that never join. Same lesson as the incident
-- type list: if it ever extends, carry the FULL list forward (017/031/037).
ALTER TABLE hivv_events DROP CONSTRAINT IF EXISTS chk_events_outcome;
ALTER TABLE hivv_events ADD CONSTRAINT chk_events_outcome CHECK (outcome IN (
    'ok', 'error', 'timeout', 'denied', 'pending', 'cancelled', 'unknown'
));
ALTER TABLE hivv_events DROP CONSTRAINT IF EXISTS chk_events_severity;
ALTER TABLE hivv_events ADD CONSTRAINT chk_events_severity CHECK (severity IN (
    'debug', 'info', 'warn', 'error', 'critical'
));
