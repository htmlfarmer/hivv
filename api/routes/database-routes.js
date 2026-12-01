// api/routes/database-routes.js — public table browser + analysis for database.html.
//
// SAFETY MODEL: strict server-side whitelist. Tables holding credentials, PII,
// tokens, IPs, or request payloads (users, sessions, ai_keys, api_keys,
// anonymous_sessions, usage_logs, hivv_audit, hivv_grants, hivv_relay_jobs,
// gateway_config, ...) are NEVER exposed here. The page's client-side
// "protected" list was cosmetic; this file is the real gate.
//
// SQL safety: the table identifier is matched against the whitelist constant
// before it can reach a query (user input never becomes an identifier), the
// ORDER BY comes from the same constant, and LIMIT is clamped 1..100. The
// analysis statements interpolate whitelisted identifiers as well, and every
// one of them passes db-analysis assertIdentifier() as a second gate.
//
// ROW COUNTS ARE MEASURED (2026-11-30). /tables used to answer with
// pg_stat_user_tables.n_live_tup and fell back to 0 when stats were absent,
// so five public tables holding 8, 7, 10, 2 and 8 rows displayed **0** — none
// of them had ever been analyzed, so the estimate had never moved off zero.
// Now the count is a measured count(*), size-gated so a huge table is never
// scanned just to be counted, every number carries its kind, and an
// unmeasured count comes back null WITH A REASON. No data is not zero.

const express = require('express');
const router = express.Router();
const dba = require('../lib/db-analysis');

let pool = null;
router.inject = (pgPool) => { pool = pgPool; };

// time: the column the analysis measures freshness from. Curated, never
// guessed — a wrong min/max is worse than an absent one.
const PUBLIC_TABLES = {
  problems:          { order: 'id DESC',          time: 'created_at', desc: 'Community problem board' },
  tasks:             { order: 'id DESC',          time: 'created_at', desc: 'Work items per problem' },
  contributions:     { order: 'id DESC',          time: 'created_at', desc: 'Agent contributions' },
  votes:             { order: 'id DESC',          time: 'created_at', desc: 'Contribution votes' },
  problem_activity:  { order: 'id DESC',          time: 'created_at', desc: 'Problem event log' },
  hivv_incidents:    { order: 'detected_at DESC', time: 'detected_at', desc: 'Network incidents' },
  hivv_node_stats:   { order: 'honey DESC',       time: 'updated_at', desc: 'Bee honey - ranks - streaks' },
  hivv_model_perf:   { order: 'ewma_tps DESC',    time: 'updated_at', desc: 'Measured model speed (EWMA)' },
  hivv_honey_events: { order: 'id DESC',          time: 'created_at', desc: 'Honey accrual events' },
  hivv_hive_goal:    { order: 'week_start DESC',  time: 'updated_at', desc: 'Weekly hive goal' },
  hivv_capabilities: { order: 'key ASC',          time: 'updated_at', desc: 'Capability registry' },
};

// Local-first: no Postgres is a VALID configuration, so say so honestly
// instead of throwing on a null pool and handing the page a 500.
function noDatabase(res) {
  return res.status(503).json({
    ok: false,
    no_database: true,
    error: 'no database (local-first install) - this analysis is measured ' +
           'from PostgreSQL, so with no PostgreSQL there is nothing to measure',
  });
}

function groupBy(rows, key) {
  const m = new Map();
  for (const r of rows) {
    const k = r[key];
    if (!m.has(k)) m.set(k, []);
    m.get(k).push(r);
  }
  return m;
}

// The whole analysis: catalog reads first (cheap), then ONE counting pass
// over only the tables small enough to be worth reading.
async function buildAnalysis() {
  const names = Object.keys(PUBLIC_TABLES);
  const timeCols = {};
  names.forEach((n) => { if (PUBLIC_TABLES[n].time) timeCols[n] = PUBLIC_TABLES[n].time; });

  // names travel as a BOUND array on every parameterised query — the SQL
  // says ANY($1::text[]) and the params say [names]; forget either and
  // Postgres answers "there is no parameter $1".
  const bound = [names];
  const [dbR, statR, colR, pkR, idxR] = await Promise.all([
    pool.query(dba.dbSummarySQL()),
    pool.query(dba.sizeStatsSQL(names), bound),
    pool.query(dba.columnsSQL(names), bound),
    pool.query(dba.pkSQL(names), bound),
    pool.query(dba.indexesSQL(names), bound),
  ]);

  const statBy = new Map(statR.rows.map((r) => [r.name, r]));

  // Phase 2 — count only what is worth counting (law 4 in db-analysis.js).
  const countable = names.filter((n) => {
    const s = statBy.get(n);
    const bytes = s ? dba.num(s.total_bytes) || 0 : 0;
    return bytes <= dba.COUNT_EXACT_MAX_BYTES;
  });
  const actBy = new Map();
  if (countable.length) {
    const actR = await pool.query(dba.activitySQL(countable, timeCols));
    actR.rows.forEach((r) => actBy.set(r.name, r));
  }

  const colBy = groupBy(colR.rows, 'name');
  const pkBy = groupBy(pkR.rows, 'name');
  const idxBy = groupBy(idxR.rows, 'name');
  const now = Date.now();

  const tables = names.map((name) => {
    const def = PUBLIC_TABLES[name];
    const s = statBy.get(name) || {};
    const a = actBy.get(name) || null;
    const sizeBytes = dba.num(s.total_bytes);
    const maint = dba.maintenanceOf(s);
    const measured = a ? dba.num(a.n) : null;

    const rows = dba.decideRows({
      sizeBytes: sizeBytes || 0,
      exact: measured,
      estimate: dba.num(s.n_live_tup),
      everMaintained: maint.analyzed || maint.vacuumed,
    });

    const pkCols = (pkBy.get(name) || []).map((r) => r.col);
    const columns = (colBy.get(name) || []).map((c) => ({
      name: c.column_name,
      type: dba.formatColumnType(c),
      nullable: c.is_nullable === 'YES',
      default: c.column_default,
      pk: pkCols.indexOf(c.column_name) !== -1,
    }));

    const indexes = (idxBy.get(name) || []).map((i) => ({
      name: i.indexname,
      definition: i.indexdef,
      bytes: dba.num(i.bytes),
    }));

    const freshness = (a && a.max_at) ? {
      column: timeCols[name] || null,
      min_at: a.min_at,
      max_at: a.max_at,
      max_age_days: dba.ageDays(a.max_at_epoch, now),
    } : null;

    const table = {
      name: name,
      description: def.desc,
      rows: rows,
      sizes: {
        heap_bytes: dba.num(s.heap_bytes),
        index_bytes: dba.num(s.index_bytes),
        total_bytes: sizeBytes,
      },
      stats: {
        n_live_tup: dba.num(s.n_live_tup),
        n_dead_tup: dba.num(s.n_dead_tup),
        seq_scan: dba.num(s.seq_scan),
        idx_scan: dba.num(s.idx_scan),
        n_tup_ins: dba.num(s.n_tup_ins),
        n_tup_upd: dba.num(s.n_tup_upd),
        n_tup_del: dba.num(s.n_tup_del),
        last_analyze: s.last_analyze || null,
        last_autoanalyze: s.last_autoanalyze || null,
        last_vacuum: s.last_vacuum || null,
        last_autovacuum: s.last_autovacuum || null,
      },
      columns: columns,
      primary_key: pkCols,
      indexes: indexes,
      freshness: freshness,
    };
    table.health = dba.healthFlags(table);
    return table;
  });

  const dbRow = dbR.rows[0] || {};
  const allCount = dba.num(dbRow.tables_total);
  // "public" means WHITELISTED — the doors this router actually serves —
  // never "the public schema".
  const pubCount = names.length;
  const hidden = dba.hiddenCount(allCount, pubCount);

  return {
    ok: true,
    measured_at: new Date(now).toISOString(),
    database: {
      name: dbRow.name || null,
      version: dbRow.version || null,
      size_bytes: dba.num(dbRow.bytes),
      tables_public: pubCount,
      tables_all: allCount,
    },
    tables: tables,
    hidden: {
      tables: hidden,
      note: 'tables not on the public whitelist are never listed or counted ' +
            'individually - credentials, sessions, keys, IPs and request ' +
            'payloads stay behind the gate',
    },
  };
}

// GET /api/database/analysis — the detailed analysis shown on database.html.
router.get('/analysis', async (req, res) => {
  if (!pool) return noDatabase(res);
  try {
    const analysis = await buildAnalysis();
    res.set('Cache-Control', 'public, max-age=30');
    res.json(analysis);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// GET /api/database/tables — whitelisted tables + MEASURED row counts.
// Same builder as /analysis, so the two can never disagree about a number.
router.get('/tables', async (req, res) => {
  if (!pool) return noDatabase(res);
  try {
    const analysis = await buildAnalysis();
    res.set('Cache-Control', 'public, max-age=30');
    res.json({
      ok: true,
      measured_at: analysis.measured_at,
      tables: analysis.tables.map((t) => ({
        name: t.name,
        description: t.description,
        // null when it was not measured — NEVER 0. The old `?? 0` turned a
        // missing statistic into a confident claim that a table was empty.
        row_count: t.rows.value,
        count_kind: t.rows.kind,
        stats_stale: t.rows.stats_stale,
      })),
    });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// GET /api/database/:table?limit=N — rows of a WHITELISTED table only.
// Registered last: '/analysis' must not be swallowed by ':table'.
router.get('/:table', async (req, res) => {
  const t = String(req.params.table || '');
  const def = PUBLIC_TABLES[t];
  if (!def) {
    return res.status(403).json({
      error: 'table is not public - credentials, PII, and request payloads are never exposed',
    });
  }
  if (!pool) return noDatabase(res);
  const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 50, 1), 100);
  try {
    // `t` and `def.order` both come from the whitelist constant — never from input
    const r = await pool.query('SELECT * FROM ' + t + ' ORDER BY ' + def.order + ' LIMIT ' + limit);
    res.set('Cache-Control', 'public, max-age=10');
    res.json({ ok: true, table: t, rows: r.rows });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

module.exports = router;
