// api/lib/dial.js — WHICH ADDRESS do we dial for this bee?
//
// WHY THIS EXISTS (found 2026-12-09, "why does hivv stats show 0 for khoji?")
// ───────────────────────────────────────────────────────────────────────────
// `getAllEndpoints()` built every peer URL as `http://<lan_ip>:<port>/...`.
// khoji advertises lan_ip 192.168.1.217 — which answers *No route to host*
// from the hub — while its TAILSCALE address 100.86.132.95 answers all three
// llama.cpp ports in 5-29ms. The hub therefore had a registered, online bee
// with 3 models that it could never once reach: 185 attempts, 183 failures,
// `last_served_at` null, and `hivv stats` printing a structural 0 under REQS
// and TOKENS. The bee was invisible because nobody ever dialled the address
// that works.
//
// THE LAW — identical to the CLI's `_dial_ip()` (public_html/hivv-cli.py):
//
//   1. THE VPN WINS ONLY WHEN BOTH ENDS HAVE ONE. A peer's 100.x is
//      unroutable if OUR tunnel is down, so preferring it unconditionally
//      would break every direct path on a box that never installed tailscale.
//   2. OTHERWISE THE LAN (then the registered ip) — byte-identical to the
//      behaviour before this file existed, so a hive with no VPN changes
//      not at all.
//   3. WHEN BOTH EXIST, TAILSCALE PICKS THE BEST PATH ITSELF — over the LAN
//      when that is faster — so preferring the tunnel never costs a
//      same-subnet bee its directness.
//
// ZERO CONFIGURATION. Nothing here is a setting: the addresses come from what
// the bee already advertises in register + heartbeat, and "do I have a
// tunnel?" is read off the local interfaces. Installing hivv on a box with no
// tailscale must behave exactly as it did before, and adding tailscale later
// must light up reachability with no edit anywhere. Both are true by
// construction — see `ourVpnIp()`.
//
// The reverse direction (tunnel up but LAN is the reachable one) is handled
// by the CALLER retrying `dialUrls()` in order — this module only says which
// to try first.

'use strict';

const os = require('os');

// Tailscale runs over CGNAT 100.64.0.0/10 (RFC 6598). Kept in ONE place so
// the router's privacy factor and this module can never disagree about
// whether a 100.x path is private — they already disagreed once: the router's
// `_isPrivateAddress()` did NOT know about 100.64/10, so a tunnelled peer
// would have been scored as a PUBLIC address.
const VPN_NET = [100, 64, 0, 0];
const VPN_BITS = 10;

/** Is `addr` inside 100.64.0.0/10 — a Tailscale/CGNAT address? */
function isVpnAddr(addr) {
    const parts = String(addr || '').split('.');
    if (parts.length !== 4) return false;
    const o = parts.map((p) => Number(p));
    if (o.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false;
    const shift = 32 - VPN_BITS;
    const mask = (0xffffffff << shift) >>> 0;
    const a = ((o[0] << 24) | (o[1] << 16) | (o[2] << 8) | o[3]) >>> 0;
    const b = ((VPN_NET[0] << 24) | (VPN_NET[1] << 16) | (VPN_NET[2] << 8) | VPN_NET[3]) >>> 0;
    return (a & mask) === (b & mask);
}

// Cached: this is read on EVERY endpoint build (every request), so it must
// not fork or walk interfaces unboundedly. Failures cache too — the common
// case is a box with no tunnel at all and that must cost nothing.
const CACHE_TTL_MS = 60 * 1000;
let _vpnCache = { at: 0, ip: '' };

/**
 * THIS box's Tailscale IPv4, or "" when there is none.
 *
 * Read from the local interface table — no subprocess, no dependency on the
 * `tailscale` binary being on PATH (it is not, under pm2). A logged-out
 * tunnel has no address on the interface, so it reads as "" and the caller
 * falls back to the LAN: exactly the "with or without tailscale" contract.
 */
function ourVpnIp(now = Date.now()) {
    if (now - _vpnCache.at < CACHE_TTL_MS) return _vpnCache.ip;
    let ip = '';
    try {
        const ifaces = os.networkInterfaces();
        // Prefer the interface tailscale actually owns, then accept any
        // address in CGNAT space (macOS names it utun*, Linux tailscale0).
        const fallback = [];
        for (const [name, list] of Object.entries(ifaces)) {
            for (const i of (list || [])) {
                if (i.family !== 'IPv4' && i.family !== 4) continue;
                if (!isVpnAddr(i.address)) continue;
                if (/^tailscale/i.test(name)) { ip = i.address; break; }
                fallback.push(i.address);
            }
            if (ip) break;
        }
        if (!ip && fallback.length) ip = fallback[0];
    } catch (_e) {
        ip = '';   // never let address discovery break a request
    }
    _vpnCache = { at: now, ip };
    return ip;
}

/** Test seam: forget the cached interface scan. */
function _resetCache() {
    _vpnCache = { at: 0, ip: '' };
}

/**
 * The address to dial for `node` — VPN first when both ends have one, else
 * LAN, else the registered ip. "" when the node gives us nothing to dial.
 *
 * `haveVpn` is injectable so a test (and a caller that already knows) can
 * state the local tunnel's presence without touching the interface cache.
 */
function dialHost(node, { haveVpn } = {}) {
    if (!node) return '';
    const mine = haveVpn !== undefined ? haveVpn : !!ourVpnIp();
    const vpn = String(node.tailscale_ip || '').trim();
    if (vpn && mine) return vpn;
    return String(node.lan_ip || node.ip || '').trim();
}

/**
 * Every address worth trying for `node`, PRIMARY FIRST.
 *
 * The caller retries these in order when a dial fails at the CONNECTION
 * level (refused / no route / DNS) — an HTTP answer means the address was
 * right and there is nothing for a second address to fix.
 *
 * Always at least one entry (possibly [""]), so a caller can iterate blindly.
 * The tunnel is only offered when both ends have one, so a hive with no
 * tailscale gets exactly one candidate and pays nothing for this.
 */
function dialUrls(node, { haveVpn } = {}) {
    const primary = dialHost(node, { haveVpn });
    const out = [];
    if (primary) out.push(primary);
    const mine = haveVpn !== undefined ? haveVpn : !!ourVpnIp();
    if (mine && node) {
        const vpn = String(node.tailscale_ip || '').trim();
        const lan = String(node.lan_ip || node.ip || '').trim();
        // The OTHER one, when it exists and is not already the primary.
        const alt = primary === vpn ? lan : vpn;
        if (alt && alt !== primary) out.push(alt);
    }
    return out.length ? out : [''];
}

/**
 * The CHAT url for a server url — one function, because three places used
 * to disagree about it, and the disagreement cost a live defect (found
 * 2026-12-10: every OpenCode request through the dial shim 404'd).
 *
 * `HIVV_LOCAL_ENDPOINTS` is a list of SERVER urls. The router's
 * constructor seeded them verbatim, discovery rewrote them to chat urls,
 * and BOTH then coexisted in `localEndpoints` — so `/api/route/dial`,
 * whose consumers pass `t.url` VERBATIM, could hand the shim
 * `http://localhost:8090/v1/models`. A chat POST there is llama.cpp's
 * *File Not Found*.
 *
 *   http://h:8090/v1/models  → http://h:8090/v1/chat/completions
 *   http://h:8090/models     → http://h:8090/chat/completions
 *   http://h:8090/v1         → http://h:8090/v1/chat/completions
 *   http://h:8090            → http://h:8090/v1/chat/completions
 *   .../v1/chat/completions  → unchanged, byte for byte
 *
 * A path we do not recognise is returned AS IT IS (an ollama
 * `/api/tags` is never invented into a chat url) — `isChatUrl()` is
 * what callers use to refuse it. The query string is preserved:
 * `?delegated=1` is how HIVV_LOCAL_ENDPOINTS marks a delegate.
 */
function normalizeChatUrl(url) {
    if (typeof url !== 'string') return url;
    const raw = url.trim();
    if (!raw) return raw;
    let u;
    try { u = new URL(raw); } catch (_e) { return raw; }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return raw;
    const path = (u.pathname || '/').replace(/\/+$/, '');   // trailing slashes off
    let chat;
    if (path === '' || path === '/v1') {
        chat = '/v1/chat/completions';
    } else if (path.endsWith('/models')) {
        chat = path.slice(0, -'models'.length) + 'chat/completions';
    } else {
        return raw;                       // not a models probe url — leave it alone
    }
    return u.origin + chat + u.search;
}

/**
 * Can this url ANSWER a chat POST? The dial door refuses a candidate that
 * cannot, rather than forwarding a guaranteed 404 to the client.
 */
function isChatUrl(url) {
    if (typeof url !== 'string' || !url) return false;
    try {
        const u = new URL(url);
        if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
        return (u.pathname || '').replace(/\/+$/, '').endsWith('/chat/completions');
    } catch (_e) {
        return false;
    }
}

// ── CONTEXT FAST-REJECT (the 15-minute 35k-prompt retest) ───────────────────
//
// A ~35k-token prompt through the dial shim took ~15 MINUTES end-to-end:
// every small-ctx candidate was DIALLED and timed out before the hub — which
// TRIMS and answered in ~2.2s — was finally reached. Multi-hop rotation
// (a1abfd9) works, but nothing on the ladder could fast-reject a prompt it
// provably cannot hold. The estimate ALREADY rides this door (`prompt_est`,
// the shim's len(raw)//4 of the whole body — tools schemas included), so the
// ladder can know BEFORE dialling.
//
// THE RULE: skip a direct candidate when `prompt_est > ctx * 0.8` — the 20%
// is the room the chat template, the system preamble and the answer itself
// still need after the prompt (the OpenCode payload measured 3474
// prompt_tokens for a trivial ask).
//
// THREE LAWS, all fail-safe:
//   · ctx === 0 is UNKNOWN, never SMALL: an unknown candidate is KEPT.
//     Skipping every unknown would empty the ladder — and "skip everything"
//     is how a fast-reject turns into an outage.
//   · with NO fallback to answer with (hasFallback !== true), an all-skipped
//     ladder returns the ORIGINAL list: never hand back zero candidates.
//   · the caller decides what "fallback" means; at the dial door the hub
//     candidate is appended UNCONDITIONALLY, so all-directs-skipped → hub
//     alone is CORRECT (the hub trims — proven 200 in ~2.2s).
//
// Returns { kept, skipped: [{ target, ctx }] } — skipped is for the log line
// and the summary count, never silent.
function skipOversized(targets, promptEst, ctxOf, opts = {}) {
    const est = Number(promptEst) || 0;
    if (!(est > 0) || !Array.isArray(targets) || !targets.length) {
        return { kept: targets, skipped: [] };
    }
    const kept = [];
    const skipped = [];
    for (const t of targets) {
        let ctx = 0;
        try { ctx = Number(ctxOf(t)) || 0; } catch (_e) { ctx = 0; }
        if (ctx > 0 && est > ctx * 0.8) skipped.push({ target: t, ctx });
        else kept.push(t);
    }
    if (!kept.length && skipped.length && opts.hasFallback !== true) {
        return { kept: targets, skipped: [] };   // never an empty ladder
    }
    return { kept, skipped };
}

module.exports = {
    isVpnAddr, ourVpnIp, dialHost, dialUrls, normalizeChatUrl, isChatUrl,
    skipOversized, _resetCache, VPN_BITS,
};
