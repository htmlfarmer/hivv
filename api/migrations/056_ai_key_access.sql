-- 056_ai_key_access.sql — WHO may spend a key.
--
-- A personal key used to have exactly two states: MINE (the owner only) or
-- THE HIVE (anybody, bounded by a share ceiling). That is too coarse for the
-- real world: there is a third answer, and it is the common one — "me, and
-- these specific bees and people".
--
-- So the key carries an ACCESS SCOPE and, for the list scope, a WHO:
--
--   access_scope   owner (default) | hive | list
--                  owner  only the verified owner of the key
--                  hive   the owner, plus the whole hive — bounded by
--                         share_pct / share_max_tokens_per_day
--                  list   the owner, plus EXACTLY the principals named
--                         in share_to
--   share_to       a comma-separated list of principals, used by the list
--                   scope: 'node:ashy', 'user:9', 'hive:kwaai'
--
-- WHY A COLUMN AND NOT A RULE: the ownership gate in the router already
-- decides who may spend a key, and it must stay a HARD filter — the model
-- pin may be relaxed (K1), the ACCESS may never be. So the access scope lives
-- on the key, next to the binding it modifies.
--
-- NULL / unknown scope = owner. A bad value must not widen anything.

-- NO DEFAULT. A default would pre-fill every existing row with 'owner' and
-- the UPDATEs below (which key on NULL) would never fire — and a re-run of
-- this migration would then flip an operator's deliberate 'owner' back to
-- 'hive'. NULL means the owner's scope, and only the first run touches it.
ALTER TABLE ai_keys ADD COLUMN IF NOT EXISTS access_scope TEXT;

ALTER TABLE ai_keys ADD COLUMN IF NOT EXISTS share_to TEXT;

-- The scope is a closed vocabulary. A typo must not become "the hive".
ALTER TABLE ai_keys DROP CONSTRAINT IF EXISTS ai_keys_access_scope_values;
ALTER TABLE ai_keys ADD CONSTRAINT ai_keys_access_scope_values
    CHECK (access_scope IS NULL OR access_scope IN ('owner', 'hive', 'list'));

-- Every key that predates this migration is the owner's alone — UNLESS it
-- already carried a share, which meant "the hive may use this, up to that
-- ceiling". Preserving THAT meaning is the point: a migration must not
-- quietly narrow a key the operator already opened.
UPDATE ai_keys SET access_scope = 'owner' WHERE access_scope IS NULL AND COALESCE(share_pct, 0) = 0;
UPDATE ai_keys SET access_scope = 'hive'  WHERE access_scope IS NULL AND COALESCE(share_pct, 0) > 0;

-- The access scope is worth finding: a list scope is a shared key, and the
-- partial index keeps the (rare) shared ones findable without making the
-- common case — owner — pay for the index.
CREATE INDEX IF NOT EXISTS idx_ai_keys_access_scope
    ON ai_keys(access_scope) WHERE access_scope IS NOT NULL AND access_scope <> 'owner';
