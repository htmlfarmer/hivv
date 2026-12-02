-- 052_hivv_route_wisdom.sql — p_wise's evidence: what the hive has observed
-- about (node, model, bucket). Plan: HIVV_QUALITY_ROUTING_PLAN.md Phase B
-- (recommendation #3), math from HIVV_ROUTING_PLAN.md §2.
--
-- WHY A TABLE AT ALL: the benchmark answers "how good is this MODEL?" — one
-- number, global, slow-moving. Routing needs "how good has this model been
-- ON THIS KIND OF TASK, ON THIS BEE?" — that is (node, model, bucket), and
-- it cannot be derived from anything the hive already keeps. Perf knows how
-- FAST a pair is; provenance knows whether it ERRORED; neither knows whether
-- a code request came back CORRECT.
--
-- THE MATH (§2, verbatim in structure): Laplace-smoothed
--     p = (alpha + 1) / (alpha + beta + 2)
-- alpha counts successes, beta counts failures. samples is NOT decayed with
-- them — it records how much evidence ever existed, which is what §2's
-- "samples < 20 ⇒ clamp toward 0.5 (cold start = humility)" reads. Decaying
-- it too would make old evidence look like no evidence.
--
-- bucket='*' IS THE UNBUCKETED PRIOR (plan B4). Raw prompts are never stored
-- (provenance keeps digests), so 30 days of history CANNOT be bucketed — it
-- seeds alpha/beta for '*' only, giving a global prior from history while
-- per-bucket rows refine live as outcomes are observed. Without '*' every
-- new bucket would start from nothing and day-1 routing would be blind.
--
-- NO CHECK ON bucket (the 017/031 lesson): adding a bucket must never need
-- a migration that carries a vocabulary forward. The vocabulary lives in
-- route-bucket.js — one place, no lockstep.
--
-- Never node-self-reported: alpha/beta are written only by the hub from
-- observed outcomes (the honey law applied to routing — a bee cannot grade
-- its own homework).

CREATE TABLE IF NOT EXISTS hivv_route_wisdom (
    node_id    TEXT NOT NULL,
    model      TEXT NOT NULL,
    bucket     TEXT NOT NULL,                 -- chat|code|math|...|'*'
    alpha      DOUBLE PRECISION NOT NULL DEFAULT 0,   -- successes
    beta       DOUBLE PRECISION NOT NULL DEFAULT 0,   -- failures
    samples    INTEGER NOT NULL DEFAULT 0,            -- evidence ever seen
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (node_id, model, bucket)
);

-- The hot read is BY BUCKET (the classifier already chose one, so the query
-- is "every candidate's row in this bucket").
CREATE INDEX IF NOT EXISTS hivv_route_wisdom_bucket
    ON hivv_route_wisdom (bucket);

-- Decay sweeps and backfill both scan by age.
CREATE INDEX IF NOT EXISTS hivv_route_wisdom_updated
    ON hivv_route_wisdom (updated_at);

-- Safe to re-run (idempotent), same shape as 043/048/049/051.
