-- 054_hivv_feedback_ledger.sql
--
-- THE FEEDBACK LEDGER'S TRAIL.
--
-- `hivv submit` writes a row into hivv_feedback. For three weeks nothing
-- read that table and nothing recorded what happened to it: thirty reports
-- sat at status='open' (a production outage, two open SECURITY findings,
-- every deploy-hazard report) and the ids between 1 and 580 had ~550 gaps
-- where rows had been deleted with NOTHING left behind them. A ledger that
-- can lose rows silently is not a ledger.
--
-- hivv_feedback_events is the trail: every filing, every answer, every
-- deletion. The row itself can still be deleted (a spam report, a test
-- row) — but the EVENT survives, so "what happened to report 412?" has an
-- answer forever.
--
-- It also seeds the capability the toolkit's `feedback` tool is gated on.
-- The lockstep law: api/lib/capabilities.js BUILTIN_CAPABILITIES mirrors
-- this row exactly, and TOOL_CAPS maps the tool to this key.

CREATE TABLE IF NOT EXISTS hivv_feedback_events (
    id          BIGSERIAL PRIMARY KEY,
    feedback_id BIGINT,
    event       TEXT NOT NULL,
    actor       TEXT,
    detail      JSONB DEFAULT '{}',
    at          TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_feedback_events_fid ON hivv_feedback_events(feedback_id);
CREATE INDEX IF NOT EXISTS idx_feedback_events_at  ON hivv_feedback_events(at DESC);
CREATE INDEX IF NOT EXISTS idx_feedback_events_ev  ON hivv_feedback_events(event);

-- The gateway connects as a role that may not own a table created by the
-- migration role (the 020 lesson: a table nobody can write is a table
-- nobody writes).
GRANT ALL ON hivv_feedback_events TO hivv;

-- The capability the toolkit's `feedback` tool is gated on. tier 'data' +
-- verdict 'allow' on purpose: filing a report is a low-risk write into a
-- queue a human triages — the same posture as data.memory. The rate limit
-- (per principal, per hour) is in api/lib/feedback.js, not in the gate.
INSERT INTO hivv_capabilities (key, label, tier, description, default_verdict, requires_consent)
VALUES ('feedback.report', 'Report a bug or request', 'data',
  'File a bug report, suggestion, complaint or help request with the maintainers — and read back whether anyone answered',
  'allow', false)
ON CONFLICT (key) DO UPDATE SET
    label = EXCLUDED.label,
    tier = EXCLUDED.tier,
    description = EXCLUDED.description,
    default_verdict = EXCLUDED.default_verdict,
    requires_consent = EXCLUDED.requires_consent,
    updated_at = NOW();
