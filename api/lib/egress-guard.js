// api/lib/egress-guard.js — THE privacy boundary for HIVV_PRIVATE=1.
//
// THE PROMISE (HIVV_PRIVATE_PLAN.md R1)
// ─────────────────────────────────────
// In private (company) mode, NOTHING leaves this machine except to hosts
// the operator allowlisted: loopback, RFC1918 ranges, and HIVV_EGRESS_ALLOW.
// Every other outbound attempt throws EgressBlockedError and lands in
// $HIVV_DATA_DIR/logs/egress-blocked.log — locally, because in private mode
// "locally" is the only place logs may go.
//
// HOW (monkey-patch, first require in server.js — before any module that
// could open a socket):
//   http.request / http.get / https.request / https.get  — the classics
//   global fetch                                          — undici
//   net.Socket.prototype.connect                         — anything lower
//   dns.lookup / dns.resolve*                            — name → IP check
//
// WHY PATCH AND NOT TRUST MODULES: P5 makes well-behaved modules quiet;
// this makes misbehaving ones impossible. A private install must not rely
// on each of ~45 mounted routes and a dozen schedulers being "well behaved"
// (TODO F3). This is the belt; P5 is the braces; P8 (OS firewall) is the
// vault door — monkey-patching cannot see native addons or grandchildren
// that open sockets themselves. That gap is DOCUMENTED, not pretended away.
//
// LAWS:
//   * fail-CLOSED: unresolvable host → BLOCKED (unknown is not trusted).
//   * loopback + RFC1918 always allowed — the company's own vLLM box and
//     databases live there; an allowlist that blocked 127.0.0.1 would break
//     the gateway's own health probes.
//   * never throws into unrelated code paths: only OUTBOUND calls raise.
//   * the guard is inert unless HIVV_PRIVATE=1 — hosted behavior byte-
//     identical (install()/patch() no-op).
//   * idempotent: install() twice patches once.

'use strict';

const net = require('net');
const dns = require('dns');
const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');

// The PRISTINE resolver, captured before any patching. checkHost() must
// resolve through THIS — calling the patched dns.lookup from inside the
// guard would recurse (guard → lookup → guard → … → RangeError swallowed
// as a rejection; found by the egress test's 2.4s stack-overflow timing).
// Stored ON the dns module so a re-require after install() still finds the
// real one instead of capturing our own patch as "original".
const origDnsLookup = dns.__hivv_origLookup || dns.lookup.bind(dns);
dns.__hivv_origLookup = origDnsLookup;

// dns.lookup is CALLBACK-ONLY — calling it promise-style throws
// ERR_INVALID_ARG_TYPE ("callback must be of type function"), which is
// exactly how the first egress test run failed six cases at once.
function origLookupAll(host) {
    return new Promise((resolve, reject) => {
        try {
            origDnsLookup(host, { all: true }, (err, addrs) => {
                if (err) reject(err); else resolve(addrs);
            });
        } catch (err) { reject(err); }
    });
}

let installed = false;
let allowExtra = new Set();          // guard.allow(host) — used by P6 provider add
let logStream = null;
let blockCount = 0;

class EgressBlockedError extends Error {
    constructor(host, reason) {
        super(`egress blocked: ${host} (${reason}) — not in HIVV_EGRESS_ALLOW or $HIVV_DATA_DIR/privacy.json`);
        this.name = 'EgressBlockedError';
        this.host = host;
        this.reason = reason;
    }
}

function isPrivateMode() {
    const v = process.env.HIVV_PRIVATE;
    if (v !== undefined && v !== '' && ['1', 'true', 'yes', 'on'].includes(String(v).toLowerCase())) {
        return true;
    }
    // BOTH contracts arm the guard (HIVV_PRIVATE_PLAN.md D9): session B's
    // installer sets HIVV_EDITION=company without HIVV_PRIVATE — a guard
    // keyed to only the TODO's variable would be inert on B's installs.
    return String(process.env.HIVV_EDITION || '').trim().toLowerCase() === 'company';
}

/** RFC1918 + loopback + link-local + IPv6 ULA — the company's own space. */
function isPrivateIp(ip) {
    if (!ip) return false;
    const v = String(ip).replace(/^\[|\]$/g, '');
    if (v === '::1' || v === '127.0.0.1' || v === '::ffff:127.0.0.1') return true;
    if (v.startsWith('fe80:') || v.startsWith('fc') || v.startsWith('fd')) return true; // v6 link-local + ULA
    // 0.0.0.0/8 ("this network", RFC 1122) and :: (v6 unspecified) are NOT
    // egress — packets to them never leave the host, and as a CONNECT target
    // 0.0.0.0 means localhost. They matter because Node resolves a BIND host
    // through this same dns.lookup: server.listen(0, '0.0.0.0') was being
    // refused as an outbound connection to 0.0.0.0, so a private gateway with
    // HIVV_BIND=0.0.0.0 — the Docker image, and any --bind install — logged
    // "running on 0.0.0.0:3011" and then served NOTHING, with no error. A
    // guard that blocks the socket it is supposed to protect is worse than no
    // guard: it fails silently and the operator sees a healthy-looking start.
    // Found by building the company image (2026-12-05); the workaround was
    // HIVV_EGRESS_ALLOW=0.0.0.0, which is a config crutch for a wrong answer.
    if (v === '::') return true;
    const m = v.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
    if (!m) return false;
    const [a, b] = [Number(m[1]), Number(m[2])];
    if (a === 0) return true;                                   // 0.0.0.0/8 — never routed off-host
    if (a === 10) return true;                                  // 10.0.0.0/8
    if (a === 172 && b >= 16 && b <= 31) return true;           // 172.16.0.0/12
    if (a === 192 && b === 168) return true;                    // 192.168.0.0/16
    if (a === 169 && b === 254) return true;                    // link-local
    if (a === 127) return true;                                 // 127.0.0.0/8 (any octet)
    return false;
}

function allowlistSet() {
    const out = new Set(allowExtra);
    // ONE parser for the admin allowlist (A0.11): private-mode.egressAllowlist()
    // reads HIVV_EGRESS_ALLOW AND $HIVV_DATA_DIR/privacy.json — the file
    // PRIVACY.md documents. The guard used to parse the env var itself, so a
    // privacy.json host passed the policy layer (privacy-mode.resolve() read
    // the file) and then THREW here — a config that half-worked. private-mode
    // opens no sockets (fs/path/os only), so requiring it from the FIRST
    // require in server.js cannot break the install ordering, and it holds no
    // module state — every call reads the current env/file fresh, so a revoke
    // lands at this boundary immediately.
    for (const h of require('./private-mode').egressAllowlist()) out.add(h);
    return out;
}

/** Host-level check (no DNS): exact or wildcard-suffix match. */
function hostAllowed(host) {
    const h = String(host || '').toLowerCase().replace(/^\[|\]$/g, '');
    if (!h) return false;
    if (h === 'localhost') return true;
    const set = allowlistSet();
    if (set.has(h)) return true;
    for (const entry of set) {
        if (entry.startsWith('*.') && h.endsWith(entry.slice(1))) return true;
    }
    if (net.isIP(h)) return isPrivateIp(h); // an allowlisted literal IP
    return false;
}

function logBlocked(host, reason) {
    blockCount += 1;
    try {
        const dir = process.env.HIVV_DATA_DIR;
        if (!dir) return;                                   // nothing to write to — count only
        const logDir = path.join(dir, 'logs');
        if (!logStream) {
            fs.mkdirSync(logDir, { recursive: true, mode: 0o700 });
            logStream = fs.createWriteStream(path.join(logDir, 'egress-blocked.log'), { flags: 'a', mode: 0o600 });
        }
        logStream.write(`${new Date().toISOString()} ${host} ${reason}\n`);
    } catch (_e) {
        // The log must never break a request. blockCount still exposes it.
    }
}

/**
 * The single decision point. Synchronous when the target is an IP or a
 * known host; asynchronous (DNS) when a name must resolve — callers get a
 * thrown EgressBlockedError either way (async paths return a rejected
 * promise).
 *
 * @param {string} host hostname or IP
 * @returns {true|Promise<true>} allowed
 * @throws {EgressBlockedError} blocked
 */
function checkHost(host) {
    if (!isPrivateMode()) return true;                       // inert when not private
    const h = String(host || '').toLowerCase().replace(/^\[|\]$/g, '');
    if (!h) throw new EgressBlockedError('', 'empty-host');
    if (hostAllowed(h)) return true;
    if (net.isIP(h)) {
        if (isPrivateIp(h)) return true;                     // RFC1918 literal — the company LAN
        logBlocked(h, 'ip-not-allowlisted');
        throw new EgressBlockedError(h, 'ip-not-allowlisted');
    }
    // A name we don't know: resolve first (fail-CLOSED on DNS failure).
    // Through origLookupAll — never the patched dns.lookup (see capture note).
    return origLookupAll(h).then(
        (addrs) => {
            if (!addrs || addrs.length === 0) {
                logBlocked(h, 'dns-empty');
                throw new EgressBlockedError(h, 'dns-empty');
            }
            for (const a of addrs) {
                if (isPrivateIp(a.address)) return true;     // resolves into the LAN
            }
            logBlocked(h, 'dns-not-allowlisted');
            throw new EgressBlockedError(h, 'dns-not-allowlisted');
        },
        (err) => {
            logBlocked(h, `dns-failed:${err.code || err.message}`);
            throw new EgressBlockedError(h, `dns-failed:${err.code || err.message}`);
        }
    );
}

// ── the patches ────────────────────────────────────────────────────────────

function hostFromOptions(options, defaultPort) {
    // https.request(url) | http.request(options) | http.request(url, …)
    if (typeof options === 'string') {
        try { return new URL(options).hostname; } catch (_e) { return null; }
    }
    if (options instanceof URL) return options.hostname;
    if (options && typeof options === 'object') {
        if (options.hostname) return options.hostname;
        if (options.host) return String(options.host).split(':')[0];
        if (options.socketPath) return null;                 // unix socket — local by definition
    }
    return null;
}

function patchModule(mod) {
    const origRequest = mod.request;
    const origGet = mod.get;

    function guardedRequest(...args) {
        if (!isPrivateMode()) return origRequest.apply(mod, args);
        const host = hostFromOptions(args[0]);
        if (host === null) return origRequest.apply(mod, args); // unix socket / unparseable → local
        // NEVER throw synchronously: callers do `const req = http.request(…);
        // req.on('error', …)` — a sync throw escapes BEFORE .on('error') is
        // attached and becomes an uncaught exception (gateway crash). Node
        // itself never fails http.request synchronously for network reasons;
        // a block must behave like a refused connection: async 'error'.
        let verdict;
        try {
            verdict = checkHost(host);
        } catch (err) {
            verdict = Promise.reject(err);
        }
        if (verdict === true) return origRequest.apply(mod, args);

        // Async verdict (DNS pending): hand back a request-shaped stub that
        // behaves like a refused connection — error event, no socket ever
        // opened. If the verdict unexpectedly ALLOWS, the real request is
        // issued from the same args (a slow DNS inside the guard must not
        // break an allowlisted host).
        //
        // HANDLERS ATTACH SYNCHRONOUSLY. Attaching inside setImmediate left
        // a rejected promise unhandled across a macro-task boundary —
        // PromiseRejectionHandledWarning in tests, and an UNCAUGHT
        // UNHANDLED REJECTION (gateway crash) under Node's default
        // --unhandled-rejections=throw. Only the EFFECT is deferred, so the
        // caller's .on('error') listener exists before we emit.
        const { EventEmitter } = require('events');
        const stub = new EventEmitter();
        stub.end = (...a) => { stub.__ended = true; if (stub.__real) stub.__real.end(...a); return stub; };
        stub.write = () => true;
        stub.setTimeout = () => stub;
        stub.abort = () => stub;
        stub.destroy = () => stub;
        stub.headersSent = false;
        verdict.then(
            () => {
                setImmediate(() => {
                    try {
                        const real = origRequest.apply(mod, args);
                        // re-emit real response/error to whoever held the stub
                        real.on('response', (res) => stub.emit('response', res));
                        real.on('error', (err) => stub.emit('error', err));
                        const origEnd = real.end.bind(real);
                        real.end = (...a) => { origEnd(...a); return real; };
                        // callers already called stub.end() — replay it once
                        if (stub.__ended) real.end();
                        stub.__real = real;
                    } catch (e) { stub.emit('error', e); }
                });
            },
            (err) => { setImmediate(() => stub.emit('error', err)); }
        );
        return stub;
    }

    mod.request = guardedRequest;
    mod.get = function (...args) {
        if (!isPrivateMode()) return origGet.apply(mod, args);
        const req = guardedRequest(...args);
        // http.get === request + end(); real ClientRequests end() here,
        // stubs no-op until their verdict resolves (then replay __ended).
        if (req && typeof req.end === 'function') req.end();
        return req;
    };
}

function patchFetch() {
    if (typeof globalThis.fetch !== 'function') return;
    const origFetch = globalThis.fetch;
    globalThis.fetch = function (input, init) {
        if (!isPrivateMode()) return origFetch.call(this, input, init);
        let host = null;
        try {
            const u = typeof input === 'string' ? new URL(input)
                : (input && input.url) ? new URL(input.url) : null;
            host = u ? u.hostname : null;
        } catch (_e) { host = null; }
        if (host === null) return origFetch.call(this, input, init);
        // fetch NEVER throws synchronously (except for a malformed URL) —
        // a block must be a rejected promise, or callers' try/await misses it.
        let verdict;
        try {
            verdict = checkHost(host);
        } catch (err) {
            return Promise.reject(err);
        }
        if (verdict === true) return origFetch.call(this, input, init);
        return verdict.then(() => origFetch.call(this, input, init));
        // (verdict only rejects — checkHost never resolves a blocked host)
    };
}

function patchSocket() {
    const origConnect = net.Socket.prototype.connect;
    net.Socket.prototype.connect = function (...args) {
        if (!isPrivateMode()) return origConnect.apply(this, args);
        // connect(options[, listener]) | connect(port[, host][, listener])
        // AND the normalized form net.createConnection produces:
        // connect([{port, host}, cb]) — args[0] is an ARRAY here. Reading
        // .host off that array gave undefined → default 127.0.0.1 → the
        // block never fired (found live: net.connect(443,'1.1.1.1')
        // CONNECTED). Unwrap first, then parse.
        let host = null;
        let port = null;
        let a0 = args[0];
        if (Array.isArray(a0)) a0 = a0[0];
        if (a0 && typeof a0 === 'object') {
            host = a0.host || a0.hostname || null;
            port = a0.port;
            if (a0.path) return origConnect.apply(this, args); // unix socket
        } else if (typeof a0 === 'number') {
            port = a0;
            host = typeof args[1] === 'string' ? args[1] : null;
        }
        if (!host) host = '127.0.0.1';                       // connect() default IS loopback
        // NEVER throw synchronously (same law as http.request): callers do
        // `net.connect(…).on('error', …)` — a sync throw escapes before the
        // listener attaches. A block must look like a failed connect.
        let verdict;
        try {
            verdict = checkHost(String(host));
        } catch (err) {
            verdict = Promise.reject(err);
        }
        if (verdict === true) return origConnect.apply(this, args);
        // Async block: fail the socket the way a refused connect does, so
        // callers' error paths run instead of hanging. Handlers attach
        // SYNCHRONOUSLY (no unhandled-rejection window — same law as
        // guardedRequest); only the emit is deferred so .on('error') is
        // attached by the caller before it fires.
        const sock = this;
        verdict.then(
            () => { setImmediate(() => { try { origConnect.apply(sock, args); } catch (e) { sock.emit('error', e); } }); },
            (err) => { setImmediate(() => sock.emit('error', err)); }
        );
        return this;
    };
}

function patchDns() {
    for (const fn of ['lookup', 'resolve', 'resolve4', 'resolve6', 'resolveTxt', 'resolveMx']) {
        if (typeof dns[fn] !== 'function') continue;
        const orig = dns[fn];
        dns[fn] = function (hostname, ...rest) {
            if (!isPrivateMode()) return orig.call(dns, hostname, ...rest);
            // Two caller styles: dns.lookup(host, cb) — the CALLBACK must
            // fire with the block (returning a rejected promise the caller
            // never sees is an unhandled rejection + a hung lookup), and
            // promise-style callers who read our return value.
            const cb = typeof rest[rest.length - 1] === 'function' ? rest[rest.length - 1] : null;
            const fail = (err) => {
                if (cb) { setImmediate(() => cb(err)); return undefined; }
                return Promise.reject(err);
            };
            try {
                const verdict = checkHost(String(hostname));
                if (verdict === true) return orig.call(dns, hostname, ...rest);
                return verdict.then(
                    () => orig.call(dns, hostname, ...rest),
                    (err) => fail(err)
                );
            } catch (err) {
                return fail(err);
            }
        };
    }
}

// ── install ────────────────────────────────────────────────────────────────

/**
 * Idempotent. Safe to call before ANY other require — and inert (no
 * patches at all) unless HIVV_PRIVATE=1, so hosted installs pay nothing.
 */
function install() {
    if (installed) return true;
    if (!isPrivateMode()) return false;                      // hosted: never patch
    installed = true;
    patchModule(http, 'http:');
    patchModule(https, 'https:');
    patchFetch();
    patchSocket();
    patchDns();
    return true;
}

/** P6: add a host to the live allowlist (e.g. when a provider is added). */
function allow(host) {
    const h = String(host || '').trim().toLowerCase();
    if (h) allowExtra.add(h);
    return allowExtra;
}

/** Test/ops introspection — never leaks the log path's contents. */
function stats() {
    return { installed, private: isPrivateMode(), blocked: blockCount, allowed_extra: [...allowExtra] };
}

/** Test seam: reset module-level state (never used by the gateway). */
function _resetForTests() {
    installed = false;
    allowExtra = new Set();
    blockCount = 0;
    if (logStream) { try { logStream.end(); } catch (_e) { /* already closed */ } logStream = null; }
}

module.exports = {
    EgressBlockedError,
    install,
    allow,
    checkHost,
    hostAllowed,
    isPrivateIp,
    stats,
    _resetForTests,
};
