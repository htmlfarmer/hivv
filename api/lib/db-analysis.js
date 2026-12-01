// api/lib/db-analysis.js — the engine behind /api/database/analysis.
//
// WHY THIS EXISTS (2026-11-30, caught by a human actually reading the page)
// database.html rendered **0 rows** for problems, tasks, contributions, votes
// and problem_activity. They were NOT empty — count(*) said 8, 7, 10, 2, 8.
// The page was showing pg_stat_user_tables.n_live_tup as if it were a count.
// That column is a VACUUM/ANALYZE estimate, and those five tables have
// last_analyze / last_autoanalyze / last_vacuum / last_autovacuum ALL NULL:
// never maintained, under autovacuum's 50-row analyze threshold, and with no
// writes since their relation counters were last zeroed — so the estimate
// reads 0 forever while real rows sit there. Five public tables, five lies.
//
// THE LAWS THIS FILE ENFORCES
//   1. NO DATA IS NOT ZERO. A count we did not measure comes back null WITH A
//      REASON — never 0, never a bare estimate dressed up as a count.
//   2. EVERY NUMBER SAYS HOW IT WAS MADE: kind = 'exact' (count(*)),
//      'estimate' (planner), or null (unknown).
//   3. IDENTIFIERS CANNOT BE INJECTED. Statements that must interpolate a
//      table/column name run it through assertIdentifier() first. The
//      whitelist in database-routes.js is the policy; this is the belt.
//   4. CHEAP BY DEFAULT. Sizes, dead tuples and scan counters come from
//      catalog views. Only the counting statement reads a table, and it is
//      size-gated by COUNT_EXACT_MAX_BYTES.
//
// Zero dependencies on purpose: tests require() this with plain node.

'use strict';

// Above this size we do not run count(*) — a planner estimate is cheaper than
// reading the table, and it is LABELLED as an estimate rather than passed off
// as a count.
const COUNT_EXACT_MAX_BYTES = 128 * 1024 * 1024;

const IDENT_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

function assertIdentifier(name) {
  if (typeof name !== 'string' || !IDENT_RE.test(name)) {
    throw new Error('db-analysis: refusing SQL for a non-identifier: ' +
                    String(name).slice(0, 60));
  }
  return name;
}

function assertIdentifiers(list) {
  list.forEach(assertIdentifier);
  return list;
}

// ── catalog queries — no user input, no table scans ────────────────────────

// sizes + planner stats, one catalog pass over the whitelisted tables.
function sizeStatsSQL(names) {
  assertIdentifiers(names);
  return 'SELECT c.relname AS name, ' +
         '       s.n_live_tup, s.n_dead_tup, s.seq_scan, s.idx_scan, ' +
         '       s.n_tup_ins, s.n_tup_upd, s.n_tup_del, ' +
         '       s.last_analyze, s.last_autoanalyze, ' +
         '       s.last_vacuum, s.last_autovacuum, ' +
         '       pg_table_size(c.oid) AS heap_bytes, ' +
         '       pg_indexes_size(c.oid) AS index_bytes, ' +
         '       pg_total_relation_size(c.oid) AS total_bytes ' +
         '  FROM pg_class c ' +
         '  JOIN pg_namespace n ON n.oid = c.relnamespace ' +
         '  LEFT JOIN pg_stat_user_tables s ON s.relid = c.oid ' +
         ' WHERE n.nspname = \'public\' AND c.relkind = \'r\' ' +
         '   AND c.relname = ANY($1::text[])';
}

// columns of the whitelisted tables, in ordinal order.
function columnsSQL(names) {
  assertIdentifiers(names);
  return 'SELECT table_name AS name, column_name, data_type, udt_name, ' +
         '       is_nullable, column_default, ordinal_position, ' +
         '       character_maximum_length, numeric_precision, numeric_scale ' +
         '  FROM information_schema.columns ' +
         ' WHERE table_schema = \'public\' AND table_name = ANY($1::text[]) ' +
         ' ORDER BY table_name, ordinal_position';
}

// primary-key columns, in key order.
function pkSQL(names) {
  assertIdentifiers(names);
  return 'SELECT c.relname AS name, a.attname AS col, kk.ord ' +
         '  FROM pg_constraint k ' +
         '  JOIN pg_class c ON c.oid = k.conrelid ' +
         '  JOIN pg_namespace n ON n.oid = c.relnamespace AND n.nspname = \'public\' ' +
         '  CROSS JOIN LATERAL unnest(k.conkey) WITH ORDINALITY AS kk(attnum, ord) ' +
         '  JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum = kk.attnum ' +
         ' WHERE k.contype = \'p\' AND c.relname = ANY($1::text[]) ' +
         ' ORDER BY c.relname, kk.ord';
}

// indexes + their on-disk size.
function indexesSQL(names) {
  assertIdentifiers(names);
  return 'SELECT ix.tablename AS name, ix.indexname, ix.indexdef, ' +
         '       pg_relation_size(c.oid) AS bytes ' +
         '  FROM pg_indexes ix ' +
         '  JOIN pg_class c ON c.relname = ix.indexname ' +
         '  JOIN pg_namespace n ON n.oid = c.relnamespace AND n.nspname = \'public\' ' +
         ' WHERE ix.schemaname = \'public\' AND ix.tablename = ANY($1::text[]) ' +
         ' ORDER BY ix.tablename, ix.indexname';
}

// The ONE statement that reads tables: count(*) and the freshness span of the
// table's time column in the SAME single pass — two scans of a 47 MB table
// would be waste, one is 50 ms for all eleven tables together.
function activitySQL(names, timeCols) {
  assertIdentifiers(names);
  const parts = names.map(function (n) {
    const col = timeCols ? timeCols[n] : null;
    if (!col) {
      return 'SELECT \'' + n + '\' AS name, count(*)::bigint AS n, ' +
             'NULL::text AS min_at, NULL::text AS max_at, ' +
             'NULL::bigint AS max_at_epoch FROM ' + n;
    }
    assertIdentifier(col);
    return 'SELECT \'' + n + '\' AS name, count(*)::bigint AS n, ' +
           'min(' + col + ')::text AS min_at, ' +
           'max(' + col + ')::text AS max_at, ' +
           'extract(epoch from max(' + col + ')::timestamptz)::bigint AS max_at_epoch ' +
           'FROM ' + n;
  });
  return parts.join(' UNION ALL ');
}

// database identity + how many tables exist in total (a count, never names).
function dbSummarySQL() {
  return 'SELECT current_database() AS name, version() AS version, ' +
         '       pg_database_size(current_database()) AS bytes, ' +
         '       (SELECT count(*) FROM pg_class c ' +
         '          JOIN pg_namespace n ON n.oid = c.relnamespace ' +
         '         WHERE c.relkind = \'r\' AND n.nspname <> \'pg_catalog\' ' +
         '           AND n.nspname <> \'information_schema\' ' +
         '           AND n.nspname NOT LIKE \'pg_toast%\' ' +
         '           AND n.nspname NOT LIKE \'pg_temp%\') AS tables_total';
}

// How many tables are NOT on the public whitelist. Counting tables in the
// 'public' SCHEMA and calling them "public" reported hidden = 0 while 83
// tables were quietly out of reach — a schema name is not a whitelist.
// Either side unknown -> null, never 0 (0 would read as "all exposed").
function hiddenCount(total, publicCount) {
  if (total === null || total === undefined) return null;
  if (publicCount === null || publicCount === undefined) return null;
  return Math.max(0, Number(total) - Number(publicCount));
}

// ── the decisions (pure: fixtures in tests, no database needed) ────────────

// LAW 1 + 2. Decide what to tell a human about a row count.
//   exact        — a measured count(*) we ran and got
//   sizeBytes    — how big the table is (decides whether counting was worth it)
//   estimate     — pg_stat_user_tables.n_live_tup, or null
//   everMaintained — has this table EVER been vacuumed or analyzed?
function decideRows(input) {
  const sizeBytes = Number(input && input.sizeBytes) || 0;
  const exact = input ? input.exact : null;
  if (exact !== null && exact !== undefined && Number.isFinite(Number(exact))) {
    return {
      value: Number(exact),
      kind: 'exact',
      stats_stale: false,
      reason: 'measured with count(*)',
    };
  }

  // No measurement. An estimate is only reportable if something has ever
  // refreshed it — otherwise it is the bug this file exists for: a table that
  // reads 0 while holding rows.
  const est = input && input.estimate;
  const known = est !== null && est !== undefined && Number(est) >= 0;
  const maintained = input && input.everMaintained === true;
  if (known && maintained) {
    return {
      value: Number(est),
      kind: 'estimate',
      stats_stale: false,
      reason: 'planner estimate (n_live_tup), refreshed by the last analyze',
    };
  }

  // Not reportable. Say WHICH kind of unknown it is — "we did not measure it"
  // and "it is too big to measure" are different truths.
  let why;
  if (!known) {
    why = 'no statistics for this table — unknown, NOT zero';
  } else if (sizeBytes > COUNT_EXACT_MAX_BYTES) {
    why = 'too large to count (' + sizeBytes + ' bytes) and its estimate has ' +
          'never been refreshed (never analyzed) — unknown, NOT zero';
  } else {
    why = 'count(*) was not run here and this table has never been analyzed, so ' +
          'its estimate of ' + est + ' cannot be trusted — unknown, NOT zero';
  }
  return { value: null, kind: null, stats_stale: true, reason: why };
}

// Aggregate the four last_* maintenance timestamps into two honest booleans.
function maintenanceOf(stats) {
  const s = stats || {};
  return {
    analyzed: !!(s.last_analyze || s.last_autoanalyze),
    vacuumed: !!(s.last_vacuum || s.last_autovacuum),
  };
}

// LAW: health flags are measured claims, each carrying its own numbers.
// level: 'warn' = something is wrong, 'info' = worth knowing, 'ok' = healthy.
function healthFlags(table) {
  const flags = [];
  const st = (table && table.stats) || {};
  const rows = (table && table.rows) || {};
  const fresh = table && table.freshness;
  const maint = maintenanceOf(st);

  if (rows.value === 0 && rows.kind === 'exact') {
    flags.push({
      code: 'empty', level: 'info',
      message: 'measured: count(*) returned 0 rows',
    });
  }
  if (rows.stats_stale) {
    flags.push({
      code: 'rows_unknown', level: 'warn',
      message: rows.reason || 'row count not measured',
    });
  }
  if (!maint.analyzed) {
    flags.push({
      code: 'never_analyzed', level: 'warn',
      message: 'never analyzed — the planner has no row or column statistics, ' +
               'so every estimate for this table is untrustworthy',
    });
  }
  const live = Number(st.n_live_tup) || 0;
  const dead = Number(st.n_dead_tup) || 0;
  if (!maint.vacuumed && live > 0) {
    flags.push({
      code: 'never_vacuumed', level: 'info',
      message: 'never vacuumed — ' + dead + ' dead tuples so far',
    });
  }
  if (live > 1000 && dead / live > 0.2) {
    const pct = Math.round((dead / (live + dead)) * 100);
    flags.push({
      code: 'bloat_risk', level: 'warn',
      message: dead + ' dead of ' + (live + dead) + ' tuples (' + pct +
               '%) — autovacuum is behind',
    });
  }
  const seq = Number(st.seq_scan) || 0;
  const idx = Number(st.idx_scan) || 0;
  if (live > 10000 && seq > idx) {
    flags.push({
      code: 'seq_heavy', level: 'info',
      message: seq + ' sequential scans vs ' + idx +
               ' index scans — this table is read by scanning it',
    });
  }
  if (fresh && typeof fresh.max_age_days === 'number' && fresh.max_age_days > 30) {
    flags.push({
      code: 'stale_content', level: 'info',
      message: 'no new rows since ' + fresh.max_at + ' (' +
               fresh.max_age_days + ' days ago)',
    });
  }
  if (!flags.length) {
    flags.push({ code: 'healthy', level: 'ok', message: 'no problems detected' });
  }
  return flags;
}

// Postgres hands bigints over as strings and NULLs arrive as null. Number(null)
// is 0 — which is exactly how a missing measurement becomes a confident zero.
// So: null stays null.
function num(v) {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

// Presentation of a column type: "character varying(255)", not two fields a
// human has to join in their head. Pure, so the tests can pin the shapes.
function formatColumnType(c) {
  if (!c) return '';
  let base = c.data_type || c.udt_name || '';
  if (base === 'ARRAY' && c.udt_name && c.udt_name.charAt(0) === '_') {
    return c.udt_name.slice(1) + '[]';
  }
  if (c.character_maximum_length) return base + '(' + c.character_maximum_length + ')';
  if (base === 'numeric' && c.numeric_precision !== null && c.numeric_precision !== undefined) {
    return base + '(' + c.numeric_precision +
           (c.numeric_scale !== null && c.numeric_scale !== undefined ? ',' + c.numeric_scale : '') + ')';
  }
  return base;
}

// Whole days since the newest row. null when nothing was measured — never 0,
// which would read as "modified today".
function ageDays(epochSeconds, nowMs) {
  if (epochSeconds === null || epochSeconds === undefined) return null;
  const now = typeof nowMs === 'number' ? nowMs : Date.now();
  return Math.max(0, Math.floor((now / 1000 - Number(epochSeconds)) / 86400));
}

module.exports = {
  formatColumnType,
  ageDays,
  num,
  hiddenCount,
  COUNT_EXACT_MAX_BYTES,
  assertIdentifier,
  assertIdentifiers,
  sizeStatsSQL,
  columnsSQL,
  pkSQL,
  indexesSQL,
  activitySQL,
  dbSummarySQL,
  decideRows,
  maintenanceOf,
  healthFlags,
};
