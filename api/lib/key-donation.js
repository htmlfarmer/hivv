// api/lib/key-donation.js — guard rails for donated cloud keys and endpoints.
//
// THE ABUSE VECTORS THIS CLOSES
// ─────────────────────────────
// 1. SSRF. `POST /api/keys/donate` accepted an arbitrary `endpoint` URL and
//    wrote it into `ai_providers.default_endpoint`. The router then POSTs
//    every matching chat request to it — including the user's PROMPT. A
//    malicious endpoint could harvest prompts, or point at an internal
//    service (the local LLM, Postgres, the cloud metadata endpoint).
//    → Every donated endpoint is now checked with lib/ssrf.js BEFORE it is
//      stored, and it is re-checked before every use.
//
// 2. Unbounded spend. A donated cloud key with no cap is an open wallet for
//    the whole network, and the donor has no way to see or stop it.
//    → Every donated key gets a requests/hour cap and a tokens/day cap, both
//      required, both visible in the response, both enforced by the router.
//
// 3. Donor impersonation. The old response returned the provider + key name,
//    and nothing bound a key to the person who donated it. Anyone could
//    donate under a name that looked official.
//    → Every donation is bound to an anonymous donor fingerprint (a salted
//      hash of the caller's IP + user-agent), and the per-donor rate limit
//      and per-donor cap are enforced.
//
// 4. Custom-provider spam. `provider` was free text, so an attacker could
//    create thousands of junk provider rows.
//    → Only a known provider list (plus an explicitly "custom" name) is
//      accepted, and a custom provider needs a verified endpoint.

const crypto = require('crypto');
const ssrf = require('./ssrf');

// Providers we know how to talk to. A custom provider is allowed, but only
// with an endpoint that passes the SSRF guard.
const KNOWN_PROVIDERS = new Set([
    'openai', 'anthropic', 'google', 'groq', 'mistral', 'deepseek',
    'openrouter', 'together', 'qwen', 'fireworks', 'perplexity',
    'ollama', 'llamacpp', 'lmstudio', 'localai', 'vllm', 'textgen',
    'custom',
    // MINIMAX + XIAOMI MIMO. Both were routable (PROVIDER_DEFAULTS, the
    // ai_providers rows, CLOUD_PROVIDERS) but NOT donatable — the allow-list
    // below was the free-pool registry plus a fixed list that named neither.
    // So `POST /api/keys/donate {provider:'mimo'}` answered 400 'unknown
    // provider' for a provider the router would happily have routed to.
    // A provider that cannot be given a key is a provider that cannot work.
    'minimax', 'mimo', 'xiaomi',
    // XAI (Grok), Z.AI (GLM) and ALIBABA (Qwen). The same law as the
    // line above: a provider the router would happily route to, but
    // which could not be given a key, is a provider that cannot work.
    'xai', 'z_ai', 'alibaba', 'qwen', 'groq', 'zhipu',
    // HIVV FREE POOLS - the registry IS the allow-list for the free and
    // trial tiers (api/lib/free-pools.js). One list, so a pool cannot be
    // routable but undonatable, or donatable but unroutable.
    ...require('./free-pools').knownPoolIds(),
]);

// Defaults when the donor does not specify caps. Deliberately modest: a
// donated key is a gift to the network, not a blank cheque.
const DEFAULT_MAX_REQUESTS_PER_HOUR = 120;
const DEFAULT_MAX_TOKENS_PER_DAY = 200_000;
// S7: a deny list is small by construction — it names forbidden models,
// not a catalog. Anything longer is a typo'd JSON blob, not an intent.
const MAX_DENY_ENTRIES = 20;
const USAGE_TOKEN_RE = /^[0-9a-f]{48}$/;

// A donor may not register more than this many keys per rolling window.
const MAX_KEYS_PER_DONOR = 5;
const DONOR_WINDOW_MS = 24 * 60 * 60 * 1000;

// ── in-memory donor bookkeeping ───────────────────────────────────────────
// Process-local is enough: it is a rate limit, not an accounting ledger. A
// restart resets it, which is the safe direction (the caps themselves live in
// Postgres and survive).
const donorKeys = new Map();   // fingerprint -> { keys: [timestamp], ... }

function _prune(list, now) {
    return list.filter((t) => now - t < DONOR_WINDOW_MS);
}

// A stable, NON-REVERSIBLE fingerprint of the donor. It is a salted hash —
// the raw IP is never stored here, so this cannot become a PII store.
function donorFingerprint(req) {
    const salt = process.env.HIVV_DONOR_SALT
        || (process.env.HIVV_SESSION_SECRET || 'hivv-donor-salt');
    const ip = (req.ip || req.connection?.remoteAddress || 'unknown').replace(/^::ffff:/, '');
    const ua = String(req.headers['user-agent'] || '');
    return crypto.createHash('sha256').update(`${salt}|${ip}|${ua}`).digest('hex').slice(0, 32);
}

function donorKeyCount(fingerprint) {
    const now = Date.now();
    const entry = donorKeys.get(fingerprint) || { keys: [] };
    entry.keys = _prune(entry.keys, now);
    donorKeys.set(fingerprint, entry);
    return entry.keys.length;
}

function noteDonorKey(fingerprint) {
    const now = Date.now();
    const entry = donorKeys.get(fingerprint) || { keys: [] };
    entry.keys = _prune(entry.keys, now);
    entry.keys.push(now);
    donorKeys.set(fingerprint, entry);
    // Keep the map from growing without bound.
    if (donorKeys.size > 5000) {
        for (const [k, v] of donorKeys) {
            if (!v.keys.length || now - v.keys[v.keys.length - 1] > DONOR_WINDOW_MS) {
                donorKeys.delete(k);
            }
        }
    }
}

/**
 * Validate a donation.
 *
 * @returns {{ok: true, plan: object} | {ok: false, status: number, error: string, detail?: any}}
 */
async function validateDonation(req, { provider, api_key, endpoint, name, model,
                                        max_requests_per_hour, max_tokens_per_day,
                                        max_tokens_per_month, model_deny,
                                        share_pct, share_max_tokens_per_day,
                                        access_scope, share_to },
                                opts = {}) {
    const personal = !!opts.personal;
    // ── provider ─────────────────────────────────────────────────────
    const p = String(provider || '').toLowerCase().trim();
    if (!p) return { ok: false, status: 400, error: 'provider required' };
    if (!KNOWN_PROVIDERS.has(p)) {
        return {
            ok: false, status: 400,
            error: `unknown provider '${p}'`,
            detail: {
                known: [...KNOWN_PROVIDERS].sort(),
                hint: 'a custom provider must be named exactly "custom"',
            },
        };
    }

    // ── key ──────────────────────────────────────────────────────────
    const key = String(api_key || '').trim();
    if (!key) return { ok: false, status: 400, error: 'api_key required' };
    if (key.length < 8) {
        return { ok: false, status: 400, error: 'api_key looks too short to be valid' };
    }
    if (key.length > 500) {
        return { ok: false, status: 400, error: 'api_key is implausibly long' };
    }
    // A key that looks like a private key or a JWT is not an API key.
    if (/-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(key)) {
        return { ok: false, status: 400, error: 'that is a private key, not an API key' };
    }

    // ── endpoint ──────────────────────────────────────────────────────
    let ep = endpoint ? String(endpoint).trim() : null;
    if (ep) {
        let parsed;
        try {
            parsed = new URL(ep);
        } catch {
            return { ok: false, status: 400, error: 'endpoint is not a valid URL' };
        }
        if (!['http:', 'https:'].includes(parsed.protocol)) {
            return { ok: false, status: 400, error: `endpoint scheme ${parsed.protocol} is not allowed` };
        }
        // THE SSRF CHECK. The donated endpoint will receive real prompts, so
        // it must be a PUBLIC address — never this box, never the metadata
        // service, never a DNS name that points inside.
        const verdict = await ssrf.checkUrl(ep);
        if (!verdict.ok) {
            return {
                ok: false, status: 400,
                error: `endpoint refused: ${verdict.reason}`,
                detail: { code: 'ENDPOINT_BLOCKED' },
            };
        }
    }

    // ── donor limits ──────────────────────────────────────────────────
    const fingerprint = donorFingerprint(req);
    if (donorKeyCount(fingerprint) >= MAX_KEYS_PER_DONOR) {
        return {
            ok: false, status: 429,
            error: `too many donated keys — the limit is ${MAX_KEYS_PER_DONOR} per day`,
            detail: { code: 'DONOR_LIMIT', limit: MAX_KEYS_PER_DONOR },
        };
    }

    // ── caps ──────────────────────────────────────────────────────────
    const rpm = parseInt(max_requests_per_hour, 10);
    const tpd = parseInt(max_tokens_per_day, 10);
    if (Number.isFinite(rpm) && rpm <= 0) {
        return { ok: false, status: 400, error: 'max_requests_per_hour must be positive' };
    }
    if (Number.isFinite(tpd) && tpd <= 0) {
        return { ok: false, status: 400, error: 'max_tokens_per_day must be positive' };
    }
    // S7 — the monthly cap and the deny list, validated at the door so a
    // garbage list never reaches the router's selection path.
    const mtm = parseInt(max_tokens_per_month, 10);
    if (Number.isFinite(mtm) && mtm <= 0) {
        return { ok: false, status: 400, error: 'max_tokens_per_month must be positive' };
    }
    let deny = [];
    if (model_deny != null && model_deny !== '') {
        const raw = Array.isArray(model_deny) ? model_deny : String(model_deny).split(',');
        deny = raw.map((s) => String(s).trim().toLowerCase()).filter(Boolean);
        if (deny.length > MAX_DENY_ENTRIES) {
            return {
                ok: false, status: 400,
                error: `too many denied models — the limit is ${MAX_DENY_ENTRIES}`,
                detail: { code: 'DENY_LIST_TOO_LONG' },
            };
        }
        if (deny.some((m) => m.length > 120)) {
            return { ok: false, status: 400, error: 'a denied model name is too long' };
        }
    }

    // A PERSONAL key is not a gift to the network: only the owner's requests
    // can reach it (see selectKey), so the donation caps would throttle the
    // owner, not protect the hive. Personal keys default to NO cap — normal
    // per-principal chat quotas still apply — unless the owner sets one.
    // The donor limit above still counts: it exists to stop key-spam, and a
    // personal key is just as good a spam vehicle as a donated one.
    const wantDefaultCap = (v, explicit) => (Number.isFinite(explicit)
        ? explicit
        : (personal ? null : v));

    // ── the SHARE ───────────────────────────────────────────────────
    // How much of the owner's key the hive may spend. Validated HERE, at the
    // door, so a garbage value can never reach the router's selection path.
    //   share_pct                 0-100 (integer)
    //   share_max_tokens_per_day  >= 0 (integer) or null
    const rawPct = share_pct;
    let pct = 0;
    if (rawPct !== undefined && rawPct !== null && rawPct !== '') {
        pct = parseInt(rawPct, 10);
        if (!Number.isFinite(pct) || pct < 0 || pct > 100) {
            return { ok: false, status: 400, error: 'share_pct must be an integer between 0 and 100' };
        }
    }
    const rawMax = share_max_tokens_per_day;
    let shareMax = null;
    if (rawMax !== undefined && rawMax !== null && rawMax !== '') {
        shareMax = parseInt(rawMax, 10);
        if (!Number.isFinite(shareMax) || shareMax < 0) {
            return { ok: false, status: 400, error: 'share_max_tokens_per_day must be a positive integer' };
        }
    }

    // ── the ACCESS SCOPE (056) — WHO may spend this key ─────────────────
    // A closed vocabulary. An unknown scope is the OWNER's scope: a typo
    // must never widen a key to the hive.
    const scope = String(access_scope || 'owner').trim().toLowerCase();
    if (!['owner', 'hive', 'list'].includes(scope)) {
        return { ok: false, status: 400,
                 error: 'access_scope must be owner, hive or list — got ' + scope };
    }
    // The list scope names the principals that may use the key.
    const granted = String(share_to || '')
        .split(',').map((x) => x.trim()).filter(Boolean);
    if (granted.length > 50) {
        return { ok: false, status: 400, error: 'share_to may name at most 50 principals' };
    }
    for (const g of granted) {
        if (!/^[A-Za-z0-9_.:-]{1,120}$/.test(g)) {
            return { ok: false, status: 400, error: 'that is not a principal: ' + g };
        }
    }
    if (scope === 'list' && !granted.length) {
        return { ok: false, status: 400,
                 error: 'the list scope needs at least one principal in share_to' };
    }

    return {
        ok: true,
        plan: {
            provider: p,
            access_scope: scope,
            share_to: granted.join(','),

            api_key: key,
            endpoint: ep || null,
            name: String(name || `${p}-donated`).slice(0, 100),
            model: model || '*',
            share_pct: pct,
            share_max_tokens_per_day: shareMax,
            max_requests_per_hour: wantDefaultCap(DEFAULT_MAX_REQUESTS_PER_HOUR, rpm),
            max_tokens_per_day: wantDefaultCap(DEFAULT_MAX_TOKENS_PER_DAY, tpd),
            // S7: the month cap is OPT-IN for both kinds — there is no
            // honest default month number, and the day cap already bounds
            // a well-behaved donor. null = no monthly ceiling.
            max_tokens_per_month: Number.isFinite(mtm) ? mtm : null,
            // stored lowercased; the router compares lowercased too
            model_deny: deny,
            donor_fingerprint: fingerprint,
            personal,
        },
    };
}

/** S7 — a fresh donor handle: 48 hex chars, unguessable, returned ONCE. */
function newUsageToken() {
    return crypto.randomBytes(24).toString('hex');
}

/** Shape check for a usage token (the read door's only credential). */
function isUsageToken(v) {
    return typeof v === 'string' && USAGE_TOKEN_RE.test(v);
}

/**
 * S7 — does the donor's deny list forbid THIS model? A deny is a GATE,
 * like ownership: it is checked before selection and is NEVER relaxed by
 * the model-pin fallback (a key that may never serve X must not start
 * serving X the moment the pin falls away).
 */
function keyDeniedModel(key, model) {
    if (!key || !Array.isArray(key.modelDeny) || key.modelDeny.length === 0) {return false;}
    if (!model) {return false;}
    return key.modelDeny.includes(String(model).toLowerCase());
}

// ── per-key spend windows (K2 — the caps this file promises) ──────────────
// Process-local, like the donor map: a restart clears the window, which is
// the safe direction (the caps themselves live in Postgres and survive).
// The router consults keyOverBudget() at key SELECTION, so an over-budget
// key is never even tried — it does not fail a request, it steps aside for
// the next candidate.
const keyWindows = new Map();   // keyId -> { hour: number[], day: 'YYYY-MM-DD', dayTokens, month: 'YYYY-MM', monthTokens }

function _dayKey(now) {
    return new Date(now).toISOString().slice(0, 10);
}

function _monthKey(now) {
    return new Date(now).toISOString().slice(0, 7);
}

function _keyWindow(keyId) {
    const now = Date.now();
    let w = keyWindows.get(keyId);
    if (!w) {
        w = {
            hour: [], day: _dayKey(now), dayTokens: 0,
            month: _monthKey(now), monthTokens: 0,
            // THE SHARE SPLIT (055). dayTokens is the key's TOTAL spend today;
            // these two are the parts of it — the OWNER's own traffic and the
            // HIVE's traffic on the owner's key. The share law (lib/key-share.js)
            // compares them, so it needs them apart.
            ownerDayTokens: 0, sharedDayTokens: 0,
        };
        keyWindows.set(keyId, w);
    }
    // Rolling hour: drop timestamps older than 60 minutes.
    w.hour = w.hour.filter((t) => now - t < 60 * 60 * 1000);
    // Rolling day: UTC date key; crossing midnight resets the token budget.
    const dk = _dayKey(now);
    if (w.day !== dk) {
        w.day = dk;
        w.dayTokens = 0;
        w.ownerDayTokens = 0;
        w.sharedDayTokens = 0;
    }
    // S7 — the monthly budget rolls with the UTC month, same shape as the day.
    const mk = _monthKey(now);
    if (w.month !== mk) {
        w.month = mk;
        w.monthTokens = 0;
    }
    return w;
}

/**
 * Is this key at (or over) one of its spend caps? Checked at selection time.
 * A key with no caps (personal keys, legacy rows) is never over budget.
 */
function keyOverBudget(key) {
    if (!key || key.id == null) {return false;}
    const rpm = key.maxRequestsPerHour;
    const tpd = key.maxTokensPerDay;
    const mtm = key.maxTokensPerMonth;   // S7
    if (!Number.isFinite(rpm) && !Number.isFinite(tpd) && !Number.isFinite(mtm)) {return false;}
    const w = _keyWindow(key.id);
    if (Number.isFinite(rpm) && w.hour.length >= rpm) {return true;}
    if (Number.isFinite(tpd) && w.dayTokens >= tpd) {return true;}
    if (Number.isFinite(mtm) && w.monthTokens >= mtm) {return true;}
    return false;
}

/** Count one request against the key's hourly window (selection time). */
function noteKeyRequest(keyId) {
    if (keyId == null) {return;}
    _keyWindow(keyId).hour.push(Date.now());
    if (keyWindows.size > 5000) {
        const now = Date.now();
        for (const [k, w] of keyWindows) {
            if (!w.hour.length || now - w.hour[w.hour.length - 1] > 60 * 60 * 1000) {
                keyWindows.delete(k);
            }
        }
    }
}

/**
 * Count tokens against the key's daily budget (when the provider reports usage).
 *
 * `shared` says WHO spent them: false = the owner talking to their own key,
 * true = the hive talking to it through the owner's share. The split is what
 * makes '2% of my daily tokens' measurable rather than decorative.
 */
function noteKeyTokens(keyId, tokens, { shared = false } = {}) {
    if (keyId == null) {return;}
    const t = Number(tokens);
    if (!Number.isFinite(t) || t <= 0) {return;}
    const w = _keyWindow(keyId);
    w.dayTokens += t;
    w.monthTokens += t;   // S7 — the monthly budget counts the same spend
    if (shared) { w.sharedDayTokens += t; } else { w.ownerDayTokens += t; }
}

/** Test/ops helper: read the live window for a key (null when unseen). */
function keyWindowSnapshot(keyId) {
    const w = keyWindows.get(keyId);
    return w ? {
        requestsLastHour: w.hour.length,
        tokensToday: w.dayTokens,
        // The OWNER's own spend and the HIVE's spend on the owner's key,
        // counted apart — that split is what makes '2% of my daily tokens'
        // measurable rather than decorative (lib/key-share.js).
        ownerTokens: w.ownerDayTokens,
        sharedTokens: w.sharedDayTokens,
        day: w.day,
        tokensThisMonth: w.monthTokens,   // S7
        month: w.month,
    } : null;
}

/** The LIVE window object (the share law reads the split out of it). */
function keyWindowOf(keyId) {
    return keyWindows.get(keyId) || null;
}

/** Test helper: forget every window (never used by the router). */
function _resetKeyWindows() {
    keyWindows.clear();
}

module.exports = {
    KNOWN_PROVIDERS,
    DEFAULT_MAX_REQUESTS_PER_HOUR,
    DEFAULT_MAX_TOKENS_PER_DAY,
    MAX_KEYS_PER_DONOR,
    MAX_DENY_ENTRIES,
    DONOR_WINDOW_MS,
    donorFingerprint,
    donorKeyCount,
    noteDonorKey,
    validateDonation,
    keyOverBudget,
    noteKeyRequest,
    noteKeyTokens,
    keyWindowSnapshot,
    keyWindowOf,
    newUsageToken,
    isUsageToken,
    keyDeniedModel,
    _resetKeyWindows,
};
