-- 050_hivv_graph_edges.sql — K5.1: THE KNOWLEDGE GRAPH, v1 (edges only).
-- Plan: HIVV_KNOWLEDGE_OBSERVATORY_PLAN.md §9 — "PostgreSQL relationship
-- tables and recursive queries are a perfectly reasonable starting point";
-- no graph database, no embeddings here. This table powers WHY explanations
-- ("why did this answer come from node B?") and change-impact queries.
--
-- THE LAWS (enforced in api/lib/graph.js, pinned by tests):
--   1. APPEND-ONLY. No UPDATE of src/dst/relation; the primary key makes
--      re-projection idempotent (ON CONFLICT DO NOTHING). An edge is a
--      claim about what happened, and what happened does not change.
--   2. EVERY EDGE IS TRACEABLE. evidence_ref names the obs-event id (or
--      provenance request_id) that produced it — a graph nobody can audit
--      is a rumour with indexes (observatory law 5, applied to edges).
--   3. KINDS ARE A CLOSED VOCABULARY (the plan's spine + its side objects).
--      Carried FORWARD in full here — the 017/031 lesson: every future
--      migration that extends it re-states the WHOLE set, never a subset.
--      Id SHAPES are validated in JS per kind (graph.js), like obs-event:
--      SQL cannot express "uuid for request, hostname for node".
--   4. relation is SHAPE-checked, not vocabulary-checked: ^[a-z][a-z0-9_]*$.
--      A closed relation list would need a migration for every new verb;
--      the kinds are the joins that must not drift, the verbs are prose.
--   5. NO PRINCIPAL, NO BODY, NO PROMPT. Ids and relations only — the
--      memory-value law applied to the graph. Digests are fine; text is not.
--   6. Local-first: pool === null serves everything from the in-memory
--      ring + file in $HIVV_DATA_DIR/hivv-graph/. This table is the
--      durable path, not the only path.

CREATE TABLE IF NOT EXISTS hivv_graph_edges (
    src_kind     TEXT        NOT NULL,
    src_id       TEXT        NOT NULL,
    dst_kind     TEXT        NOT NULL,
    dst_id       TEXT        NOT NULL,
    relation     TEXT        NOT NULL,
    evidence_ref TEXT,                           -- obs-event id / request_id (law 2)
    observed_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
    weight       DOUBLE PRECISION NOT NULL DEFAULT 1.0,

    PRIMARY KEY (src_kind, src_id, dst_kind, dst_id, relation),

    CONSTRAINT chk_graph_src_kind CHECK (src_kind IN (
        'human', 'identity', 'agent', 'task', 'routing', 'node', 'model',
        'tool', 'result', 'memory', 'home', 'project', 'permission',
        'policy', 'repository', 'event', 'evidence', 'card', 'request',
        'match', 'proposal')),
    CONSTRAINT chk_graph_dst_kind CHECK (dst_kind IN (
        'human', 'identity', 'agent', 'task', 'routing', 'node', 'model',
        'tool', 'result', 'memory', 'home', 'project', 'permission',
        'policy', 'repository', 'event', 'evidence', 'card', 'request',
        'match', 'proposal')),
    CONSTRAINT chk_graph_relation CHECK (relation ~ '^[a-z][a-z0-9_]*$'),
    CONSTRAINT chk_graph_weight  CHECK (weight >= 0 AND weight <= 1),
    CONSTRAINT chk_graph_ids     CHECK (src_id <> '' AND dst_id <> '')
);

-- The WHY query walks OUT from a node; impact walks IN. Both also time-slice.
CREATE INDEX IF NOT EXISTS idx_graph_edges_src ON hivv_graph_edges (src_kind, src_id);
CREATE INDEX IF NOT EXISTS idx_graph_edges_dst ON hivv_graph_edges (dst_kind, dst_id);
CREATE INDEX IF NOT EXISTS idx_graph_edges_obs  ON hivv_graph_edges (observed_at DESC);
CREATE INDEX IF NOT EXISTS idx_graph_edges_ev   ON hivv_graph_edges (evidence_ref)
    WHERE evidence_ref IS NOT NULL;
