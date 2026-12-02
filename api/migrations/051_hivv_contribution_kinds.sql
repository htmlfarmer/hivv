-- 051_hivv_contribution_kinds.sql — the HIVV AI CONTRIBUTION SCORE, typed.
--
-- RENUMBERED from 050: two sessions reached for the same number inside one
-- window (the other landed 050_hivv_graph_edges.sql first, from the K-series
-- already in main when this branch rebased). Whoever lands second renumbers —
-- the 037/038/039 lesson — and the deploy gate caught it as three separate
-- failures and rolled back cleanly. The objects below were already applied by
-- that attempt; every statement is idempotent, so re-running is a no-op.
--
-- WHY: honey has always been ONE number per bee (minutes · jobs · tokens ·
-- merged proposals). "How much did this bee contribute?" therefore had one
-- answer, and it could not say WHAT was contributed — a bee serving eight
-- models and one sharing none looked identical if their totals matched.
-- The contribution score needs the ledger read BY KIND, so the kinds have
-- to exist and the events have to be recorded.
--
-- Two new kinds are STATE observed as a DELTA, not discrete events: a bee
-- does not "do" model_shared once, it continuously serves N models. The
-- sweep (honey.js) diffs the announced count against a cursor, exactly the
-- way it already diffs tasks_completed against seen_jobs — so a restart
-- never re-awards and a shrinking count never awards at all.
--
-- The other kinds (benchmark · key_donated · knowledge) are true events and
-- need no cursor: they are awarded at the door that observes them.
--
-- hivv_honey_events.kind is TEXT with no CHECK — deliberately: adding a
-- kind must never require a migration that carries a vocabulary forward
-- (the 017/031/037 lesson). The vocabulary lives in honey.js HONEY_PER.

ALTER TABLE hivv_node_stats ADD COLUMN IF NOT EXISTS seen_models INTEGER NOT NULL DEFAULT 0;
ALTER TABLE hivv_node_stats ADD COLUMN IF NOT EXISTS seen_tools  INTEGER NOT NULL DEFAULT 0;

-- The breakdown reads SUM(amount) GROUP BY kind per node — this is the
-- query the contribution door runs, so it needs the index.
CREATE INDEX IF NOT EXISTS hivv_honey_events_node_kind
    ON hivv_honey_events (node_id, kind);

-- Safe to re-run (idempotent), same shape as 043/048/049.
