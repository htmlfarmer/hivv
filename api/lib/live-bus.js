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

/** A node is THINKING — reasoning is flowing (phase 'start') or has
 *  finished (phase 'done', carrying how long and how much).
 *
 *  METRICS ONLY, BY LAW: the reasoning TEXT is prompt-derived and belongs
 *  to the requester (it streams dim in their terminal / their chat pane),
 *  never to a public feed anyone can read anonymously. So this event
 *  carries counts and durations — never a word of what was thought.
 *  CLOSED VOCABULARY on `phase`: anything outside the set is dropped,
 *  the same law REFRESH_TOPICS follows, so the channel can never become
 *  a free-form pipe. */
const THINK_PHASES = new Set(['start', 'done']);

function emitThinking(f = {}) {
  const phase = str(f.phase, 8);
  if (!phase || !THINK_PHASES.has(phase)) return;
  const ev = {
    phase,
    node: str(f.node, 120),
    model: str(f.model, 160),
    via: str(f.via, 24),
    mode: str(f.mode, 24),
  };
  if (phase === 'done') {
    ev.ms = num(f.ms);
    ev.tokens = num(f.tokens);
  }
  pub('thinking', ev);
}

// SECURITY — "something got refused". The bus is PUBLIC BY CONSTRUCTION
// (/api/live/stream needs no auth), so this event carries the SHAPE of the
// refusal and never its subject: no ip, no principal, no user-agent, no
// detail text. §class§ is a SLUG (^[a-z0-9_]{1,32}$) rather than a closed set
// so the taxonomy can grow without a bus change — and a slug cannot smuggle
// a sentence the way a free-form string could.
const SECURITY_SLUG = /^[a-z0-9_]{1,32}$/;
const SECURITY_KINDS = new Set([
  'http', 'auth', 'rate_limit', 'policy', 'loop', 'ssrf', 'mcp', 'a2a',
  'bridge', 'sandbox', 'guard', 'egress',
]);

/** Something was REFUSED — the wire's security line.
 *
 *  THE FIELD IS §category§, NEVER §kind§: §pub()§ stamps the envelope with the
 *  event kind, and a payload key called §kind§ would OVERWRITE it — the frame
 *  would go out as §event: policy§ instead of §event: security§ and the page's
 *  security branch would never match. (Found by reading pub(), not by a test.) */
function emitSecurity(f = {}) {
  const category = typeof f.category === 'string' ? f.category : '';
  if (!SECURITY_KINDS.has(category)) return;
  const ev = { category };
  const status = num(f.status);
  if (status !== undefined) ev.status = status;
  const endpoint = str(f.endpoint, 120);
  if (endpoint) ev.endpoint = endpoint;
  const cls = typeof f.class === 'string' && SECURITY_SLUG.test(f.class) ? f.class : undefined;
  if (cls) ev.class = cls;
  const verdict = str(f.verdict, 16);
  if (verdict && SECURITY_SLUG.test(verdict)) ev.verdict = verdict;
  pub('security', ev);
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
  emitThinking,
  emitRefresh,
  emitSecurity,
  REFRESH_TOPICS,   // the closed vocabulary, exported so tests pin it
  THINK_PHASES,     // 'start' | 'done' — pinned by test, never silently grows
  SECURITY_KINDS,   // the note vocabulary — pinned, never silently grows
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
