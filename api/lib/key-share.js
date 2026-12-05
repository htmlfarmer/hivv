'use strict';

// api/lib/key-share.js — "2% of my daily tokens to the hive".
//
// THE PROMISE
// ───────────
// A PERSONAL key is the OWNER's: only their own requests may spend it. That
// is the K2 law (lib/router.js keyCandidates). This module adds ONE thing on
// top, and it is opt-in per key:
//
//     share_pct = 2   →  the hive may spend up to 2% of the owner's OWN
//                         measured daily token spend on this key.
//
// So a private key stays private — and the hive still gets a slice, which is
// what makes the owner a contributor rather than a consumer.
//
// THE LAW
// ───────
//   S1  A SHARE IS A CEILING, NOT A HOLE. The hive's spend may never exceed
//       min( share_pct% of the owner's OWN measured daily tokens,
//            share_max_tokens_per_day ) — an absolute ceiling the owner sets
//       so a busy day can never turn 2% into a runaway.
//   S2  "2% OF NOTHING" IS NOTHING. Until the owner has actually spent tokens
//       on the key today, the allowance is 0. A share is a percentage OF A
//       MEASUREMENT — never a flat grant.
//   S3  THE OWNER NEVER COUNTS AGAINST THE SHARE. The owner's own traffic is
//       unbounded by it; only the HIVE's traffic is bounded.
//   S4  A RESTART SHRINKS THE ALLOWANCE, NEVER GROWS IT. The window is
//       in-process, so a restart forgets the owner's spend and the share
//       falls back to 0 until the owner speaks again. That is the safe
//       direction by construction.
//   S5  OWNERSHIP IS NEVER RELAXED BY THE SHARE. The share opens the key to
//       the hive; it never lets a caller's key answer as somebody else's.
//
// Pure module: no DB, no clock beyond Date.now(), no throws into a request.

const keyDonation = require('./key-donation');

// ── the ownership predicate ───────────────────────────────────────────────
// ONE definition, used by the router's selection AND by this module. They
// used to disagree: the router read `k.key.principal`, which the AIKey
// constructor never populated — so a visitor- or node-bound key (exactly what
// `hivv add --personal` makes from a bee) was classified as a donation and
// spent HIVE-WIDE. The binding is now loaded (providers.js AIKey.principal).

/** The owner of a key, or null when the key has no owner (a donation). */
/**
 * MAY THIS CALLER SPEND THIS KEY?
 *
 * The ACCESS SCOPE is the key's own policy, and it is a HARD filter — the
 * model pin may be relaxed (K1), the ACCESS may never be.
 *
 *   owner  only the verified owner
 *   hive   the owner, plus the whole hive — bounded by the share ceiling
 *   list   the owner, plus EXACTLY the principals named in share_to
 *
 * An unknown scope is the OWNER's scope: a typo must never widen a key to
 * the hive.
 */
function maySpend(key, userId = null, scopes = null) {
    const kk = (key && key.key) ? key.key : (key || {});
    const scope = String(kk.accessScope || 'owner').trim().toLowerCase();
    const owner = isOwnerCaller(key, userId, scopes);
    if (owner) {
        return { allowed: true, reason: 'owner', via: null };
    }
    if (scope === 'hive') {
        // The HIVE may use it — but only while the share's ceiling has room.
        // The share is a CEILING, not a grant.
        const allowance = shareAllowance(key, { userId, scopes });
        if (allowance.allowed && allowance.reason === 'share_ok') {
            return { allowed: true, reason: 'share', via: 'hive' };
        }
        return { allowed: false, reason: allowance.reason, via: null };
    }
    if (scope === 'list') {
        const named = String(kk.shareTo || '').split(',')
            .map((x) => x.trim()).filter(Boolean);
        const mine = (scopes || []).map(String);
        for (const want of named) {
            if (mine.includes(want)) {
                return { allowed: true, reason: 'granted', via: want };
            }
        }
        return { allowed: false, reason: 'not_granted', via: null };
    }
    // owner (and anything unknown): the owner's alone.
    return { allowed: false, reason: 'not_owner', via: null };
}

/** The principals a key's list scope names — for display and for the CLI. */
function grantees(key) {
    const kk = (key && key.key) ? key.key : (key || {});
    const scope = String(kk.accessScope || 'owner').trim().toLowerCase();
    if (scope === 'hive') { return ['hive:*']; }
    if (scope !== 'list') { return []; }
    return String(kk.shareTo || '').split(',').map((x) => x.trim()).filter(Boolean);
}

function ownerBinding(key) {
    if (!key) {return null;}
    const kk = key.key || key;
    const principal = kk.principal || null;
    const userId = kk.userId != null ? kk.userId : null;
    if (!principal && userId == null) {return null;}
    return { principal, userId };
}

/**
 * Is the key bound to somebody? (A donation is bound to nobody.)
 * @returns {{principal: string|null, userId: number|null}|null}
 */
function isOwned(key) {
    return ownerBinding(key);
}

/**
 * Is THIS caller the owner of the key?
 * @param key       an AIKey (or {key: AIKey})
 * @param userId    the caller's user id (Bearer users.api_key or a session)
 * @param scopes    the caller's VERIFIED scopes ('user:5', 'node:abc', …)
 */
function isOwnerCaller(key, userId = null, scopes = null) {
    const binding = ownerBinding(key);
    if (!binding) {return false;}
    if (binding.userId != null && userId != null && String(binding.userId) === String(userId)) {
        return true;
    }
    if (binding.principal) {
        const list = Array.isArray(scopes) ? scopes : (scopes ? [scopes] : []);
        const mine = list.map(String);
        // A key may name SEVERAL owners, comma-separated: 'user:5,node:abc'
        // means the browser session AND the bee AND the API key of the same
        // person can all reach it. One column, one comma — and a key that is
        // reachable from every surface of ONE identity, without being
        // reachable from anyone else's.
        for (const p of String(binding.principal).split(',')) {
            const trimmed = p.trim();
            if (trimmed && mine.includes(trimmed)) {return true;}
        }
    }
    return false;
}

/**
 * May a NON-owner (the hive) spend this key right now?
 *
 * @returns {{allowed: boolean, reason: string, isOwner: boolean,
 *            ownerTokens: number, sharedTokens: number,
 *            ratioCap: number, cap: number, allowedShared: number}}
 *   `reason` is one of:
 *     'donated'              — the key belongs to nobody; not our business here
 *     'owner'                — this caller IS the owner; the share is irrelevant
 *     'no_share'             — share_pct is 0; the hive never touches it
 *     'share_no_owner_spend' — 2% of nothing is nothing (S2)
 *     'share_ok'             — the hive may spend, up to `allowedShared` more
 *     'share_exhausted'      — the ceiling is reached
 */
function shareAllowance(key, { userId = null, scopes = null } = {}) {
    const kk = (key && key.key) ? key.key : (key || {});
    const binding = ownerBinding(key);
    const owner = isOwnerCaller(key, userId, scopes);

    if (!binding) {
        return { allowed: true, reason: 'donated', isOwner: false,
            ownerTokens: 0, sharedTokens: 0, ratioCap: null, cap: null, allowedShared: null };
    }
    if (owner) {
        return { allowed: true, reason: 'owner', isOwner: true,
            ownerTokens: 0, sharedTokens: 0, ratioCap: null, cap: null, allowedShared: null };
    }

    const sharePct = Number.isFinite(kk.sharePct) ? kk.sharePct : 0;
    if (sharePct <= 0) {
        return { allowed: false, reason: 'no_share', isOwner: false,
            ownerTokens: 0, sharedTokens: 0, ratioCap: 0, cap: 0, allowedShared: 0 };
    }

    const w = keyDonation.keyWindowOf(kk.id);
    const ownerTokens = w ? (w.ownerDayTokens || 0) : 0;
    const sharedTokens = w ? (w.sharedDayTokens || 0) : 0;

    // S1 — the ratio is a ceiling, and the absolute ceiling can only lower it.
    const ratioCap = Math.ceil((ownerTokens * sharePct) / 100);
    const absCap = Number.isFinite(kk.shareMaxTokensPerDay) ? kk.shareMaxTokensPerDay : null;
    const cap = absCap == null ? ratioCap : Math.min(ratioCap, absCap);

    if (cap <= 0) {
        // S2 — nothing measured yet means nothing shared yet.
        return { allowed: false, reason: 'share_no_owner_spend', isOwner: false,
            ownerTokens, sharedTokens, ratioCap, cap: 0, allowedShared: 0 };
    }
    if (sharedTokens >= cap) {
        return { allowed: false, reason: 'share_exhausted', isOwner: false,
            ownerTokens, sharedTokens, ratioCap, cap, allowedShared: 0 };
    }
    return { allowed: true, reason: 'share_ok', isOwner: false,
        ownerTokens, sharedTokens, ratioCap, cap, allowedShared: cap - sharedTokens };
}

/**
 * Record the spend of one finished request against the right bucket.
 * @param keyId    the key's id
 * @param tokens   the tokens the provider reported
 * @param isOwner  was this the OWNER's own traffic? (false = the hive's)
 */
function noteSpend(keyId, tokens, { isOwner = true } = {}) {
    keyDonation.noteKeyTokens(keyId, tokens, { shared: !isOwner });
}

/** The share state of a key, for the CLI / the observatory / a test. */
function shareSnapshot(key) {
    const kk = (key && key.key) ? key.key : (key || {});
    const w = keyDonation.keyWindowOf(kk.id);
    return {
        share_pct: Number.isFinite(kk.sharePct) ? kk.sharePct : 0,
        share_max_tokens_per_day: Number.isFinite(kk.shareMaxTokensPerDay) ? kk.shareMaxTokensPerDay : null,
        owner_tokens_today: w ? (w.ownerDayTokens || 0) : 0,
        shared_tokens_today: w ? (w.sharedDayTokens || 0) : 0,
        tokens_today: w ? (w.dayTokens || 0) : 0,
    };
}

module.exports = {
    maySpend,
    grantees,
    ownerBinding,
    isOwned,
    isOwnerCaller,
    shareAllowance,
    noteSpend,
    shareSnapshot,
};
