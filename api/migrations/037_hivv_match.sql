-- 037_hivv_match.sql — HIVV-MATCH: semantic capability discovery (HIVV_MATCH_PLAN.md)
--
-- The matcher answers "who/what in this hive can do THIS task?" from free
-- text. Two tables:
--
--   hivv_match_log    one row per match. PRIVACY: the raw query is NEVER
--                     stored — only its sha256 digest, its length, and a
--                     384-dim hashed vector (a lossy projection, not a
--                     reversible message). Same law as hivv_request_provenance.
--   hivv_match_weights  the learner: '<bucket>::<doc>' success/fail counters.
--                     bucket = the top-2 ontology concept ids of the query —
--                     never text. The posterior multiplier is clamped to
--                     [0.80, 1.25] in api/lib/match.js: learning nudges a
--                     near-tie, it can never overturn semantic evidence.
--
-- outcome settles from two doors (HIVV_MATCH_PLAN.md §3.5):
--   feedback   POST /api/match/:id/feedback  {outcome}
--   provenance the caller forwards match_id on the chat request; the
--              provenance record settles it from the real success bit.
--              That link is hivv_request_provenance.match_id below.
--
-- Idempotent throughout (AGENTS.md Known Issue 6: a failing migration only
-- warns on deploy — every statement here is safe to re-run, and the engine
-- also ensureSchema()s on first write so a box that never ran this still works).

CREATE TABLE IF NOT EXISTS hivv_match_log (
    match_id       UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    query_digest   TEXT NOT NULL,
    query_len      INT NOT NULL DEFAULT 0,
    vector         REAL[],
    concepts       TEXT[] NOT NULL DEFAULT '{}',
    results        JSONB NOT NULL DEFAULT '[]'::jsonb,
    engine         TEXT NOT NULL DEFAULT 'deterministic',
    principal      TEXT,
    outcome        TEXT NOT NULL DEFAULT 'pending',   -- pending | success | failure
    outcome_source TEXT,                              -- feedback | provenance
    chosen         TEXT,
    created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at     TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_hivv_match_log_created ON hivv_match_log (created_at DESC);
-- The settle sweep looks for pending rows; the partial index keeps the
-- settled majority out of it.
CREATE INDEX IF NOT EXISTS idx_hivv_match_log_pending
    ON hivv_match_log (created_at) WHERE outcome = 'pending';

CREATE TABLE IF NOT EXISTS hivv_match_weights (
    key        TEXT PRIMARY KEY,          -- '<bucket>::<doc>' — bucket is concept ids, never text
    success    INT NOT NULL DEFAULT 0,
    fail       INT NOT NULL DEFAULT 0,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- The automatic learning link: a chat request that carries X-Hivv-Match-Id
-- (or body match_id) records which match it came from, so provenance's
-- existing success bit can settle the match without anyone clicking anything.
ALTER TABLE hivv_request_provenance
    ADD COLUMN IF NOT EXISTS match_id TEXT;

CREATE INDEX IF NOT EXISTS idx_hivv_request_provenance_match
    ON hivv_request_provenance (match_id) WHERE match_id IS NOT NULL;
