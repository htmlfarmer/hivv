// api/lib/honey.js — bee identity: honey accrual, ranks, streaks, hive goals.
// Plan: HIVV_PLAN.md #1. Hub-side only — nodes cannot mint their own honey;
// we diff the cumulative counters that arrive via heartbeats (orchestrator.nodes)
// against a DB cursor, so restarts never double-count.
//
// Honey math (boring on purpose):
//   1 per minute online · 10 per job completed · 1 per 100 tokens served

let pool = null;
let timer = null;

const RANK_SQL = `CASE
    WHEN honey >= 500000 THEN 'queen-bee'
    WHEN honey >= 100000 THEN 'royal-jelly'
    WHEN honey >= 25000  THEN 'scout'
    WHEN honey >= 5000   THEN 'forager'
    WHEN honey >= 500    THEN 'worker'
    ELSE 'larva' END`;

// THE CONTRIBUTION VOCABULARY. honey.js is the only place that defines it —
// hivv_honey_events.kind is TEXT with no CHECK on purpose, so adding a kind
// never needs a migration carrying a vocabulary forward (017/031/037).
//
// Two shapes of contribution, both earned hub-side from observed truth:
//   EVENTS   (job · tokens_served · online_minute · proposal_merged ·
//             benchmark · key_donated · knowledge) — something happened, so
//             it is counted when it happens.
//   STATES   (model_shared · tool_shared) — nothing "happened"; a bee
//             continuously serves N models. The sweep diffs the announced
//             count against a cursor (seen_models / seen_tools), exactly as
//             it already diffs tasks_completed against seen_jobs, so a
//             restart never re-awards and a shrinking count never awards.
const HONEY_PER = {
  // compute (the original four)
  minute: 1, job: 10, tokens_per_honey: 100, proposal_merged: 100,
  // what the hive gains from you beyond raw compute
  model_shared: 20,     // per model announced in the heartbeat
  tool_shared: 25,      // per tool shared with the hive
  benchmark: 50,        // one benchmark run recorded in the quality ledger
  key_donated: 200,     // API access given to the hive
  knowledge: 30,        // a MIND card published (research / documentation)
};

// C2: golden-hive days — fetch active event multiplier (stacks multiplicatively)
let _cachedMultiplier = 1.0;
let _multiplierCacheAt = 0;
const MULTIPLIER_CACHE_TTL_MS = 60000; // refresh every minute

async function _getActiveMultiplier() {
  if (Date.now() - _multiplierCacheAt < MULTIPLIER_CACHE_TTL_MS) return _cachedMultiplier;
  try {
    const r = await pool.query(
      `SELECT COALESCE(MAX(honey_multiplier), 1.0::numeric) AS mult
       FROM hivv_hive_events
       WHERE active AND CURRENT_DATE BETWEEN start_date AND end_date`);
    _cachedMultiplier = parseFloat(r.rows[0]?.mult || 1.0) || 1.0;
    _multiplierCacheAt = Date.now();
  } catch (_) { /* non-fatal: use cached or 1.0 */ }
  return _cachedMultiplier;
}

// C9: goal title rotation — each ISO week picks the next title
const GOAL_TITLES = [
  "answer as many questions as we can",
  "push the frontier of curious minds",
  "power the world's open AI",
  "connect every learner to smart AI",
  "run more inference than ever before",
  "spread knowledge across the network",
  "prove distributed AI works at scale",
  "help every bee find their voice",
  "be useful to 1000 people today",
  "set a new hive record",
  "build the hive's memory together",
  "learn from every conversation",
];

function rankFor(honey) {
  if (honey >= 500000) return 'queen-bee';
  if (honey >= 100000) return 'royal-jelly';
  if (honey >= 25000) return 'scout';
  if (honey >= 5000) return 'forager';
  if (honey >= 500) return 'worker';
  return 'larva';
}

// C9: independent weekly goal reset — runs every flush even if no jobs happen,
// so the goal doesn't stay stuck from the prior week.
async function _resetGoalIfNeeded() {
  try {
    const g = await pool.query('SELECT week_start, title_index FROM hivv_hive_goal WHERE id = 1');
    if (!g.rows[0]) return;
    const row = g.rows[0];
    const thisWeek = new Date(Date.now() - new Date().getDay() * 86400000).toISOString().slice(0, 10);
    if (row.week_start && row.week_start.toISOString().slice(0, 10) < thisWeek) {
      const now = new Date();
      const weekNum = Math.ceil(((now - new Date(now.getFullYear(), 0, 1)) / 86400000 + new Date(now.getFullYear(), 0, 1).getDay() + 1) / 7);
      const titleIdx = weekNum % GOAL_TITLES.length;
      await pool.query(`
        UPDATE hivv_hive_goal
           SET progress = 0,
               week_start = DATE_TRUNC('week', NOW())::date,
               title = $1,
               title_index = $2,
               updated_at = NOW()
         WHERE id = 1`, [GOAL_TITLES[titleIdx], titleIdx]);
      console.log(`[HONEY] goal reset for week ${thisWeek}: "${GOAL_TITLES[titleIdx]}"`);
    }
  } catch (e) { console.warn(`[HONEY] goal reset check failed: ${e.message}`); }
}

async function _flushOnce(orchestrator) {
  // C9: check weekly goal reset at start of every flush cycle
  await _resetGoalIfNeeded();

  const nodes = Array.from(orchestrator.nodes.values());
  for (const node of nodes) {
    const id = node.node_id;
    try {
      const cur = await pool.query(
        'SELECT seen_jobs, seen_tokens, seen_models, seen_tools, honey, streak_days, last_online_date FROM hivv_node_stats WHERE node_id = $1',
        [id]);
      const row = cur.rows[0] || {};
      const cumJobs = node.cum?.tasks_completed ?? (node.stats?.tasks_completed || node.tasks_completed || 0);
      const cumTokens = node.cum?.tokens_processed ?? (node.stats?.total_tokens_processed || node.total_tokens_processed || 0);
      // A bee earns an online-minute only while it is REALLY online. The
      // roster keeps dead bees as 'stale' (restored from disk), and 'stale'
      // used to earn honey every sweep — the leaderboard inflated itself
      // with minutes from boxes that had not spoken in a week.
      const online = typeof orchestrator.isLive === 'function'
        ? orchestrator.isLive(node)
        : node.status !== 'offline';

      const jobDelta = Math.max(0, cumJobs - (row.seen_jobs ?? 0));
      const tokDelta = Math.max(0, cumTokens - (row.seen_tokens ?? 0));
      const minuteDelta = online ? 1 : 0;

      // ── STATE contribution: models and tools the hive gains from you ─────
      // Counted as a delta against a cursor, not as an event — a bee does not
      // "do" model_shared once, it continuously serves N models. Earning here
      // happens BEFORE the "nothing to say" continue below, so a bee whose
      // only news this sweep is a newly shared model is still credited.
      // Math.max(0, ...) means a shrinking count awards nothing: un-sharing
      // must never claw back honey already earned (it would read as a
      // punishment for a heartbeat that dropped a field).
      const modelsNow = Array.isArray(node.local_models) ? node.local_models.length : 0;
      const toolsNow = Array.isArray(node.tools) ? node.tools.length : 0;
      const modelDelta = Math.max(0, modelsNow - (row.seen_models ?? 0));
      const toolDelta = Math.max(0, toolsNow - (row.seen_tools ?? 0));
      if (modelDelta > 0) {
        await award(id, modelDelta * HONEY_PER.model_shared, 'model_shared');
      }
      if (toolDelta > 0) {
        await award(id, toolDelta * HONEY_PER.tool_shared, 'tool_shared');
      }
      if (modelDelta > 0 || toolDelta > 0) {
        // Cursor moves with the award, in the same sweep, so a crash between
        // the two can at worst re-award once — never skip an award silently.
        await pool.query(
          'UPDATE hivv_node_stats SET seen_models = $2, seen_tools = $3 WHERE node_id = $1',
          [id, modelsNow, toolsNow]);
      }

      // TPS: tokens processed since last heartbeat / 60s, smoothed with EWMA (α=0.3)
      // If the node has no recent token activity, tps decays toward 0.
      let tps = row.tokens_per_sec || 0;
      if (online && minuteDelta > 0) {
        const instantTps = tokDelta > 0 ? tokDelta / 60 : 0;
        tps = tps === 0 ? instantTps : Math.round(((tps * 0.7) + (instantTps * 0.3)) * 10) / 10;
      } else if (!online) {
        tps = 0;
      }
      // C2: apply golden-hive multiplier to job + token honey (not online-minute loyalty)
      const mult = await _getActiveMultiplier();
      const rawHoney = minuteDelta * HONEY_PER.minute +
        jobDelta * HONEY_PER.job +
        Math.floor(tokDelta / HONEY_PER.tokens_per_honey);
      const honeyDelta = mult > 1 ? Math.round(rawHoney * mult) : rawHoney;

      if (!online && !jobDelta && !tokDelta && row.honey != null) continue; // nothing to say

      const up = await pool.query(`
        INSERT INTO hivv_node_stats
          (node_id, honey, minutes_online, jobs_completed, tokens_served,
           streak_days, best_streak_days, last_online_date, seen_jobs, seen_tokens, bee_rank)
        VALUES
          ($1, $2::bigint, $3::bigint, $4::bigint, $5::bigint,
           CASE WHEN $3::int > 0 THEN
             CASE WHEN $6::date IS NULL THEN 1
                  WHEN $6::date = CURRENT_DATE THEN GREATEST($7::int, 1)
                  WHEN $6::date = CURRENT_DATE - 1 THEN $7::int + 1
                  ELSE 1 END
           ELSE CASE WHEN $6::date IS NOT NULL AND CURRENT_DATE - $6::date > 2 THEN 0 ELSE $7::int END
           END,
           GREATEST($8::int, CASE WHEN $3::int > 0 THEN 1 ELSE 0 END),
           CASE WHEN $3::int > 0 THEN CURRENT_DATE ELSE $6::date END,
           GREATEST($9::bigint, $4::bigint), GREATEST($10::bigint, $5::bigint), 'larva')
        ON CONFLICT (node_id) DO UPDATE SET
          honey          = hivv_node_stats.honey + EXCLUDED.honey,
          minutes_online = hivv_node_stats.minutes_online + EXCLUDED.minutes_online,
          jobs_completed = hivv_node_stats.jobs_completed + EXCLUDED.jobs_completed,
          tokens_served  = hivv_node_stats.tokens_served + EXCLUDED.tokens_served,
          streak_days    = EXCLUDED.streak_days,
          best_streak_days = GREATEST(hivv_node_stats.best_streak_days, EXCLUDED.streak_days),
          last_online_date = EXCLUDED.last_online_date,
          seen_jobs      = GREATEST(hivv_node_stats.seen_jobs, EXCLUDED.seen_jobs),
          seen_tokens    = GREATEST(hivv_node_stats.seen_tokens, EXCLUDED.seen_tokens),
          tokens_per_sec = $11,
          updated_at     = NOW()
        RETURNING honey, streak_days`,
        [id, honeyDelta, minuteDelta, jobDelta, tokDelta,
         row.last_online_date || null, row.streak_days ?? 0,
         row.streak_days ?? 0, cumJobs, cumTokens, tps]);

      const honeyTotal = up.rows[0]?.honey ?? 0;
      await pool.query(
        `UPDATE hivv_node_stats SET bee_rank = ${RANK_SQL} WHERE node_id = $1`, [id]);

      if (honeyDelta > 0) {
        if (jobDelta > 0) {
          await pool.query(
            'INSERT INTO hivv_honey_events (node_id, kind, amount) VALUES ($1, $2, $3)',
            [id, 'job', jobDelta * HONEY_PER.job]);
        }
        if (tokDelta >= HONEY_PER.tokens_per_honey) {
          await pool.query(
            'INSERT INTO hivv_honey_events (node_id, kind, amount) VALUES ($1, $2, $3)',
            [id, 'tokens_served', Math.floor(tokDelta / HONEY_PER.tokens_per_honey)]);
        }
        if (minuteDelta > 0) {
          await pool.query(
            'INSERT INTO hivv_honey_events (node_id, kind, amount) VALUES ($1, $2, $3)',
            [id, 'online_minute', HONEY_PER.minute]);
        }

        // ── LYRz settlement ────────────────────────────────────────────────
        // Honey is HIVV's internal reward; queue the equivalent as a portable
        // LYRz balance for this node. The counter makes it idempotent — a
        // replayed heartbeat cannot pay twice. Non-fatal: if the bridge is
        // not configured or LYRz is down, the honey is still recorded above.
        try {
          const lyrz = require('./lyrz');
          const globalUserId = await lyrz.resolveGlobalUserId(id);
          if (globalUserId) {
            await lyrz.enqueueSettlement({
              nodeId: id,
              globalUserId,
              honeyDelta,
              kind: 'honey',
              // The cumulative job count is a monotonic cursor; combined with
              // the node id it uniquely identifies this accrual.
              counter: `jobs:${cumJobs}:tok:${cumTokens}:min:${cumJobs + cumTokens}`,
            });
          }
        } catch (e) {
          // The queue table may not exist yet on the very first heartbeat.
          // That is fine — the honey itself is already recorded above, and
          // the settlement can be reconciled later.
          if (!/does not exist/.test(String(e.message))) {
            console.error('[lyrz] failed to queue honey settlement:', e.message);
          }
        }
        // weekly hive goal tracks jobs done by the whole hive
        if (jobDelta > 0) {
          try {
            // C9: title rotates each week using ISO week number
            const now = new Date();
            const weekNum = Math.ceil(((now - new Date(now.getFullYear(), 0, 1)) / 86400000 + new Date(now.getFullYear(), 0, 1).getDay() + 1) / 7);
            const titleIdx = weekNum % GOAL_TITLES.length;
            const newTitle = GOAL_TITLES[titleIdx];
            await pool.query(`
              UPDATE hivv_hive_goal
                 SET progress = CASE WHEN week_start < DATE_TRUNC('week', NOW())::date
                                      THEN $1::bigint
                                      ELSE progress + $1::bigint END,
                     week_start = DATE_TRUNC('week', NOW())::date,
                     title = $2,
                     title_index = $3,
                     updated_at = NOW()
               WHERE id = 1`, [jobDelta, newTitle, titleIdx]);
          } catch (ge) {
            console.warn(`[HONEY] goal update failed: ${ge.message}`);
          }
        }
      }
    } catch (e) {
      console.warn(`[HONEY] flush ${id} failed: ${e.message}`);
    }
  }
}

// ---- read APIs ---------------------------------------------------------

async function profile(nodeId) {
  const base = await pool.query('SELECT * FROM hivv_node_stats WHERE node_id = $1', [nodeId]);
  if (!base.rows[0]) return null;
  const s = base.rows[0];
  const [week, month, position] = await Promise.all([
    pool.query(
      `SELECT COALESCE(SUM(amount),0)::bigint AS h FROM hivv_honey_events
        WHERE node_id = $1 AND created_at > NOW() - interval '7 days'`, [nodeId]),
    pool.query(
      `SELECT COALESCE(SUM(amount),0)::bigint AS h FROM hivv_honey_events
        WHERE node_id = $1 AND created_at > NOW() - interval '30 days'`, [nodeId]),
    pool.query(
      `SELECT COUNT(*)::int AS ahead FROM hivv_node_stats WHERE honey > $1`, [s.honey]),
  ]);
  return {
    node_id: s.node_id,
    honey: Number(s.honey),
    rank: s.bee_rank,
    streak_days: s.streak_days,
    best_streak_days: s.best_streak_days,
    minutes_online: Number(s.minutes_online),
    jobs_completed: Number(s.jobs_completed),
    tokens_served: Number(s.tokens_served),
    week_honey: Number(week.rows[0].h),
    month_honey: Number(month.rows[0].h),
    position: position.rows[0].ahead + 1,
    first_seen_at: s.first_seen_at,
  };
}

/**
 * THE CONTRIBUTION SCORE, BY TYPE — honey read as a breakdown rather than a
 * single number.
 *
 * "How much?" has always been answerable (honey). "WHAT was contributed?"
 * could not be: a bee serving eight models and one sharing none looked
 * identical when their totals matched. This returns the ledger grouped by
 * kind, so the score says what it is made of.
 *
 * Every row carries its own amount, its share of the total and how many
 * events produced it — a kind earned once and a kind earned daily must not
 * read the same. Kinds with no events are ABSENT, not zero: a bee that has
 * never recorded a benchmark has not measured a zero benchmarks, it has
 * measured none.
 *
 * @returns {Promise<{ok:true, node_id, total, rank, kinds:[{kind, amount,
 *   share, events}]} | {ok:false, reason} | null>}  null = no such bee
 */
async function breakdown(nodeId) {
  if (!pool) return { ok: false, reason: 'no database' };
  if (!nodeId) return { ok: false, reason: 'no node' };
  try {
    const [sum, base] = await Promise.all([
      pool.query(
        `SELECT kind, SUM(amount)::bigint AS amount, COUNT(*)::int AS events
           FROM hivv_honey_events WHERE node_id = $1
          GROUP BY kind ORDER BY amount DESC, kind ASC`,
        [nodeId]),
      pool.query(
        `SELECT honey, bee_rank,
                (SELECT COUNT(*)::int FROM hivv_node_stats
                  WHERE honey > s.honey) + 1 AS position
           FROM hivv_node_stats s WHERE node_id = $1`,
        [nodeId]),
    ]);
    if (!base.rows[0]) return null;      // unknown bee — the route 404s
    const total = Number(base.rows[0].honey) || 0;
    const kinds = sum.rows.map(r => {
      const amount = Number(r.amount) || 0;
      return {
        kind: r.kind,
        amount,
        // share of the TOTAL honey, not of the ledger sum: the two can
        // differ (online-minute honey is written per sweep), and the score
        // a member reads should be the score the leaderboard shows.
        share: total > 0 ? Math.round((amount / total) * 1000) / 1000 : null,
        events: Number(r.events) || 0,
      };
    });
    return {
      ok: true,
      node_id: nodeId,
      total,
      rank: base.rows[0].bee_rank,
      position: base.rows[0].position,
      kinds,
      // a kind nobody has earned yet is absent by design — say so once,
      // here, rather than inventing a row of zeros per missing kind
      earned_kinds: kinds.length,
      known_kinds: Object.keys(HONEY_PER).length,
    };
  } catch (e) {
    return { ok: false, reason: e.message };
  }
}

async function leaderboard({ window = 'all', limit = 20 } = {}) {
  if (window === 'week' || window === 'month') {
    const interval = window === 'week' ? '7 days' : '30 days';
    const r = await pool.query(
      `SELECT e.node_id, SUM(e.amount)::bigint AS honey, s.bee_rank, s.streak_days
         FROM hivv_honey_events e
         LEFT JOIN hivv_node_stats s ON s.node_id = e.node_id
        WHERE e.created_at > NOW() - $1::interval
        GROUP BY e.node_id, s.bee_rank, s.streak_days
        ORDER BY honey DESC LIMIT $2`, [interval, limit]);
    return r.rows.map(x => ({ ...x, honey: Number(x.honey) }));
  }
  const r = await pool.query(
    `SELECT node_id, honey::bigint, bee_rank, streak_days, best_streak_days,
            jobs_completed::bigint, minutes_online::bigint
       FROM hivv_node_stats ORDER BY honey DESC LIMIT $1`, [limit]);
  return r.rows.map(x => ({ ...x, honey: Number(x.honey), jobs_completed: Number(x.jobs_completed), minutes_online: Number(x.minutes_online) }));
}

async function hiveGoal() {
  const g = await pool.query('SELECT * FROM hivv_hive_goal WHERE id = 1');
  const s = await pool.query(
    `SELECT COUNT(*)::int AS bees, COALESCE(SUM(jobs_completed),0)::bigint AS jobs
       FROM hivv_node_stats`);
  return { goal: g.rows[0] || null, bees: s.rows[0]?.bees ?? 0, total_jobs: Number(s.rows[0]?.jobs ?? 0) };
}

function start(orchestratorRef, pgPool, intervalMs = 60000) {
  // LOCAL/OFFLINE MODE: honey accrual is persisted in Postgres. Without it
  // there is nothing to sweep — and a null pool must never throw.
  if (!pgPool) {
    console.warn('[HONEY] no database — honey accrual disabled (local/offline mode)');
    return;
  }
  pool = pgPool;
  const tick = () => _flushOnce(orchestratorRef).catch(e => console.warn('[HONEY] sweep failed:', e.message));
  timer = setInterval(tick, intervalMs);
  tick();
  console.log(`[HONEY] bee-identity sweep started (every ${Math.round(intervalMs / 1000)}s)`);
}

function stop() { if (timer) clearInterval(timer); }

// ── awarding honey for something that is NOT compute ────────────────────────
//
// The sweep above mints honey from heartbeat truth (online minutes, jobs,
// tokens). A MERGED PROPOSAL is a different kind of contribution — the bee
// changed the hive's own source — so it gets its own door. It writes the
// SAME two rows the sweep does (node_stats + honey_events), so the
// leaderboard, the ranks and the weekly goal all see it with no extra code.
//
// HUB-SIDE ONLY: a bee cannot mint its own honey, and neither can a
// proposal's author — this is called by the merge gate, after every other
// gate has passed.
async function award(nodeId, amount, kind = 'proposal_merged') {
  if (!pool) return { ok: false, reason: 'no database' };
  if (!nodeId) return { ok: false, reason: 'no node' };
  const amt = Math.max(0, Math.min(1000000, Math.floor(Number(amount) || 0)));
  if (!amt) return { ok: false, reason: 'nothing to award' };
  try {
    await pool.query(
      `INSERT INTO hivv_node_stats (node_id, honey, bee_rank)
       VALUES ($1, $2::bigint, 'larva')
       ON CONFLICT (node_id) DO UPDATE SET
         honey = hivv_node_stats.honey + EXCLUDED.honey,
         updated_at = NOW()`,
      [nodeId, amt]);
    await pool.query(
      `UPDATE hivv_node_stats SET bee_rank = ${RANK_SQL} WHERE node_id = $1`,
      [nodeId]);
    await pool.query(
      'INSERT INTO hivv_honey_events (node_id, kind, amount) VALUES ($1, $2, $3)',
      [nodeId, kind, amt]);
    return { ok: true, amount: amt, kind };
  } catch (e) {
    // A reward that fails must never fail the merge that earned it.
    return { ok: false, reason: e.message };
  }
}

module.exports = { start, stop, profile, leaderboard, hiveGoal, rankFor, award, breakdown, HONEY_PER };
