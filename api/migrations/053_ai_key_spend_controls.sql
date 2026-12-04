-- 053_ai_key_spend_controls.sql — S7: the missing half of key donation.
--
-- Grants/expiry/revocation (hivv_grants) already existed, and K2 shipped
-- requests/hour + tokens/day caps. What a donor could NOT do: cap the
-- MONTH (the day cap bounds a month only if the donor set one), forbid a
-- model their key must never serve, or SEE the spend. "Nobody donates a
-- key they cannot cap" — HIVV_BACKLOG §S7.
--
-- Idempotent on purpose: deploy re-runs CHANGED migrations (K4.2 lesson).
ALTER TABLE ai_keys ADD COLUMN IF NOT EXISTS max_tokens_per_month INTEGER;
ALTER TABLE ai_keys ADD COLUMN IF NOT EXISTS model_deny TEXT;
ALTER TABLE ai_keys ADD COLUMN IF NOT EXISTS usage_token VARCHAR(64);

-- Only rows that HAVE a token are unique (NULLs are all "no token").
CREATE UNIQUE INDEX IF NOT EXISTS idx_ai_keys_usage_token
    ON ai_keys (usage_token) WHERE usage_token IS NOT NULL;
