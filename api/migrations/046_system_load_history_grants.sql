-- 046_system_load_history_grants.sql — the app role must be able to PRUNE
-- the table it writes.
--
-- WHY (found 2026-12-01, shipping the /system.html CPU + GPU charts)
--   Migration 001 created system_load_history as `postgres` and granted the
--   app role only `ar` (SELECT + INSERT). lib/system-metrics.js writes one row
--   a minute AND deletes anything older than 90 days, so the daily prune died
--   with `permission denied for table system_load_history` while sampling
--   carried on — the tick's catch logged it once and nothing broke, so
--   nothing was ever fixed. A failure that cannot fail loudly is a failure
--   that stays.
--
-- WHY THE CHECK IS THE POINT
--   A GRANT must run as the TABLE OWNER, and deploy.sh runs migrations as the
--   app role. On a box where 001 was applied by `postgres`, this GRANT is
--   therefore a WARNING and a NO-OP — which would let the migration report
--   `applied:` over a privilege that never landed. That is Known Issue 6 in a
--   new costume, so the statement below is followed by a verification that
--   RAISES with the exact command to run, turning a silent no-op into a
--   deploy that refuses to go green.
--
-- WHY CURRENT_USER, NOT A HARDCODED ROLE
--   The role that needs the privilege is the one this migration connects as
--   (deploy.sh: `-U ${DB_USER:-hivv}`). Hardcoding `hivv` would break on any
--   box that names its role differently, and would silently grant nothing
--   when run by hand as someone else.
--
-- IDEMPOTENT
--   GRANT on an already-granted privilege is a no-op (a warning, exit 0), and
--   the check is a read. On a fresh box this file does nothing twice over:
--   the app role OWNS system_load_history there, so it already has DELETE.

GRANT SELECT, INSERT, UPDATE, DELETE ON system_load_history TO CURRENT_USER;

DO $$
DECLARE
    owner_name text;
BEGIN
    SELECT tableowner INTO owner_name
      FROM pg_tables
     WHERE schemaname = 'public' AND tablename = 'system_load_history';

    IF owner_name IS NULL THEN
        RAISE EXCEPTION
            'system_load_history does not exist — migration 001 has not run';
    END IF;

    IF NOT has_table_privilege(CURRENT_USER, 'system_load_history', 'DELETE') THEN
        RAISE EXCEPTION
            '% cannot DELETE on system_load_history (owner: %), so the daily'
            ' prune in lib/system-metrics.js would fail silently. A GRANT must'
            ' run as the OWNER — as %, run:'
            ' GRANT DELETE ON system_load_history TO %;',
            CURRENT_USER, owner_name, owner_name, CURRENT_USER;
    END IF;
END $$;
