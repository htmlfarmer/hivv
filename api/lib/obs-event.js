// api/lib/obs-event.js — THE canonical HIVV event schema and the standard
// identifiers (HIVV_OBSERVATORY_PLAN §8, first dev tasks 1 and 3).
//
// WHY THIS EXISTS
// Eleven subsystems already record things — telemetry counters, request
// provenance, the task queue, GUARD signals, incidents, honey, policy
// audit, MIND, memory, the bridge, pulse. Each invented its own id shape
// and its own idea of "what happened". An Observatory that tried to answer
// "what affected this?" by joining eleven dialects would be guessing.
//
// This module is the dictionary they agree on. It does NOT replace any of
// them: it describes the formats already in the databases (changing an id
// format that rows already hold would orphan them), mints new ones in the
// same shape, and builds the envelope every subsystem can emit.
//
// ── THE LAW OF THIS FILE ──────────────────────────────────────────────────
//   * An id format is DESCRIPTIVE, not aspirational. Every `shape` below
//     matches what that subsystem already writes, so validation can be
//     turned on for existing rows without a migration.
//   * An unknown id kind is REFUSED, not guessed. `mint('nonsense')` throws.
//   * Attributes pass an allow-list (the telemetry LABEL_ALLOW boundary).
//     A prompt, a path or a principal must never ride in as a label —
//     that boundary is code, not a convention.
//   * null means no data. The envelope omits an id rather than padding it
//     with an empty string, so "not correlated" is distinguishable from
//     "correlated with nothing".

'use strict';

const crypto = require('crypto');

// ── 1 · the standard identifiers ──────────────────────────────────────────
//
// Each entry says: how a value is MINTED and how one is RECOGNISED. Where a
// subsystem already has a convention, this file copies it exactly — see the
// "already written by" column in the plan. Inventing a prettier format here
// would make every existing row unrecognisable.
const ID_KINDS = {
  // W3C traceparent: 16 random bytes, lowercase hex. telemetry.js `_hex(16)`.
  trace: { bytes: 16, hex: true, already: 'api/lib/telemetry.js' },
  // W3C parent span id: 8 bytes, lowercase hex. telemetry.js `_hex(8)`.
  span: { bytes: 8, hex: true, already: 'api/lib/telemetry.js' },
  // request-provenance mints crypto.randomUUID() — dashed v4, 36 chars.
  request: { uuid: true, already: 'api/lib/request-provenance.js' },
  // task-queue `_id()`: 'tsk_' + 10 random bytes hex.
  task: { prefix: 'tsk_', bytes: 10, hex: true, already: 'api/lib/task-queue.js' },
  // local-mode instanceId(): 'local_' + 8 bytes hex, or HIVV_INSTANCE_ID.
  // This is the HOME identity — one per installation.
  home: { prefix: 'local_', bytes: 8, hex: true, already: 'api/lib/local-mode.js' },
  // An agent identity. No subsystem mints one yet, so the format follows
  // the same family the others established: short prefix + fixed entropy.
  agent: { prefix: 'agt_', bytes: 8, hex: true, already: 'new (no prior convention)' },
  // node_id is NOT minted here — it is a bee's self-reported name
  // (socket.gethostname()), so it is validated, never generated.
  node: { shape: /^[A-Za-z0-9._-]{1,64}$/, already: 'orchestrator / CLI' },
  // A home's domain on the bridge (kwaai.ai, hivv.org …).
  domain: { shape: /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/, already: 'bridge-routes' },
};

const ID_KIND_NAMES = Object.keys(ID_KINDS);

function _hex(bytes) { return crypto.randomBytes(bytes).toString('hex'); }

/**
 * Mint a standard identifier.
 * @param {'trace'|'span'|'request'|'task'|'home'|'agent'} kind
 * @returns {string}
 * @throws if the kind has no minting rule (node and domain are validated,
 *         never minted — they come from the world, not from us).
 */
function mint(kind) {
  const spec = ID_KINDS[kind];
  if (!spec) {
    throw new Error(`obs-event: unknown id kind '${kind}' (want one of ${ID_KIND_NAMES.join(', ')})`);
  }
  if (spec.shape) {
    throw new Error(`obs-event: '${kind}' is validated, not minted — it comes from the world`);
  }
  if (spec.uuid) return crypto.randomUUID();
  return (spec.prefix || '') + _hex(spec.bytes);
}

/**
 * Recognise a standard identifier. Never throws — an unrecognised value is
 * simply not valid, because this runs on rows that already exist.
 * @returns {boolean}
 */
function isId(kind, value) {
  const spec = ID_KINDS[kind];
  if (!spec || typeof value !== 'string' || !value) return false;
  if (spec.shape) return spec.shape.test(value);
  if (spec.uuid) {
    return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
  }
  const prefix = spec.prefix || '';
  if (prefix && !value.startsWith(prefix)) return false;
  const body = value.slice(prefix.length);
  const want = spec.bytes * 2;
  return body.length === want && (spec.hex ? /^[0-9a-f]+$/i.test(body) : true);
}

/** The ids an event may carry, in a stable order — the correlation keys. */
const CORRELATION_IDS = ['trace_id', 'span_id', 'request_id', 'task_id',
  'home_id', 'agent_id', 'node_id'];

// ── 2 · severities and outcomes (closed vocabularies) ─────────────────────
// Closed on purpose: an open vocabulary is how "warn" and "warning" and
// "WARNING" end up as three series that never join.
const SEVERITIES = ['debug', 'info', 'warn', 'error', 'critical'];
const OUTCOMES = ['ok', 'error', 'timeout', 'denied', 'pending', 'cancelled', 'unknown'];

// ── 3 · the attribute boundary ────────────────────────────────────────────
// Reuse telemetry's allow-list rather than keeping a second one: two
// boundaries would drift, and the whole point of this file is that there is
// exactly one dictionary. Loaded lazily so this module stays importable in
// a bare test with no gateway behind it.
let LABEL_ALLOW = null;
function attrAllowed(key) {
  if (LABEL_ALLOW === null) {
    try { LABEL_ALLOW = require('./telemetry').LABEL_ALLOW || new Set(); }
    catch (_e) { LABEL_ALLOW = new Set(); }
  }
  return LABEL_ALLOW.has(key);
}

// ── 4 · the envelope ──────────────────────────────────────────────────────
const SCHEMA = 'hivv.event.v1';

/**
 * Build a canonical event. Returns a plain object ready to store or ship.
 *
 * @param {object} input
 * @param {string} input.kind      dotted, namespaced — 'task.started'
 * @param {string} input.source    the subsystem — 'task-queue'
 * @param {string} [input.outcome] one of OUTCOMES (default 'ok')
 * @param {string} [input.severity] one of SEVERITIES (default 'info')
 * @param {number} [input.ts]      epoch ms (default now)
 * @param {object} [input.ids]     correlation ids, validated and dropped if bad
 * @param {object} [input.attrs]   filtered through the label allow-list
 * @param {number} [input.duration_ms]
 * @returns {{schema:string,id:string,ts:number,kind:string,source:string,
 *            outcome:string,severity:string,ids:object,attrs:object}}
 * @throws on a missing/unknown kind or source, or an illegal vocabulary
 *         value — a malformed event must fail loudly at the door, not be
 *         stored as a slightly-wrong row that no query will ever match.
 */
function makeEvent(input) {
  const e = input || {};
  if (typeof e.kind !== 'string' || !/^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/.test(e.kind)) {
    throw new Error(`obs-event: kind must be dotted lowercase (got ${JSON.stringify(e.kind)})`);
  }
  if (typeof e.source !== 'string' || !/^[a-z][a-z0-9_-]*$/.test(e.source)) {
    throw new Error(`obs-event: source must be lowercase (got ${JSON.stringify(e.source)})`);
  }
  const outcome = e.outcome === undefined ? 'ok' : e.outcome;
  if (!OUTCOMES.includes(outcome)) {
    throw new Error(`obs-event: outcome must be one of ${OUTCOMES.join('|')} (got ${outcome})`);
  }
  const severity = e.severity === undefined ? 'info' : e.severity;
  if (!SEVERITIES.includes(severity)) {
    throw new Error(`obs-event: severity must be one of ${SEVERITIES.join('|')} (got ${severity})`);
  }
  const ts = e.ts === undefined ? Date.now() : Number(e.ts);
  if (!Number.isFinite(ts)) throw new Error('obs-event: ts must be epoch ms');

  // Correlation ids: validate each, DROP the ones that do not fit. An event
  // with a mangled id is still worth keeping; an event that refuses to be
  // stored because one foreign key was malformed is not.
  const ids = {};
  if (e.ids && typeof e.ids === 'object') {
    for (const key of CORRELATION_IDS) {
      const raw = e.ids[key];
      if (raw === undefined || raw === null || raw === '') continue;
      const kind = key.slice(0, -3);           // trace_id -> trace, node_id -> node
      if (!isId(kind, raw)) continue;          // silently drop an unrecognised id
      ids[key] = raw;
    }
  }

  // Attributes: allow-list only. Dropped keys are counted, not silently
  // lost — a caller that keeps sending a rejected label should find out.
  const attrs = {};
  let dropped = 0;
  if (e.attrs && typeof e.attrs === 'object') {
    for (const [k, v] of Object.entries(e.attrs)) {
      if (v === undefined || v === null) continue;
      if (!attrAllowed(k)) { dropped++; continue; }
      attrs[k] = v;
    }
  }

  const ev = {
    schema: SCHEMA,
    id: 'evt_' + _hex(12),
    ts,
    kind: e.kind,
    source: e.source,
    outcome,
    severity,
    ids,
    attrs,
  };
  if (Number.isFinite(e.duration_ms)) ev.duration_ms = Math.max(0, Math.round(e.duration_ms));
  if (dropped) ev.attrs_dropped = dropped;
  return ev;
}

/** True when a value is a well-formed canonical event. Never throws. */
function isEvent(v) {
  return !!v && typeof v === 'object' && v.schema === SCHEMA
    && typeof v.id === 'string' && v.id.startsWith('evt_')
    && typeof v.kind === 'string' && typeof v.source === 'string'
    && SEVERITIES.includes(v.severity) && OUTCOMES.includes(v.outcome)
    && !!v.ids && typeof v.ids === 'object';
}

/** The schema, as data — so an agent can learn the contract without code. */
function describe() {
  return {
    schema: SCHEMA,
    ids: Object.fromEntries(Object.entries(ID_KINDS).map(([k, s]) => [k, {
      minted: !s.shape && !s.already?.startsWith('new') ? true : Boolean(s.shape),
      shape: s.shape ? String(s.shape) : (s.uuid ? 'uuid-v4' : `${s.prefix || ''}<${s.bytes * 2} hex>`),
      existing_source: s.already,
    }])),
    correlation_ids: CORRELATION_IDS.slice(),
    severities: SEVERITIES.slice(),
    outcomes: OUTCOMES.slice(),
    attribute_policy: 'allow-list — keys must appear in telemetry.LABEL_ALLOW',
  };
}

module.exports = {
  SCHEMA, ID_KINDS, ID_KIND_NAMES, CORRELATION_IDS, SEVERITIES, OUTCOMES,
  mint, isId, makeEvent, isEvent, describe, attrAllowed,
};
