// api/lib/work/job-manager.js — jobs, tasks, and the privacy of each one.
//
// WHAT THIS IS (HIVV_PRIVATE_MESH_PLAN `Phase 3 / C3)
// ─────────────────────────────────────────────────
// A company has a problem. It gets broken into tasks. SOME tasks may leave the
// company, some may not, and the whole point is that the split is EXPLICIT
// rather than accidental. This module owns that split.
//
// THE FOUR LEVELS — the plan's own table, not an invention
// ────────────────────────────────────────────────────────
//   0  local       nothing leaves. Highest privacy.
//   1  sanitized   a redacted, non-sensitive question. Re-identification risk.
//   2  encrypted   encrypted data + searchable representations.
//   3  confidential  processed inside a protected environment (TEE).
//
// THE LAWS
// ────────
//   W1  A JOB IS ONLY AS PRIVATE AS ITS WEAKEST TASK. The job's effective
//       level is the MAX of its tasks' levels — so adding one level-3 task
//       cannot be laundered by wrapping it in nine level-0 ones.
//   W2  LEVEL 0 NEVER LEAVES. Not "shouldn't" — cannot. The dispatcher
//       refuses it before any key is derived or any peer is consulted.
//   W3  DEPENDENCIES ARE ACYCLIC AND RESOLVED. A task that depends on itself,
//       or on a cycle, is refused at plan time rather than deadlocking later.
//   W4  STATE ONLY MOVES FORWARD. pending → dispatched → done | failed.
//       A task cannot go backwards, and a terminal state is terminal.
//   W5  FAIL CLOSED. An unknown level, a missing dependency, a task that
//       depends on a job it is not in — all refused, with a reason.

'use strict';

const crypto = require('crypto');

// Task ids must be 64 hex because the ENVELOPE requires it — the signed
// manifest and the HKDF derivation both key off it. Checking here, where the
// id is created, means a bad id is refused as "bad task id" at plan time
// rather than exploding inside crypto as "task_id must be 64 hex chars" three
// layers later, where nobody would connect the two.
const HEX32 = /^[0-9a-f]{64}$/;

const LEVELS = Object.freeze([0, 1, 2, 3]);
const LEVEL_NAMES = Object.freeze(['local', 'sanitized', 'encrypted', 'confidential']);
// C3: 'canceled' (an operator stopped it) and 'expired' (the job's own ttl
// elapsed) join the machine as TERMINAL states. They are additive — every
// pre-existing transition is unchanged, so the forward-only law (W4) still
// holds and an old serialized job still parses.
const STATES = Object.freeze(['pending', 'dispatched', 'done', 'failed', 'canceled', 'expired']);
const TERMINAL = new Set(['done', 'failed', 'canceled', 'expired']);

class WorkError extends Error {
  constructor(message, detail) {
    super(message);
    this.name = 'WorkError';
    this.code = 'WORK_REFUSED';
    this.detail = detail || null;
  }
}

function hex32() { return crypto.randomBytes(32).toString('hex'); }

/** W1: a job is as private as its most exposed task. */
function effectiveLevel(tasks) {
  if (!Array.isArray(tasks) || tasks.length === 0) return 0;
  return Math.max(...tasks.map((t) => t.privacy_level));
}

/**
 * Create a job. The job carries NO tasks yet — planning is a separate step so
 * a plan can be reviewed before anything exists to dispatch.
 */
function createJob({ issuer, title = '', privacyLevel = 0, ttlMs = 3600000, now = Date.now() }) {
  if (!LEVELS.includes(privacyLevel)) {
    throw new WorkError('privacy level must be 0..3', { got: privacyLevel });
  }
  if (!Number.isFinite(ttlMs) || ttlMs <= 0) throw new WorkError('ttlMs must be positive');
  return {
    id: hex32(),
    issuer: String(issuer || ''),
    title: String(title).slice(0, 500),
    privacy_level: privacyLevel,
    created_at: now,
    expires_at: now + ttlMs,
    tasks: [],
    state: 'pending',
  };
}

/**
 * Plan tasks into a job. Validates the WHOLE plan before accepting any of it —
 * a plan with one bad task is refused as a plan, not half-applied.
 *
 * @param {object} job      from createJob
 * @param {Array}  specs    [{ id?, privacyLevel, capabilities?, dependsOn? }]
 * @returns {object} a NEW job with tasks attached (the input is not mutated)
 */
function plan(job, specs, { now = Date.now() } = {}) {
  if (!job || typeof job !== 'object' || !Array.isArray(job.tasks)) {
    throw new WorkError('malformed job');
  }
  if (!Array.isArray(specs) || specs.length === 0) {
    throw new WorkError('a job needs at least one task');
  }

  const ids = new Set();
  const tasks = [];
  for (const s of specs) {
    if (!s || typeof s !== 'object') throw new WorkError('malformed task spec');
    const id = s.id ? String(s.id) : hex32();
    if (!HEX32.test(id)) {
      throw new WorkError(
        'task id must be 64 hex chars — omit it to have one generated, or pass crypto.randomBytes(32).toString("hex")',
        { id },
      );
    }
    if (ids.has(id)) throw new WorkError('duplicate task id', { id });
    if (!LEVELS.includes(s.privacyLevel)) {
      throw new WorkError('privacy level must be 0..3', { id, got: s.privacyLevel });
    }
    const dependsOn = (s.dependsOn || []).map(String);
    ids.add(id);
    tasks.push({
      id,
      job_id: job.id,
      privacy_level: s.privacyLevel,
      capabilities: (s.capabilities || []).map(String),
      depends_on: dependsOn,
      state: 'pending',
      created_at: now,
      result: null,
      worker: null,
    });
  }

  // W3: every dependency must name a task IN THIS PLAN, and the graph must
  // be acyclic. Checking now means a deadlock surfaces as a refusal to plan,
  // not as a job that quietly never finishes.
  const known = new Set(tasks.map((t) => t.id));
  for (const t of tasks) {
    for (const dep of t.depends_on) {
      if (!known.has(dep)) {
        throw new WorkError('task depends on a task that is not in this plan', { task: t.id, dep });
      }
      if (dep === t.id) throw new WorkError('a task cannot depend on itself', { task: t.id });
    }
  }
  if (_hasCycle(tasks)) throw new WorkError('task dependencies form a cycle');

  // W1: the job's own level is the max of its tasks, never lower.
  const level = Math.max(job.privacy_level, effectiveLevel(tasks));

  return { ...job, privacy_level: level, tasks, state: 'pending', planned_at: now };
}

function _hasCycle(tasks) {
  const graph = new Map(tasks.map((t) => [t.id, t.depends_on]));
  const visiting = new Set();
  const done = new Set();
  const walk = (id) => {
    if (done.has(id)) return false;
    if (visiting.has(id)) return true;      // back edge → cycle
    visiting.add(id);
    for (const dep of graph.get(id) || []) if (walk(dep)) return true;
    visiting.delete(id);
    done.add(id);
    return false;
  };
  for (const t of tasks) if (walk(t.id)) return true;
  return false;
}

/**
 * Tasks whose dependencies are all done — the only ones eligible to dispatch.
 *
 * C3: an EXPIRED job yields nothing, whether or not anyone has called
 * expireIfYet(). Before this, `expires_at` was written by createJob and
 * never read — a job's ttl was decorative, and a stale job would dispatch
 * forever. Returning [] is the non-mutating half of the enforcement (this
 * function must not rewrite the job it was handed); expireIfYet() is the
 * half that records WHY nothing is dispatchable.
 */
function readyTasks(job, now = Date.now()) {
  if (Number.isFinite(job.expires_at) && now > job.expires_at) return [];
  const byId = new Map(job.tasks.map((t) => [t.id, t]));
  return job.tasks.filter((t) => t.state === 'pending'
    && t.depends_on.every((d) => byId.get(d) && byId.get(d).state === 'done'));
}

/**
 * C3: record expiry on the tasks themselves (pure — returns a new job).
 *
 * readyTasks() already refuses to dispatch an expired job; this makes the
 * REASON visible in the state, so an operator looking at a stuck job sees
 * 'expired' rather than a pending task that will never move. Idempotent:
 * calling it twice on an already-expired job returns it unchanged (terminal
 * states are terminal, so transition() refuses a second pass for us).
 */
function expireIfYet(job, now = Date.now()) {
  if (!Number.isFinite(job.expires_at) || now <= job.expires_at) return job;
  let out = job;
  for (const t of job.tasks) {
    if (TERMINAL.has(t.state)) continue;
    out = transition(out, t.id, 'expired', {
      now, result: `ttl elapsed at ${new Date(job.expires_at).toISOString()}`,
    });
  }
  return out;
}

/** W2 in query form: can this task EVER leave the company? */
function mayLeave(task) {
  if (!task || !LEVELS.includes(task.privacy_level)) {
    throw new WorkError('malformed task', { task: task && task.id });
  }
  return task.privacy_level > 0;
}

/** W4: move a task forward. Terminal states are terminal. */
function transition(job, taskId, to, { worker = null, result = null, now = Date.now() } = {}) {
  if (!STATES.includes(to)) throw new WorkError('unknown state', { to });
  const task = job.tasks.find((t) => t.id === taskId);
  if (!task) throw new WorkError('no such task', { taskId });
  if (TERMINAL.has(task.state)) {
    throw new WorkError('task is already terminal — state only moves forward', { taskId, state: task.state });
  }
  // C3: cancellation and expiry may happen from EITHER live state — a
  // queued task can be cancelled before dispatch, and a running one can be
  // cancelled or expire mid-flight. Neither needs a `result`: there is no
  // outcome to record, only a reason.
  const allowed = {
    pending: ['dispatched', 'canceled', 'expired'],
    dispatched: ['done', 'failed', 'canceled', 'expired'],
  };
  if (!allowed[task.state].includes(to)) {
    throw new WorkError('illegal transition', { taskId, from: task.state, to });
  }
  if (to === 'done' && result === null) throw new WorkError('a done task needs a result', { taskId });

  const idx = job.tasks.findIndex((t) => t.id === taskId);
  const next = { ...task, state: to, finished_at: now };
  if (to === 'done') { next.result = result; next.worker = worker; }
  if (to === 'failed') { next.error = result || 'failed'; }
  if (to === 'canceled') { next.error = result || 'canceled by issuer'; }
  if (to === 'expired') { next.error = result || 'job ttl elapsed'; }

  const tasks = job.tasks.slice();
  tasks[idx] = next;
  const allDone = tasks.every((t) => TERMINAL.has(t.state));
  const anyFailed = tasks.some((t) => t.state === 'failed');
  const anyCanceled = tasks.some((t) => t.state === 'canceled');
  const anyExpired = tasks.some((t) => t.state === 'expired');
  // A job whose work stopped is NOT done: reporting 'done' for a job the
  // operator cancelled would be the state machine lying about the outcome.
  let jobState = job.state;
  if (allDone) {
    jobState = anyFailed ? 'failed'
      : anyCanceled ? 'canceled'
      : anyExpired ? 'expired'
      : 'done';
  }
  return { ...job, tasks, state: jobState };
}

/** The job's own classification, after planning (W1). */
function summarize(job) {
  const levels = job.tasks.map((t) => t.privacy_level);
  return {
    id: job.id,
    state: job.state,
    task_count: job.tasks.length,
    privacy_level: job.privacy_level,
    effective_level: levels.length ? Math.max(...levels) : 0,
    effective_name: LEVEL_NAMES[levels.length ? Math.max(...levels) : 0],
    leaves_company: job.tasks.filter((t) => t.privacy_level > 0).length,
    stays_local: job.tasks.filter((t) => t.privacy_level === 0).length,
    by_state: STATES.reduce((acc, s) => ((acc[s] = job.tasks.filter((t) => t.state === s).length), acc), {}),
  };
}

module.exports = {
  LEVELS,
  LEVEL_NAMES,
  STATES,
  TERMINAL,
  expireIfYet,
  WorkError,
  createJob,
  plan,
  readyTasks,
  mayLeave,
  transition,
  effectiveLevel,
  summarize,
};
