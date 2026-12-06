// api/lib/live-bus.js — the in-process event bus behind GET /api/live/stream.
// ---------------------------------------------------------------------------
// WHY: the LIVE section of the site promises incoming requests and routing
// decisions as they happen (SSE, instant) — not on the next 30s poll.
//
// LOCAL-FIRST BY CONSTRUCTION: memory only. No database, no network, no
// dependency. A gateway with no Postgres still broadcasts; a restart starts
// an empty ring, which is the truth (the events happened before this
// process existed — a replayed lie is still a lie).
//
// PUBLIC BY CONSTRUCTION: callers never hand raw objects to subscribers.
// Each emit* builder takes an explicit allowlist of PRIMITIVES and drops
// everything else — a principal, a prompt, an IP, a key or an error MESSAGE
// can never ride these events, because there is no path that carries them.
// Only `error_class` travels (the closed taxonomy), never error text.
//
// The ring replays to a late subscriber, so a page that just opened shows
// the last few seconds of hive life instead of an empty feed.

const RING_MAX = 200;
const ring = [];
const subs = new Set();

// ── the sanitizer: named fields only, primitives only ──────────────────────
function str(v, max) {
  return typeof v === 'string' && v ? v.slice(0, max) : undefined;
}
function num(v) {
  return typeof v === 'number' && isFinite(v) ? Math.round(v) : undefined;
}
function bool(v) {
  return typeof v === 'boolean' ? v : undefined;
}
function pub(kind, fields) {
  const ev = { at: Date.now(), kind };
  for (const [k, v] of Object.entries(fields)) {
    if (v !== undefined) ev[k] = v;
  }
  ring.push(ev);
  if (ring.length > RING_MAX) ring.shift();
  for (const fn of subs) {
    try { fn(ev); } catch (_e) { /* one bad subscriber must not stop the hive */ }
  }
}

// Refresh triggers — "re-read this NOW". This is what lets a dashboard stop
// polling on a timer and react to the CHANGE instead (What's-Next:
// realtime dashboard updates). SSE carries it for free: the stream writes
// every event as "event: <kind>", so a refresh needs no route change.
// CLOSED VOCABULARY (the error_class law): a topic outside the set is
// dropped — the channel can never become a free-form data pipe, and a
// caller can never smuggle a string through it.
const REFRESH_TOPICS = new Set([
  'nodes', 'metrics', 'honey', 'policy', 'incidents', 'relay', 'goals',
]);

/** Something a dashboard panel should re-read NOW, not on its next poll. */
function emitRefresh(f = {}) {
  const topic = str(f.topic, 32);
  if (!topic || !REFRESH_TOPICS.has(topic)) return;
  pub('refresh', { topic });
}

/** A request ENTERED the router (before any decision was made). */
function emitRequest(f = {}) {
  pub('request', {
    capability: str(f.capability, 64),
    mode: str(f.mode, 24),
    via: str(f.via, 24),
  });
}

/** A target was CHOSEN — direct bee, relay bee, local endpoint, or cloud. */
function emitRouting(f = {}) {
  pub('routing', {
    node: str(f.node, 120),
    model: str(f.model, 160),
    via: str(f.via, 24),
    mode: str(f.mode, 24),
  });
}

/** The request FINISHED — what answered, how long, did it work. */
function emitResult(f = {}) {
  pub('result', {
    ok: bool(f.ok),
    endpoint: str(f.endpoint, 120),
    node: str(f.node, 120),
    model: str(f.model, 160),
    via: str(f.via, 24),
    mode: str(f.mode, 24),
    transport: str(f.transport, 24),
    ms: num(f.ms),
    ttft: num(f.ttft),
    error_class: str(f.error_class, 64),   // the taxonomy, never the message
  });
}

module.exports = {
  emitRequest,
  emitRouting,
  emitResult,
  emitRefresh,
  REFRESH_TOPICS,   // the closed vocabulary, exported so tests pin it
  /** The last n events, oldest first — what a new stream replays. */
  recent(n = 50) {
    const take = Math.max(0, Math.min(200, Number(n) || 50));
    return ring.slice(-take);
  },
  /** Attach a listener; returns the detach function. */
  subscribe(fn) {
    if (typeof fn !== 'function') return () => {};
    subs.add(fn);
    return () => subs.delete(fn);
  },
  stats() {
    return { subscribers: subs.size, buffered: ring.length, ring_max: RING_MAX };
  },
  _reset() { ring.length = 0; subs.clear(); },   // tests only
};
