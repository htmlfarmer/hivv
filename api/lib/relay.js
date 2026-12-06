// api/lib/relay.js — hub-mediated inference jobs for NAT'd volunteer nodes.
// Plan: HIVV_PLAN.md #5.
//
// Flow: caller → createJob(node) → hub pushes {type:'inference_job'} into the
// node's long-poll inbox (already exists) → node runs it locally → node POSTs
// the result back with the per-job secret → caller polls getJob(id).
//
// IN-FLIGHT jobs survive a gateway restart (B5/D6): queued and running jobs
// are persisted to api/data/relay.json — debounced, 0600, the same pattern
// as inbox.json. Finished jobs are NOT written: they are history nobody can
// act on, and keeping the file to in-flight work is what stops a completed
// test run (or a busy day) from seeding the next boot with stale capacity.
// The per-job secret rides to disk with the job — same trust domain as
// inbox.json (gitignored api/data/, owner-only).

const crypto = require('crypto');
const telemetry = require('./telemetry');
const liveBus = require('./live-bus');   // the refresh channel (real-time dashboards)

const store = new Map();     // jobId -> job (job.secret lives ONLY on the object)

// ── persistence (B5) ───────────────────────────────────────────────────────
const path = require('path');
const RELAY_FILE = process.env.HIVV_RELAY_FILE
  || path.join(__dirname, '..', 'data', 'relay.json');
let _persistTimer = null;

function _persistSoon() {
  if (_persistTimer) clearTimeout(_persistTimer);
  _persistTimer = setTimeout(_persist, 250);
}

function _persist() {
  try {
    const fs = require('fs');
    const jobs = [];
    for (const j of store.values()) {
      if (j.status === 'queued' || j.status === 'running') jobs.push(j);
    }
    fs.writeFileSync(RELAY_FILE, JSON.stringify({ jobs }));
    try { fs.chmodSync(RELAY_FILE, 0o600); } catch (_e) {}
  } catch (e) { console.error('[RELAY] persist failed:', e.message); }
}

function _loadPersisted() {
  try {
    const fs = require('fs');
    if (!fs.existsSync(RELAY_FILE)) return;
    const obj = JSON.parse(fs.readFileSync(RELAY_FILE, 'utf8'));
    const now = Date.now();
    let n = 0;
    for (const j of Array.isArray(obj.jobs) ? obj.jobs : []) {
      if (!j || !j.id || typeof j.expires_at !== 'number') continue;
      if (now > j.expires_at) continue;        // TTL already ran — nothing to resume
      if (j.status !== 'queued' && j.status !== 'running') continue;
      store.set(j.id, j);
      n++;
    }
    if (n) console.log('[RELAY] restored ' + n + ' in-flight job(s) across restart');
  } catch (e) { console.error('[RELAY] restore failed:', e.message); }
}
_loadPersisted();   // module init: the hub comes back with its queue

// MEASUREMENT — relay_jobs_total is the metric SLO_DEFS `relay.availability`
// has always named and NOTHING ever recorded (the SLO read `unknown` since it
// shipped). Shape follows the SLO convention telemetry.test.js pins:
//   bare `relay_jobs_total`  = every job ACCEPTED into the queue (the total)
//   `{status:'ok'}`          = completed with a result
//   `{status:'error'}`       = completed with an error — _failuresFor() reads
//                              `status === 'error'` as the failure companion
//   `{status:'rejected'}`    = admission refused (node offline/busy) — visible
//                              in the panel, NOT part of the availability math:
//                              availability answers "of the jobs we accepted,
//                              how many were served", admission is its own
//                              question.
function _relayCount(labels) {
  try { telemetry.counter('relay_jobs_total', labels, 1); } catch (_e) { /* telemetry must never break a job */ }
}
const DEFAULT_TTL_MS = 90 * 1000;
const MAX_MSG_CHARS = 32000;
const MAX_MESSAGES = 50;

// B3: quotas are tunable via gateway_config key 'relay' (router.loadConfig →
// setConfig). Defaults match the old hardcoded values; setConfig clamps hard
// so a bad config row can't turn the relay into a DoS cannon.
const CFG = { maxActivePerNode: 2, maxTokens: 2000, defaultTokens: 500, ttlMs: DEFAULT_TTL_MS };
function _clampInt(v, min, max, dflt) {
  const x = parseInt(v, 10);
  return Number.isFinite(x) ? Math.min(Math.max(x, min), max) : dflt;
}
function setConfig(cfg = {}) {
  if (!cfg || typeof cfg !== 'object') return;
  if (cfg.max_active_per_node !== undefined) CFG.maxActivePerNode = _clampInt(cfg.max_active_per_node, 1, 16, 2);
  if (cfg.max_tokens !== undefined) CFG.maxTokens = _clampInt(cfg.max_tokens, 64, 8000, 2000);
  if (cfg.default_tokens !== undefined) CFG.defaultTokens = _clampInt(cfg.default_tokens, 16, 8000, 500);
  if (CFG.defaultTokens > CFG.maxTokens) CFG.defaultTokens = CFG.maxTokens;
  if (cfg.ttl_ms !== undefined) CFG.ttlMs = _clampInt(cfg.ttl_ms, 15000, 600000, DEFAULT_TTL_MS);
}
function getConfig() { return { ...CFG }; }

let orchRef = null;
function setOrchestrator(orch) { orchRef = orch; }

function _validateRequest(request) {
  if (!request || !Array.isArray(request.messages) || request.messages.length === 0)
    return 'messages array is required';
  if (request.messages.length > MAX_MESSAGES) return `too many messages (max ${MAX_MESSAGES})`;
  const chars = request.messages.reduce((a, m) => a + String(m.content || '').length, 0);
  if (chars > MAX_MSG_CHARS) return `prompt too large (max ${MAX_MSG_CHARS} chars)`;
  return null;
}

function activeForNode(nodeId) {
  let n = 0;
  for (const j of store.values()) {
    if (j.node_id === nodeId && (j.status === 'queued' || j.status === 'running')) n++;
  }
  return n;
}

function _jobPublic(j, { withSecret = false } = {}) {
  const out = {
    id: j.id, node_id: j.node_id, status: j.status,
    result: j.status === 'done' ? j.result : null,
    error: j.error || null, created_at: j.created_at, completed_at: j.completed_at || null,
  };
  if (withSecret) out.secret = j.secret;
  return out;
}

function createJob({ nodeId, request, requester = null, ttlMs = null, traceparent = null }) {
  const err = _validateRequest(request);
  if (err) return { error: err };
  if (!orchRef) return { error: 'orchestrator not ready' };
  const node = orchRef.nodes.get(nodeId);
  if (!node) return { error: `node ${nodeId} not found` };
  // Admission refusals are relay state, not caller error — they are the
  // panel's "refused" number. A bad node_id is the caller's mistake and is
  // not counted against the relay.
  if (node.status === 'offline') { _relayCount({ status: 'rejected', reason: 'offline' }); return { error: `node ${nodeId} is offline` }; }
  if (activeForNode(nodeId) >= CFG.maxActivePerNode) { _relayCount({ status: 'rejected', reason: 'busy' }); return { error: 'node busy', busy: true }; }

  const id = crypto.randomBytes(12).toString('hex');
  const secret = crypto.randomBytes(16).toString('hex');
  const job = {
    id, secret, node_id: nodeId, status: 'queued', requester,
    // K1.3: the creating request's trace, so a result carrying it back
    // joins one waterfall. Free-form on purpose: it is validated on READ.
    traceparent: typeof traceparent === 'string' && traceparent.length <= 128 ? traceparent : null,
    request: { ...request, max_tokens: Math.min(request.max_tokens || CFG.defaultTokens, CFG.maxTokens) },
    result: null, error: null,
    created_at: Date.now(), expires_at: Date.now() + (_clampInt(ttlMs, 15000, 600000, CFG.ttlMs)), completed_at: null,
  };
  store.set(id, job);

  if (typeof orchRef.enqueueInbox === 'function') {
    orchRef.enqueueInbox(nodeId, {
      type: 'inference_job',
      payload: { job_id: id, secret, request: job.request },
    });
  } else {
    store.delete(id);
    _relayCount({ status: 'rejected' });
    return { error: 'node inbox not available' };
  }
  _relayCount({});                      // accepted: the SLO's total
  _queueGauge();
  _persistSoon();                       // in-flight work must survive a restart
  liveBus.emitRefresh({ topic: 'relay' });
  return { job: _jobPublic(job, { withSecret: true }) };
}

function getJob(id) {
  const j = store.get(id);
  if (!j) return null;
  if (j.status === 'queued' && Date.now() > j.created_at + 15000) j.status = 'running'; // node probably polled it
  return _jobPublic(j);
}

// B2 support: who owns this job (never expose the secret through this path)
function getJobOwner(id) {
  const j = store.get(id);
  return j ? (j.requester || null) : undefined; // undefined = unknown job, null = unowned
}

function timingSafeEq(a, b) {
  try {
    const x = Buffer.from(String(a || '')), y = Buffer.from(String(b || ''));
    return x.length === y.length && crypto.timingSafeEqual(x, y);
  } catch { return false; }
}

function completeJob(id, { secret, result, error, traceparent = null } = {}) {
  const j = store.get(id);
  if (!j) return { error: 'job not found' };
  if (!timingSafeEq(secret, j.secret)) return { error: 'bad secret' };
  if (j.status === 'done' || j.status === 'error') return { error: 'already finished' };
  j.status = error ? 'error' : 'done';
  const content = error ? null : String((result && (result.content ?? result)) || '').slice(0, 16000);
  j.result = error ? null : { content, model: (result && result.model) || null,
                              tokens: (result && result.tokens) || null,
                              // A4: tool_calls must survive the relay or OpenAI-tool
                              // clients (OpenCode) break on NAT'd bees.
                              tool_calls: (!error && result && Array.isArray(result.tool_calls) && result.tool_calls.length)
                                ? result.tool_calls.slice(0, 32) : null,
                              finish_reason: (!error && result && result.finish_reason) || null };
  j.error = error ? String(error).slice(0, 500) : null;
  j.completed_at = Date.now();
  // K1.3: a bee that echoes the traceparent joins the creating waterfall.
  if (typeof traceparent === 'string' && /^[0-9a-f]{2}-[0-9a-f]{32}-[0-9a-f]{16}-[0-9a-f]{2}$/i.test(traceparent)) {
    j.traceparent_echo = traceparent;
  }
  // K1.7: how long a relayed job actually took — the panel had counts,
  // never a duration. Label by OUTCOME only: node_id would be one series
  // per bee against the shared counter budget.
  try {
    telemetry.histogram('relay_job_duration_ms', { status: error ? 'error' : 'ok' },
      j.completed_at - j.created_at);
  } catch (_e) { /* telemetry must never break a job */ }
  _relayCount({ status: error ? 'error' : 'ok' });
  _queueGauge();
  _persistSoon();                       // no longer in-flight → drop from the file
  liveBus.emitRefresh({ topic: 'relay' });
  return { job: _jobPublic(j) };
}

// K1.7: queue depth as a GAUGE (the shape telemetry.test.js already pins:
// queue_depth{queue:'relay'}) — recorded on every state change, not polled.
function _queueGauge() {
  let queued = 0;
  for (const j of store.values()) if (j.status === 'queued') queued++;
  try { telemetry.gauge('queue_depth', { queue: 'relay' }, queued); } catch (_e) { /* ignore */ }
}

// expiry sweep
setInterval(() => {
  const now = Date.now();
  let changed = false;
  for (const [id, j] of store) {
    if (now > j.expires_at) {
      if (j.status === 'queued' || j.status === 'running') {
        j.status = 'expired'; j.error = 'expired';
        changed = true;
        // An expired job is a relay that did NOT serve — a failure, so it
        // wears status:'error' for the SLO and reason:'expired' for the panel.
        _relayCount({ status: 'error', reason: 'expired' });
      }
      if (now > j.expires_at + 60000) { store.delete(id); changed = true; }
    }
  }
  if (changed) _persistSoon();
}, 5000).unref();

function stats() {
  let queued = 0, running = 0, done = 0, failed = 0;
  for (const j of store.values()) {
    if (j.status === 'queued') queued++;
    else if (j.status === 'running') running++;
    else if (j.status === 'done') done++;
    else failed++;
  }
  _queueGauge();
  return { queued, running, done, failed, total: store.size };
}

module.exports = { createJob, getJob, getJobOwner, completeJob, activeForNode, stats, setOrchestrator, setConfig, getConfig };
