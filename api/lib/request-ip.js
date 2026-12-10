'use strict';
// api/lib/request-ip.js — the address a request ACTUALLY came from.
//
// WHY THIS EXISTS (found 2026-12-09, "maria shows a local ip from that
// OTHER network"): the heartbeat stored `req.ip` as the node's `public_ip`.
// hivv.org sits behind Cloudflare, and with `trust proxy = 'loopback'`
// Express resolves `req.ip` to the rightmost X-Forwarded-For entry added
// by its trusted peer — which is the CF EDGE box (172.71.x belongs to
// Cloudflare, not to any bee). Every roster surface was therefore showing
// the hub's own proxy as the bee's "public ip".
//
// THE LAW:
//   1. CF-Connecting-IP wins when present. Cloudflare SETS it to the real
//      client and strips a client-supplied copy on proxied requests — it
//      is the one header in the chain that cannot be forged THROUGH the
//      proxy. (scan-routes.js already keys its limiter on it.)
//   2. Otherwise `req.ip` — correct for a direct-to-origin call or a
//      LAN/local gateway, where no CF header exists.
//   3. Loopback is NEVER a public address: "" means unknown, never
//      127.0.0.1. (updateHeartbeat/registerNode treat "" as "keep the
//      previous value", so a local beat cannot blank a real address.)
//   4. Address-shaped or move to the NEXT candidate. This value is
//      rendered into pages and tables, so junk that is not an octet-
//      checked IPv4 or a colon-hex IPv6 never survives capture — and a
//      junk header must not hide the honest address behind it.

/** Is `s` a plausible IPv4 (4 octets, each 0-255)? */
function _isV4(s) {
    const p = String(s).split('.');
    return p.length === 4 && p.every(o =>
        /^\d{1,3}$/.test(o) && Number(o) <= 255);
}

/** Is `s` a plausible IPv6 (colon-hex, sane length)? */
function _isV6(s) {
    return s.includes(':') && s.length >= 2 && s.length <= 45 &&
        /^[0-9a-fA-F:]+$/.test(s);
}

function _clean(v) {
    return String(v == null ? '' : v).split(',')[0].trim().replace(/^::ffff:/, '');
}

/**
 * The caller's public address, or "" when there is none worth printing.
 *
 * Walks the candidate chain (CF-Connecting-IP → req.ip → socket) and
 * returns the FIRST address-shaped entry; loopback entries are skipped
 * outright. Never throws.
 *
 * @param {object} req — an Express request
 * @returns {string} an IP-shaped string, or ""
 */
function publicIpOf(req) {
    if (!req) return '';
    const candidates = [
        req.headers && req.headers['cf-connecting-ip'],
        req.ip,
        req.connection && req.connection.remoteAddress,
    ];
    for (const c of candidates) {
        const raw = _clean(c);
        if (!raw) continue;
        if (raw === '127.0.0.1' || raw === '::1' || raw === 'localhost') continue;
        if (_isV4(raw) || _isV6(raw)) return raw;
        // junk (markup, out-of-range octets) → try the next candidate
    }
    return '';
}

module.exports = { publicIpOf };
