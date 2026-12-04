-- 054_ai_key_share.sql — THE SHARE: how much of the owner's key the hive may spend.
--
-- A PERSONAL key answers to one verified scope (migration 036): only its
-- owner's requests may spend it. This migration adds the ONE exception the
-- owner can grant — a SHARE:
--
--   share_pct                 0-100. The hive may spend up to this PERCENT of
--                             the owner's OWN measured daily token spend on
--                             this key. 0 = the hive never touches it (the
--                             default, and the behaviour of every key that
--                             predates this migration).
--   share_max_tokens_per_day  an ABSOLUTE ceiling on the hive's share. The
--                             effective cap is min(share_pct% of the owner's
--                             daily tokens, this). NULL = the ratio alone.
--
-- THE LAWS (api/lib/key-share.js)
--   S1 a share is a CEILING, not a hole.
--   S2 2% of nothing is nothing — until the owner has actually spent tokens
--      on the key today, the allowance is 0.
--   S3 the owner's own traffic never counts against the share.
--   S4 a restart SHRINKS the allowance (the window is in-process) — it can
--      never hand the hive a bigger slice.
--   S5 the share never relaxes OWNERSHIP.
--
-- Why a column and not a rule: the share is a property of the KEY, and the
-- key is the thing the router already knows how to gate on. A percentage with
-- no ceiling is a hole; a ceiling with no percentage is a flat grant. Both
-- are stored so the owner can change either without a redeploy.

ALTER TABLE ai_keys ADD COLUMN IF NOT EXISTS share_pct INTEGER DEFAULT 0;

ALTER TABLE ai_keys ADD COLUMN IF NOT EXISTS share_max_tokens_per_day INTEGER;

-- The share is a NUMBER in a known range — a bad value must not become a
-- silent "no share" or a silent "everything". CHECKs, not a validator that
-- a future writer forgets.
ALTER TABLE ai_keys DROP CONSTRAINT IF EXISTS ai_keys_share_pct_range;
ALTER TABLE ai_keys ADD CONSTRAINT ai_keys_share_pct_range
    CHECK (share_pct IS NULL OR (share_pct >= 0 AND share_pct <= 100));

ALTER TABLE ai_keys DROP CONSTRAINT IF EXISTS ai_keys_share_max_positive;
ALTER TABLE ai_keys ADD CONSTRAINT ai_keys_share_max_positive
    CHECK (share_max_tokens_per_day IS NULL OR share_max_tokens_per_day >= 0);

-- The partial index keeps the (rare) shared keys findable without making the
-- common case — share_pct = 0 — pay for the index.
CREATE INDEX IF NOT EXISTS idx_ai_keys_shared
    ON ai_keys(share_pct) WHERE share_pct > 0;

-- Every key that predates this migration shares nothing: make that explicit
-- rather than leaving NULL to mean "unknown".
UPDATE ai_keys SET share_pct = 0 WHERE share_pct IS NULL;
