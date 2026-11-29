-- Migration 037: HIVV-GUARD — trust & anomaly intelligence
-- Plan: HIVV_GUARD_PLAN.md. Hub-side only: nodes cannot write signals or
-- trust about themselves (same law as honey).
--
-- Three tables + the incident vocabulary:
--   hivv_guard_baselines — per-node per-metric running stats (Welford/EWMA/robust)
--   hivv_guard_models    — persisted AE windows so a restart doesn't reset learning
--   hivv_guard_signals   — the anomaly signal log (append, dismiss, expire)
--   hivv_guard_trust     — current trust score per node (NULL = unproven)

CREATE TABLE IF NOT EXISTS hivv_guard_baselines (
    node_id     VARCHAR(255)  NOT NULL,
    metric      VARCHAR(64)   NOT NULL,
    n           BIGINT        NOT NULL DEFAULT 0,   -- observations counted (Welford)
    mean        DOUBLE PRECISION,                   -- Welford mean
    m2          DOUBLE PRECISION,                   -- Welford sum of squared deviations
    ewma        DOUBLE PRECISION,                   -- smoothed level (alpha from config)
    last_value  DOUBLE PRECISION,
    updated_at  TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
    PRIMARY KEY (node_id, metric)
);

CREATE TABLE IF NOT EXISTS hivv_guard_models (
    node_id      VARCHAR(255) PRIMARY KEY,
    state        JSONB        NOT NULL DEFAULT '{}', -- { window:[[...]], components, error_ewma, error_m2, error_n }
    observations INT          NOT NULL DEFAULT 0,
    updated_at   TIMESTAMPTZ  NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS hivv_guard_signals (
    id            BIGSERIAL     PRIMARY KEY,
    node_id       VARCHAR(255)  NOT NULL,
    kind          VARCHAR(64)   NOT NULL,
    severity      VARCHAR(20)   NOT NULL DEFAULT 'medium',
    score         DOUBLE PRECISION NOT NULL DEFAULT 0,   -- 0..1 anomaly strength
    summary       TEXT          NOT NULL DEFAULT '',
    evidence      JSONB         NOT NULL DEFAULT '{}',
    provenance    VARCHAR(20)   NOT NULL DEFAULT 'hub-observed',  -- hub-observed | node-claimed
    state         VARCHAR(20)   NOT NULL DEFAULT 'active',        -- active | dismissed | expired
    detected_at   TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
    expires_at    TIMESTAMPTZ,                                    -- auto-expire → trust recovers
    dismissed_by  VARCHAR(255),
    dismissed_at  TIMESTAMPTZ,
    CONSTRAINT chk_guard_severity CHECK (severity IN ('low', 'medium', 'high', 'critical')),
    CONSTRAINT chk_guard_state    CHECK (state IN ('active', 'dismissed', 'expired')),
    CONSTRAINT chk_guard_provenance CHECK (provenance IN ('hub-observed', 'node-claimed'))
);

CREATE INDEX IF NOT EXISTS idx_guard_signals_node  ON hivv_guard_signals(node_id, detected_at DESC);
CREATE INDEX IF NOT EXISTS idx_guard_signals_state ON hivv_guard_signals(state, severity, detected_at DESC);
CREATE INDEX IF NOT EXISTS idx_guard_signals_kind  ON hivv_guard_signals(kind, detected_at DESC);

CREATE TABLE IF NOT EXISTS hivv_guard_trust (
    node_id         VARCHAR(255) PRIMARY KEY,
    trust           DOUBLE PRECISION,              -- NULL = unproven (no data ≠ 0 ≠ 100)
    unproven        BOOLEAN      NOT NULL DEFAULT TRUE,
    worst_kind      VARCHAR(64),
    active_signals  INT          NOT NULL DEFAULT 0,
    updated_at      TIMESTAMPTZ  NOT NULL DEFAULT NOW()
);

-- Incident vocabulary: 006's CHECK is a closed list — extend it with GUARD's
-- types so a guard signal can raise a real incident the existing
-- resolve/dismiss flow already understands.
-- (CHECK constraints can't be ALTERed in place — same pattern as 017/031.
--  Every extension carries the FULL list forward or later inserts break.)
ALTER TABLE hivv_incidents DROP CONSTRAINT IF EXISTS chk_incident_type;
ALTER TABLE hivv_incidents ADD CONSTRAINT chk_incident_type CHECK (incident_type IN (
    'node_offline', 'node_stale', 'node_restart_loop', 'node_crash',
    'port_unreachable', 'model_unavailable', 'network_partition',
    'hub_unreachable', 'auth_failure', 'config_error',
    'upgrade_suspicious', 'upgrade_failed',
    'identity_revoked',
    'guard_counter_regression', 'guard_resource_spike', 'guard_task_failures',
    'guard_capability_mismatch', 'guard_behavior_drift', 'guard_traffic_surge',
    'guard_registration_churn'
));
