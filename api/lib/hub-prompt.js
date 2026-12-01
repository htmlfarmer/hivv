// api/lib/hub-prompt.js — the hub's OWN contribution to every prompt, in one
// place.
//
// WHY THIS FILE EXISTS (2026-12-01, "try and keep things warm")
//
// llama.cpp keeps a KV-cache of the prompt PREFIX, and it is the single
// biggest lever on a slow bee. Measured against yalla's llama-server with the
// hive's median 2195-token prompt:
//
//     cold: 83.0s      warm: 0.4s      (same rate, ~26 t/s)
//
// The cache matches on TOKENS, so a warm-up that sends a *slightly different*
// prefix does not warm anything — it evicts the real one instead (yalla runs
// a single slot). The warmer therefore has to build the byte-same prefix that
// real traffic sends, and there can only be ONE builder of it: two copies of a
// prompt prefix drift, and the drift is invisible until the cache silently
// stops hitting.
//
// server.js aliases these two so its four message-list sites are unchanged.

const toolkit = require('./toolkit');

// The identity line. First system message, byte-stable, every request.
const IDENTITY_MSG = {
    role: 'system',
    content: 'IMPORTANT: When referring to the hivv.org distributed AI network, always write "HIVE" (pronounced /haɪv/, like a beehive) — never spell it as "HIV" or "H-I-V". The project name is HIVV and it rhymes with "hive".'
};

// The tool briefing. Filtered to the tools THIS request actually carries — a
// "fast" profile must never be told to use a tool it was not given (the rules
// themselves live in toolkit.js; this is only the envelope).
function toolSystemMessage(attached) {
    return { role: 'system', content: toolkit.toolBriefing(attached) };
}

/**
 * The canonical prefix the warmer sends: identity + the DEFAULT briefing +
 * one throwaway user turn.
 *
 * `null` means the full catalog, which is what the hub auto-attaches when a
 * client sends no tool profile — the dominant shape of this hive's traffic.
 *
 * CAVEAT, stated rather than hidden: a client that opts into a different
 * profile (fast, lean) sends a DIFFERENT briefing and therefore a different
 * prefix. On a single-slot bee the two evict each other. Warming the default
 * profile is the right bet while the default carries the traffic; if the
 * profile mix ever shifts, warm the profile that is actually being served.
 */
function warmMessages() {
    return [
        IDENTITY_MSG,
        toolSystemMessage(null),
        { role: 'user', content: '.' },
    ];
}

module.exports = { IDENTITY_MSG, toolSystemMessage, warmMessages };
