-- 042_hivv_memory.sql — HIVV-MEMORY: universal persistent memory (HIVV_MEMORY_PLAN.md)
--
-- WHAT THIS IS
-- ────────────
-- The RECORD layer: decisions, discoveries, procedures, commitments,
-- evidence — with an owner, a scope, a verification status, a history and
-- access grants. It is NOT the quick-note store (hivv_memory, migration 022
-- — untouched), NOT CODEMEM (hivv learn/recall — file-backed, untouched),
-- and NOT MIND (hivv_mind_cards — advertisements across homes, untouched).
-- See HIVV_MEMORY_PLAN.md §1 for the boundaries.
--
-- THE LAWS THIS SCHEMA KEEPS (plan §0)
--   law 1  every item has exactly one owner principal (verified scope).
--   law 3  history is append-only: hivv_mem_events is NEVER updated, and a
--          delete leaves a tombstone event with the content purged.
--   law 8  store enforces scope, policy gate enforces class-of-action —
--          the visibility predicate lives in api/lib/hivv-mem.js, every read.
--   law 10 bodies are never training input (HIVV_DATA_CATALOG law).
--
-- IDENTITY OF NUMBERS: 042 is taken once, completely (all M1-M3 tables) —
-- the 037/038/039 lesson: sessions collide on migration numbers, so we do
-- not come back for M3's tables later.
--
-- Idempotent throughout (AGENTS.md Known Issue 6: a failing migration ABORTS
-- the deploy — every statement here is safe to re-run, and hivv-mem.js also
-- ensureSchema()s on first write so a box that never ran this still works).

-- ── 1. the canonical records ────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS hivv_mem_items (
    item_id      UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    principal    TEXT NOT NULL,                    -- OWNER: user:<id> | visitor:<id> | node:<id>
    scope        TEXT NOT NULL DEFAULT 'personal'
                 CHECK (scope IN ('personal','home','project','community','network')),
    scope_key    TEXT,                             -- 'proj:<key>' | 'comm:<key>' when scope needs one
    category     TEXT NOT NULL DEFAULT 'semantic'
                 CHECK (category IN ('episodic','semantic','procedural','architectural',
                                     'experiential','collaborative','reference',
                                     'commitment','discovery')),
    title        TEXT NOT NULL CHECK (char_length(title) BETWEEN 1 AND 200),
    body         TEXT NOT NULL CHECK (char_length(body) <= 32000),
    tags         TEXT[] NOT NULL DEFAULT '{}'
                 CHECK (array_length(tags, 1) IS NULL OR array_length(tags, 1) <= 12),
    status       TEXT NOT NULL DEFAULT 'proposed'
                 CHECK (status IN ('proposed','observed','verified','accepted',
                                   'rejected','stale','superseded')),
    source       TEXT,                             -- 'agent:<node>' | 'human' | 'import:<what>' …
    source_ref   TEXT,                             -- url / commit / path the memory came from
    search_tsv   TSVECTOR,                         -- written at INSERT/UPDATE: to_tsvector('simple', …)
    created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    expires_at   TIMESTAMPTZ,                      -- retention policy (NULL = keep)
    -- personal/home carry no scope_key; project/community/network must
    CHECK ((scope IN ('personal','home')) = (scope_key IS NULL))
);
CREATE INDEX IF NOT EXISTS idx_hivv_mem_items_scope
    ON hivv_mem_items (scope, scope_key, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_hivv_mem_items_owner
    ON hivv_mem_items (principal, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_hivv_mem_items_tsv
    ON hivv_mem_items USING GIN (search_tsv);
CREATE INDEX IF NOT EXISTS idx_hivv_mem_items_status
    ON hivv_mem_items (status, updated_at DESC);

-- ── 2. the append-only history (law 3) ──────────────────────────────────────
-- No FK cascade on purpose: a DELETE of the item must NOT eat its history —
-- the delete path purges content from detail itself and leaves the row.
CREATE TABLE IF NOT EXISTS hivv_mem_events (
    event_id    BIGSERIAL PRIMARY KEY,
    item_id     UUID NOT NULL,
    action      TEXT NOT NULL
                CHECK (action IN ('create','update','correct','verify','reject','stale',
                                  'supersede','relate','share','unshare','feedback',
                                  'delete','import','consolidate')),
    actor       TEXT NOT NULL,                     -- verified scope of whoever did it
    detail      JSONB NOT NULL DEFAULT '{}',       -- before/after, bounded; PURGED on delete
    at          TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_hivv_mem_events_item ON hivv_mem_events (item_id, at DESC);
CREATE INDEX IF NOT EXISTS idx_hivv_mem_events_at   ON hivv_mem_events (at DESC);

-- ── 3. evidence — claims stay separable from their grounds (law 4) ─────────
CREATE TABLE IF NOT EXISTS hivv_mem_evidence (
    evidence_id BIGSERIAL PRIMARY KEY,
    item_id     UUID NOT NULL REFERENCES hivv_mem_items(item_id) ON DELETE CASCADE,
    kind        TEXT NOT NULL DEFAULT 'note'
                CHECK (kind IN ('note','url','commit','test_run','measurement','quote','document')),
    ref         TEXT,
    note        TEXT CHECK (note IS NULL OR char_length(note) <= 2000),
    actor       TEXT NOT NULL,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_hivv_mem_evidence_item ON hivv_mem_evidence (item_id);

-- ── 4. relations between memories (understanding, principle 2) ──────────────
CREATE TABLE IF NOT EXISTS hivv_mem_relations (
    src         UUID NOT NULL REFERENCES hivv_mem_items(item_id) ON DELETE CASCADE,
    dst         UUID NOT NULL REFERENCES hivv_mem_items(item_id) ON DELETE CASCADE,
    kind        TEXT NOT NULL DEFAULT 'related'
                CHECK (kind IN ('related','supports','contradicts','supersedes',
                                'derived_from','part_of')),
    principal   TEXT NOT NULL,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (src, dst, kind),
    CHECK (src <> dst)
);
CREATE INDEX IF NOT EXISTS idx_hivv_mem_relations_dst ON hivv_mem_relations (dst);

-- ── 5. scope registry (project / community definitions) ────────────────────
CREATE TABLE IF NOT EXISTS hivv_mem_scopes (
    scope_key   TEXT PRIMARY KEY,
    kind        TEXT NOT NULL CHECK (kind IN ('project','community')),
    label       TEXT NOT NULL CHECK (char_length(label) BETWEEN 1 AND 120),
    created_by  TEXT NOT NULL,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- ── 6. access grants — membership is a ROW, never an assumption ─────────────
CREATE TABLE IF NOT EXISTS hivv_mem_access (
    scope_key   TEXT,                              -- a scope grant …
    item_id     UUID,                              -- … OR a per-item grant (exactly one)
    principal   TEXT NOT NULL,                     -- who receives it
    permission  TEXT NOT NULL CHECK (permission IN ('read','write')),
    granted_by  TEXT NOT NULL,
    expires_at  TIMESTAMPTZ,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CHECK ((scope_key IS NULL) <> (item_id IS NULL))
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_hivv_mem_access_scope
    ON hivv_mem_access (scope_key, principal, permission) WHERE item_id IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS idx_hivv_mem_access_item
    ON hivv_mem_access (item_id, principal, permission) WHERE scope_key IS NULL;

-- ── 7. retrieval feedback — the only place a query's SHA-256 may live ───────
CREATE TABLE IF NOT EXISTS hivv_mem_feedback (
    feedback_id  BIGSERIAL PRIMARY KEY,
    item_id      UUID NOT NULL REFERENCES hivv_mem_items(item_id) ON DELETE CASCADE,
    principal    TEXT NOT NULL,
    useful       BOOLEAN NOT NULL,
    query_digest TEXT,                             -- sha256 — NEVER the raw query (law 10)
    note         TEXT CHECK (note IS NULL OR char_length(note) <= 1000),
    created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_hivv_mem_feedback_item ON hivv_mem_feedback (item_id);

-- ── 8. the three capabilities (full 008 shape; mirror lives in
--        BUILTIN_CAPABILITIES in api/lib/capabilities.js — the lockstep law) ─
INSERT INTO hivv_capabilities (key, label, tier, description, default_verdict, requires_consent)
VALUES
 ('memory.write',    'HIVV-MEMORY — write memories',    'data',
  'Create, correct, verify or forget memories in scopes you own or belong to',
  'allow', false),
 ('memory.discover', 'HIVV-MEMORY — discover memories', 'read',
  'Search, list and retrieve memories you are GRANTED — visibility is enforced per row',
  'allow', false),
 ('memory.share',    'HIVV-MEMORY — share memories',    'side-effect',
  'Grant another principal access, or widen a memory beyond its current scope',
  'ask', true)
ON CONFLICT (key) DO NOTHING;
