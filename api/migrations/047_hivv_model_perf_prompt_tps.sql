-- 047_hivv_model_perf_prompt_tps.sql — persist what a bee's PROMPT costs,
-- and count how often OUR budget was the thing that ran out.
--
-- WHY ewma_prompt_tps (found 2026-12-01, "traffic is never routed to yalla")
--   The adaptive local timeout is sized as: promptTokens / prompt-t/s + the
--   generation allowance. `prompt_tps` is measured by the router on every
--   completion — and then thrown away, because it had no column. After ANY
--   gateway restart `perf.seed()` rehydrated every row with prompt_tps = 0,
--   so the budget silently fell back to the flat 15s cap for the whole hive
--   until enough traffic re-measured it. On a hive doing a handful of
--   requests a day that is not "eventually" — that is never. A measurement
--   the routing decision depends on has to survive the restart that made
--   routing depend on it (the same argument as 030's ewma_ttfb_ms).
--
-- WHY timeout_count
--   A timeout is not a crash, and reporting the two as one number is how
--   yalla spent nine days looking "broken" when it was slow: 16 served / 39
--   aborted, almost all of them our own 15s cap, and no way to see that
--   from the data. With this column the question "of these failures, how
--   many were OUR budget?" has an answer that outlives the process that
--   measured it. It still counts as a non-delivery (it goes to err_count) —
--   a bee that never finishes is not reliable — it is simply kept apart so
--   the diagnosis is readable.
--
-- Safe to re-run (idempotent), same shape as 030.

ALTER TABLE hivv_model_perf ADD COLUMN IF NOT EXISTS ewma_prompt_tps REAL NOT NULL DEFAULT 0;
ALTER TABLE hivv_model_perf ADD COLUMN IF NOT EXISTS timeout_count INTEGER NOT NULL DEFAULT 0;
