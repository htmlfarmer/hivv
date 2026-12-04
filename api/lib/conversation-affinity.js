'use strict';

// api/lib/conversation-affinity.js — ONE AI per conversation.
//
// THE PROBLEM
// ───────────
// The hive routes every turn on its own merits. Turn 1 of a debugging session
// may land on MiniMax; turn 2 — with twice the context — may land on MiMo.
// The user asked for "one AI at a time": the context has to stay HOT with the
// model that is actually holding it.
//
// WHY THE CLOUD NEEDED IT AND THE BEES DID NOT
// ─────────────────────────────────────────────
// A bee's prompt cache lives on the BEE. Hopping bees re-pays prompt
// processing every turn, so the router already has a warm-affinity bonus for
// local/peer targets (router.js _stickySet, keyed by PRINCIPAL, 3 minutes).
// A cloud provider has no cache of ours to protect — but it has something
// else: the model's own attention over a growing conversation is worth more
// when it stays with one model, and a mid-session model swap reads as a
// personality change to the person on the other side.
//
// THE LAW
// ───────
//   A1  A PREFERENCE, NEVER A PIN. The remembered provider is tried FIRST.
//       If it fails (429, 5xx, a dead key) the loop continues to the next
//       candidate exactly as before. Affinity never reduces availability.
//   A2  GATES ARE NEVER TOUCHED. Affinity REORDERS candidates that already
//       passed every gate (privacy, capability, quota, cost, retention). It
//       can never add one back.
//   A3  THE CONVERSATION IS THE KEY, NOT THE USER. Two conversations from
//       one user are two conversations. So the fingerprint is the FIRST user
//       message (plus the first system message), which does not change as the
//       history grows — or an explicit conversation_id when the client sends
//       one.
//   A4  IDLE MEMORY ONLY. A record expires after 30 minutes of silence, and
//       the map is bounded. A restart forgets every affinity, which is the
//       safe direction: the next turn simply re-decides.
//
// Pure module: no DB, no clock beyond Date.now().

const crypto = require('crypto');

const TTL_MS = 30 * 60 * 1000;      // A4 — 30 minutes of silence
const MAX_ENTRIES = 2000;            // bounded: the map never grows forever

// conversationKey -> { provider, model, at }
const affinities = new Map();

/**
 * The fingerprint of a conversation.
 *
 * @param messages   the message array the client sent
 * @param explicit   an explicit conversation id (wins over the fingerprint)
 * @returns {string|null} null when there is nothing to key on
 */
function conversationKey(messages, explicit = null) {
    const ex = explicit != null ? String(explicit).trim() : '';
    if (ex) {return 'id:' + ex;}

    if (!Array.isArray(messages) || messages.length === 0) {return null;}

    // A3 — the FIRST user message is what identifies the conversation: it
    // does not change as the transcript grows, so turn 1 and turn 9 hash the
    // same. The first system message is mixed in so two conversations that
    // open with the same words but different instructions do not collide.
    let firstUser = '';
    let firstSystem = '';
    for (const m of messages) {
        if (!m || typeof m !== 'object') {continue;}
        const role = String(m.role || '');
        if (role === 'user' && !firstUser) {firstUser = _text(m.content);}
        else if (role === 'system' && !firstSystem) {firstSystem = _text(m.content);}
        if (firstUser && firstSystem) {break;}
    }
    if (!firstUser && !firstSystem) {return null;}

    const h = crypto.createHash('sha256');
    h.update(String(firstSystem).slice(0, 2000));
    h.update('||');
    h.update(String(firstUser).slice(0, 4000));
    return 'fp:' + h.digest('hex').slice(0, 32);
}

/** Flatten a message's content (string or OpenAI content parts). */
function _text(content) {
    if (typeof content === 'string') {return content;}
    if (!Array.isArray(content)) {return '';}
    let out = '';
    for (const part of content) {
        if (typeof part === 'string') {out += part;}
        else if (part && typeof part.text === 'string') {out += part.text;}
    }
    return out;
}

/**
 * What did this conversation answer with last time?
 * @returns {{provider: string, model: string|null}|null}
 */
function get(key) {
    if (!key) {return null;}
    const e = affinities.get(key);
    if (!e) {return null;}
    if (Date.now() - e.at > TTL_MS) {affinities.delete(key); return null;}
    return { provider: e.provider, model: e.model || null };
}

/** Remember the answer. */
function set(key, provider, model = null) {
    if (!key || !provider) {return;}
    affinities.set(key, { provider: String(provider), model: model || null, at: Date.now() });
    if (affinities.size > MAX_ENTRIES) {
        // Evict the OLDEST first — Map preserves insertion order.
        const oldest = affinities.keys().next();
        if (!oldest.done) {affinities.delete(oldest.value);}
    }
}

/**
 * Move the remembered provider to the FRONT of the candidate list.
 *
 * A1 — a preference, not a pin: the list is REORDERED, never truncated. The
 * caller still tries every candidate in order, so a failure falls through.
 * A2 — only candidates already in the list are moved; nothing is added.
 *
 * @param candidates the ranked candidate array (mutated in place, returned)
 * @returns {{candidates: Array, affinity: object|null}}
 */
function prefer(key, candidates) {
    const remembered = get(key);
    if (!remembered || !Array.isArray(candidates) || candidates.length < 2) {
        return { candidates, affinity: remembered };
    }
    const idx = candidates.findIndex(c => c && c.name === remembered.provider);
    if (idx <= 0) {
        // idx === 0 → already first; idx === -1 → not a candidate this time.
        return { candidates, affinity: remembered };
    }
    const hit = candidates.splice(idx, 1)[0];
    candidates.unshift(hit);
    return { candidates, affinity: remembered };
}

/** Forget everything (a test helper; never called by the router). */
function reset() {
    affinities.clear();
}

/** A read-only view (the observatory / a test). */
function snapshot() {
    const out = [];
    for (const [key, e] of affinities) {
        out.push({ key, provider: e.provider, model: e.model, at: e.at });
    }
    return out;
}

module.exports = {
    TTL_MS,
    MAX_ENTRIES,
    conversationKey,
    get,
    set,
    prefer,
    reset,
    snapshot,
};
