-- Migration 039: HIVV-GUARD Phase 3B — relationship edges + the 8th kind.
-- Plan: HIVV_GUARD_PLAN.md §1/§5.
--
-- hivv_guard_edges: WHO talked to WHICH bee, per hour, as DIGESTS — the
-- temporal layer's durable data (the TGN rides HIVV-NET's pipeline later;
-- the statistical drift detector reads the live provenance query and this
-- table keeps the history across restarts). Raw principals never land here:
-- sha256[:16] only (the hub already stores principals in provenance; the
-- EDGES are what get published/displayed, so edges carry digests by law).

CREATE TABLE IF NOT EXISTS hivv_guard_edges (
    id               BIGSERIAL    PRIMARY KEY,
    node_id          VARCHAR(255) NOT NULL,
    principal_digest CHAR(16)     NOT NULL,
    bucket           TIMESTAMPTZ  NOT NULL,
    requests         INT          NOT NULL DEFAULT 0,
    failures         INT          NOT NULL DEFAULT 0,
    updated_at       TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
    CONSTRAINT uq_guard_edge UNIQUE (node_id, principal_digest, bucket)
);

CREATE INDEX IF NOT EXISTS idx_guard_edges_node ON hivv_guard_edges (node_id, bucket DESC);
CREATE INDEX IF NOT EXISTS idx_guard_edges_bucket ON hivv_guard_edges (bucket DESC);

-- Incident vocabulary gains guard_relationship_drift (CHECK can't be ALTERed
-- in place — same pattern as 017/031/037, EVERY extension carries the full
-- list forward or later inserts break).
ALTER TABLE hivv_incidents DROP CONSTRAINT IF EXISTS chk_incident_type;
ALTER TABLE hivv_incidents ADD CONSTRAINT chk_incident_type CHECK (incident_type IN (
    'node_offline', 'node_stale', 'node_restart_loop', 'node_crash',
    'port_unreachable', 'model_unavailable', 'network_partition',
    'hub_unreachable', 'auth_failure', 'config_error',
    'upgrade_suspicious', 'upgrade_failed',
    'identity_revoked',
    'guard_counter_regression', 'guard_resource_spike', 'guard_task_failures',
    'guard_capability_mismatch', 'guard_behavior_drift', 'guard_traffic_surge',
    'guard_registration_churn', 'guard_relationship_drift'
));
