-- 039_hivv_mind.sql — HIVV-MIND: knowledge cards across homes (HIVV_MIND_PLAN.md)
--
-- COORDINATION NOTE: a concurrent session is building 039_hivv_guard_edges.sql
-- (seen uncommitted in the production tree while this landed). Migration
-- numbers must stay contiguous (test_migrations_are_contiguous), so both
-- cannot hold 039 once the other lands — WHOEVER LANDS SECOND RENUMBERS
-- (the 037/038 MATCH-vs-GUARD lesson). This file landed first.
--
-- Every home may ADVERTISE an abstraction of its private knowledge base.
-- The underlying documents never leave the home. Three tables:
--
--   hivv_mind_cards        the advertisement: title + declared-public abstract
--                          + tags + kind + visibility. NOTHING else is accepted
--                          — mind.sanitize() refuses unknown fields at the door
--                          (400 refused_field), so the store cannot be talked
--                          into holding a document.
--   hivv_mind_links        declared relations between cards (or a card and an
--                          external URL): related | cites | solves | extends.
--   hivv_mind_fingerprints OPT-IN duplicate detection: sha256 of a normalized
--                          document, published only with dedupe:true. Query-only
--                          — never listed, never enumerable. Both sides opt in.
--
-- PRIVACY: a card is an advertisement, never a document (law 1). Visibility
-- ('hive' default = signed identities only; 'public' = everyone) is enforced
-- on every read path in api/lib/mind.js. No sample cards are seeded — a
-- seeded row would be sample data pretending to be a mind (the fleet law).
--
-- Capabilities: knowledge.advertise (side-effect / ask — an abstraction leaves
-- the home) and knowledge.discover (read / allow — reads only what already
-- left). The BUILTIN_CAPABILITIES mirror in api/lib/capabilities.js carries
-- the same two rows (lockstep law).
--
-- Idempotent throughout (AGENTS.md Known Issue 6: a failing migration only
-- warns on deploy — every statement here is safe to re-run, and mind.js also
-- ensureSchema()s on first write so a box that never ran this still works).

CREATE TABLE IF NOT EXISTS hivv_mind_cards (
    card_id     UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    principal   TEXT NOT NULL,              -- who advertised: user:<id> | visitor:<id> | node:<id>
    node_id     TEXT,                       -- the advertising home, when the publisher is a bee
    kind        TEXT NOT NULL DEFAULT 'research'
                CHECK (kind IN ('research','project','problem','solution','expertise','idea')),
    title       TEXT NOT NULL CHECK (char_length(title) BETWEEN 1 AND 200),
    abstract    TEXT NOT NULL CHECK (char_length(abstract) BETWEEN 1 AND 1000),
    tags        TEXT[] NOT NULL DEFAULT '{}'
                CHECK (array_length(tags, 1) IS NULL OR array_length(tags, 1) <= 10),
    concepts    TEXT[] NOT NULL DEFAULT '{}',   -- server-computed (ontology), never client-supplied
    visibility  TEXT NOT NULL DEFAULT 'hive'
                CHECK (visibility IN ('public','hive')),
    doc_count   INT CHECK (doc_count IS NULL OR (doc_count >= 0 AND doc_count <= 1000000)),
    url         TEXT CHECK (url IS NULL OR url ~ '^https?://'),
    created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_hivv_mind_cards_kind
    ON hivv_mind_cards (kind, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_hivv_mind_cards_visibility
    ON hivv_mind_cards (visibility, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_hivv_mind_cards_principal
    ON hivv_mind_cards (principal, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_hivv_mind_cards_concepts
    ON hivv_mind_cards USING GIN (concepts);

-- Declared relations. dst is EITHER a card uuid OR an http(s) url (the CHECK
-- pins the shape) — a single NOT NULL column, because Postgres PRIMARY KEY
-- columns are implicitly NOT NULL and a nullable-pair PK would reject the
-- very rows it exists to hold. Incoming links are cleaned by retract() in JS.
CREATE TABLE IF NOT EXISTS hivv_mind_links (
    src         UUID NOT NULL REFERENCES hivv_mind_cards(card_id) ON DELETE CASCADE,
    dst         TEXT NOT NULL,
    kind        TEXT NOT NULL DEFAULT 'related'
                CHECK (kind IN ('related','cites','solves','extends')),
    principal   TEXT NOT NULL,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CHECK (dst ~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
           OR dst ~ '^https?://'),
    PRIMARY KEY (src, dst, kind)
);
CREATE INDEX IF NOT EXISTS idx_hivv_mind_links_dst
    ON hivv_mind_links (dst);

-- Fingerprints: query-only, both sides opt in (HIVV_MIND_PLAN.md §4.3).
-- Multiple homes hold the same document → one row per (fp, card).
CREATE TABLE IF NOT EXISTS hivv_mind_fingerprints (
    fp          TEXT NOT NULL,               -- sha256 hex of the NORMALIZED document
    card_id     UUID NOT NULL REFERENCES hivv_mind_cards(card_id) ON DELETE CASCADE,
    principal   TEXT NOT NULL,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (fp, card_id)
);
CREATE INDEX IF NOT EXISTS idx_hivv_mind_fingerprints_fp
    ON hivv_mind_fingerprints (fp);

-- The two capabilities (full 008 shape). ON CONFLICT: posture changes later
-- are UPDATEs (the 011/022 pattern), never a second INSERT.
INSERT INTO hivv_capabilities (key, label, tier, description, default_verdict, requires_consent)
VALUES (
    'knowledge.advertise', 'HIVV-MIND — advertise knowledge', 'side-effect',
    'Publish or retract a knowledge card or fingerprint — an abstraction of private knowledge leaves the home',
    'ask', true
), (
    'knowledge.discover', 'HIVV-MIND — discover knowledge', 'read',
    'Search, list and relate knowledge cards that were PUBLISHED — reads only what already left the home',
    'allow', false
)
ON CONFLICT (key) DO NOTHING;
