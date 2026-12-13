const { AIProvider, AIKey, ProviderClient, StreamCapture } = require('./providers');
const CircuitBreaker = require('./circuit-breaker');
const keyDonation = require('./key-donation');   // K2: spend caps + donor guard-rails
const keyShare = require('./key-share');
const usageShape = require('./usage-shape');   // ONE shape for a provider usage (snake OR camel)       // THE SHARE: how much of the owner's key the hive may spend
const affinity = require('./conversation-affinity');  // ONE AI per conversation (the context stays hot)

const { PROVIDER_DEFAULTS, providerVisionOk } = require('./providers');
// THE PRIVACY CONTRACT (api/lib/privacy-mode.js) - edition + privacy mode are
// resolved in exactly one place, and the router CLAMPS every request to it.
// A caller may ask for LESS egress than the edition allows; never for more.
const privacyMode = require('./privacy-mode');
const egressPolicy = require('./egress-policy');
// HIVV FREE POOLS - the registry, the quota book, the health ledger.
const freePools = require('./free-pools');
const freeQuota = require('./free-quota');
const freeHealth = require('./free-health');

const { looksDegenerate } = require('./degenerate');
// The scoring vector: every candidate gets the same factors, a mode is a
// weight table over them. See HIVV_ROUTING_PLAN.md §7.
const routeFactors = require('./route-factors');
const evalSnapshot = require('./eval-snapshot');
const routeWisdom = require('./route-wisdom');
const matchLib = require('./match');       // HIVV-MATCH: intent → semantic factor
const hivvNet = require('./hivv-net');   // HIVV-NET graph affinity (HIVV_NET_PLAN §6)
const hivvPulse = require('./hivv-pulse'); // HIVV-PULSE predictions (HIVV_PULSE_PLAN §6) — state only, never a factor
// ONE definition of "what kind of model is this" — shared with capabilities,
// so a bee the router refuses to offer is also one that cannot CLAIM the cap.
const dialLib = require('./dial');   // WHICH ADDRESS we dial for a bee (VPN-if-both, else LAN)
const modelKind = require('./model-kind');
const trustLib = require('./trust');
const identityLib = require('./identity');
const horizonLib = require('./horizon');
const liveBus = require('./live-bus'); // the SSE broadcast behind GET /api/live/stream (public-safe fields only)
const { emitObs } = require('./obs-emit'); // K1.4: routing decisions → the canonical event store

// ── token budgeting ────────────────────────────────────────────────────────
//
// THE PROBLEM THIS SOLVES
// ───────────────────────
// The old code hardcoded `contextLimit = 14000` and `maxTokens ≤ 2048`.
// A local model with a 32k context (gemma-4-E2B) was being told it had 14k,
// and OpenCode's coding responses were being cut at 2048 output tokens —
// which produced "Response still truncated after two output token limit
// continuations" on every non-trivial edit.
//
// THE FIX
// ───────
// 1. Use the model's REAL context window (looked up from a name-based table,
//    overridable per request via `options.contextWindow`).
// 2. When the prompt is too large, TRIM old conversation messages (keep the
//    system prompt and the most recent turns) instead of shrinking max_tokens
//    to almost nothing.
// 3. Give output a generous default (4096) and let it grow with the context
//    window, so a coding response has room to breathe.
// 4. Return a clear `truncated` flag when we had to drop messages, so callers
//    can tell the user rather than silently losing context.
//
// The token estimate is the same ~4 chars/token heuristic the rest of the
// codebase uses. It is deliberately approximate: over-estimating input is the
// safe direction (we trim early rather than overflow).

// Known context windows by model-name fragment. Ordered: most specific first.
// Anything not matched falls back to DEFAULT_CONTEXT_WINDOW.
const CONTEXT_WINDOWS = [
    [/gemma[-_ ]?4/i, 32768],
    [/gemma/i, 8192],
    [/llama[-_ ]?3[._-]?\d/i, 131072],
    [/llama[-_ ]?3/i, 8192],
    [/llama/i, 4096],
    [/qwen[-_ ]?3/i, 32768],
    [/qwen/i, 8192],
    [/mistral/i, 32768],
    [/phi[-_ ]?3/i, 131072],
    [/phi/i, 8192],
    [/deepseek/i, 65536],
    [/codellama/i, 16384],
    [/gpt-oss/i, 131072],
];
const DEFAULT_CONTEXT_WINDOW = 8192;

// How much output the model should be allowed to produce, as a function of
// its context window. Coding responses (OpenCode edits, agent tool loops)
// routinely need 2-4k tokens; a reasoning model may need more.
function outputBudgetFor(contextWindow) {
    if (contextWindow >= 131072) return 8192;
    if (contextWindow >= 32768) return 4096;
    if (contextWindow >= 16384) return 3072;
    return 2048;
}

function contextWindowFor(modelName, override) {
    if (Number.isFinite(override) && override > 0) return override;
    const name = String(modelName || '');
    for (const [re, ctx] of CONTEXT_WINDOWS) {
        if (re.test(name)) return ctx;
    }
    return DEFAULT_CONTEXT_WINDOW;
}

// Rough token estimate: ~4 chars/token, with a floor so an empty prompt is 0.
// One image part costs ≈1500 tokens of BUDGET (vision models bill per tile,
// not per base64 character). Counting the raw data-URL made a single photo
// look like 100k tokens, which made _budgetTokens "truncate" the message by
// slicing its JSON — turning a valid image part into broken text.
const IMAGE_PART_CHARS = 6000; // ≈1500 tokens × 4 chars/token

function _isImagePart(p) {
    return !!p && typeof p === 'object'
        && (p.type === 'image_url' || p.type === 'image' || p.type === 'input_image');
}

// Size of a message's content in characters, WITHOUT counting image base64.
function contentChars(c) {
    if (typeof c === 'string') return c.length;
    if (Array.isArray(c)) {
        return c.reduce((sum, p) => sum + (_isImagePart(p) ? IMAGE_PART_CHARS
            : (p && typeof p === 'object' && typeof p.text === 'string' ? p.text.length
                : JSON.stringify(p ?? '').length)), 0);
    }
    return JSON.stringify(c ?? '').length;
}

// Truncate content to maxChars WITHOUT ever slicing an image part: text is
// cut first, images survive whole — a sliced base64 blob is not a smaller
// image, it is a broken request.
function sliceContent(c, maxChars) {
    if (typeof c === 'string') return c.slice(0, maxChars);
    if (!Array.isArray(c)) return JSON.stringify(c ?? '').slice(0, maxChars);
    let used = 0;
    return c.map(p => {
        if (_isImagePart(p)) return p;
        const t = p && typeof p === 'object' && typeof p.text === 'string' ? p.text : null;
        if (t === null) return p;
        const room = Math.max(0, maxChars - used);
        used += t.length;
        return room >= t.length ? p : { ...p, text: t.slice(0, room) };
    });
}

function estimateTokens(messages) {
    const chars = (messages || []).reduce(
        (sum, m) => sum + contentChars(m?.content), 0);
    return Math.ceil(chars / 4);
}

// ── CONTEXT OVERFLOW IS NOT A PROVIDER FAILURE ────────────────────────
// llama.cpp answers a prompt that is too big with a 400 and a body of
//     {"error":{"code":400,"type":"exceed_context_size_error",
//               "message":"request (18766 tokens) exceeds the
//                          available context size (16384 tokens)"}}
//
// The old code read `if (!response.ok) { … continue; }` and threw the
// body away, so EVERY provider was tried, every one failed the same
// way, and the client got "All providers unavailable" (503). That says
// "the hive is down" when the truth is "your prompt was too big" — and
// it is the single most misleading failure this router can produce,
// because the hive is perfectly healthy.
//
// Detect it so the caller can be told the truth (and so the budget
// trimmer can be trusted to have done its job).
function isContextOverflow(status, bodyText) {
    if (!bodyText) return false;
    if (!/exceed_context_size|context size|n_ctx|too many tokens|maximum context/i.test(bodyText)) {
        return false;
    }
    // A 400/413 with that text is the overflow. llama.cpp uses 400; a
    // gateway in front of it may use 413.
    return status === 400 || status === 413 || status === 422;
}

/**
 * Decide how many output tokens to allow, and whether the conversation must
 * be trimmed to fit.
 *
 * @param {Array}  messages       the conversation to send
 * @param {object} opts
 * @param {string} opts.modelName     the model being targeted
 * @param {number} [opts.requestedMax]  the client's requested max_tokens
 * @param {number} [opts.contextWindow] override the detected context window
 * @returns {{maxTokens:number, messages:Array, contextWindow:number,
 *            inputTokens:number, trimmed:boolean, dropped:number}}
 */
function _budgetTokens(messages, { modelName, requestedMax, contextWindow } = {}) {
    const msgs = Array.isArray(messages) ? messages : [];
    const ctx = contextWindowFor(modelName, contextWindow);
    // Leave 10% headroom for the model's own bookkeeping (chat template,
    // BOS/EOS, tool-call framing). Over-estimating input is the safe side.
    const usable = Math.floor(ctx * 0.9);
    const outBudget = outputBudgetFor(ctx);

    const inputTokens = estimateTokens(msgs);
    let trimmed = false;
    let dropped = 0;
    let out = msgs;

    // If the prompt plus a minimum output budget does not fit, drop the OLDEST
    // non-system messages until it does. The system prompt (persona, tool
    // definitions, identity) is never dropped — losing it breaks every tool
    // call. The most recent turns are kept so the model still has context for
    // what the user just asked.
    const MIN_OUTPUT = Math.min(1024, outBudget);
    if (inputTokens + MIN_OUTPUT > usable) {
        const system = out.filter((m) => m?.role === 'system');
        const conversation = out.filter((m) => m?.role !== 'system');
        // Keep at most the last 8 non-system messages (4 turns).
        const KEEP = 8;
        if (conversation.length > KEEP) {
            dropped = conversation.length - KEEP;
            out = [...system, ...conversation.slice(-KEEP)];
            trimmed = true;
        }
    }

    // ── A SINGLE OVERSIZED MESSAGE ──────────────────────────────────────
    // The trim above only fires when there are MORE THAN EIGHT non-system
    // messages. An agent client (OpenCode, Claude Code, …) sends ONE
    // message carrying the whole system prompt + tool definitions +
    // conversation, so `conversation.length === 1` and NOTHING was
    // trimmed — the oversized message went to the bee whole.
    //
    // The bee then answered with llama.cpp's own 400:
    //   "request (18766 tokens) exceeds the available context size
    //    (16384 tokens)"
    // and the router treated it as a generic provider failure, so every
    // provider was tried, every one failed the same way, and the client
    // got "All providers unavailable" (503) — which reads like the hive
    // being down, not like a prompt that was too big.
    //
    // So when the estimate is still over budget, TRUNCATE THE LONGEST
    // MESSAGE by characters (chars/4 tokens, so the char budget is
    // derived from the token budget). The message is kept — a truncated
    // prompt still answers; a dropped one answers nothing.
    const afterTurnTrim = estimateTokens(out);
    if (afterTurnTrim + MIN_OUTPUT > usable) {
        // Characters we may keep in the whole conversation.
        const charBudget = Math.max(2000, (usable - MIN_OUTPUT) * 4);
        let chars = 0;
        const kept = [];

        // THE SYSTEM PROMPT IS RESERVED FIRST.
        //
        // It carries the identity and the tool definitions, and the tool
        // definitions are what make a tool call possible at all — a
        // conversation without them cannot use tools, and a system
        // message trimmed away entirely breaks every tool call. So its
        // share of the budget is taken OFF THE TOP, before any
        // conversation message competes for the rest.
        //
        // The order matters: the previous version walked newest-first and
        // let a large newest message eat the whole budget, which left
        // NO room for the system prompt and silently dropped it.
        const systemMsgs = out.filter((m) => m?.role === 'system');
        const convMsgs = out.filter((m) => m?.role !== 'system');
        const sysChars = systemMsgs.reduce((sum, m) => sum + contentChars(m?.content), 0);
        // The system prompt gets at most half the budget, and at least
        // enough to carry an identity and a tool list.
        const sysBudget = Math.min(sysChars, Math.max(4000, Math.floor(charBudget / 2)));
        const convBudget = Math.max(0, charBudget - sysBudget);

        // The system messages, truncated to their reserved share.
        const keptSystem = [];
        let sysUsed = 0;
        for (const m of systemMsgs) {
            const len = contentChars(m?.content);
            const room = Math.max(0, sysBudget - sysUsed);
            if (room <= 0) { dropped += 1; continue; }
            if (len <= room) {
                keptSystem.push(m);
                sysUsed += len;
            } else {
                keptSystem.push({ ...m, content: sliceContent(m.content, room) });
                sysUsed += room;
                dropped += 1;
            }
        }

        // The conversation, newest first, each one TRUNCATED rather than
        // dropped when it does not fit whole — a truncated prompt still
        // answers, a dropped one answers nothing.
        const keptConv = [];
        let convUsed = 0;
        for (let i = convMsgs.length - 1; i >= 0; i--) {
            const m = convMsgs[i];
            const len = contentChars(m?.content);
            if (convUsed + len <= convBudget) {
                keptConv.unshift(m);
                convUsed += len;
                continue;
            }
            const room = Math.max(0, convBudget - convUsed);
            if (room > 0) {
                keptConv.unshift({ ...m, content: sliceContent(m?.content, room) });
                convUsed += Math.min(room, len);
            }
            dropped += 1;
        }

        const rebuilt = [...keptSystem, ...keptConv];
        if (rebuilt.length) {
            out = rebuilt;
            trimmed = true;
        }
    }

    const finalInput = trimmed ? estimateTokens(out) : inputTokens;
    const hardMaxOutput = Math.max(MIN_OUTPUT, usable - finalInput);

    // The client's requested max_tokens wins when it is smaller (they know
    // what they want). When it is larger we honour it up to the budget.
    let maxTokens;
    if (Number.isFinite(requestedMax) && requestedMax > 0) {
        maxTokens = Math.min(requestedMax, hardMaxOutput);
    } else {
        maxTokens = Math.min(outBudget, hardMaxOutput);
    }
    // A floor of 256 so a nearly-full context still produces *something* the
    // caller can see, rather than an empty response that looks like a crash.
    maxTokens = Math.max(256, maxTokens);

    return {
        maxTokens,
        messages: out,
        contextWindow: ctx,
        inputTokens: finalInput,
        trimmed,
        dropped,
    };
}

// Which provider names are LOCAL (a box in the room), not a cloud.
// The cloud tier needs this too, so it lives at module level rather than
// as a closure inside routeWithFailover.
function isLocalProviderName(name) {
    if (!name) {return false;}
    const lower = String(name).toLowerCase();
    const localProviders = ['local', 'local-1', 'local-2', 'mcp', 'lmstudio', 'ollama', 'llamacpp', 'localai', 'textgen', 'vllm', 'sglang', 'aphrodite', 'koboldcpp', 'oobabooga'];
    return localProviders.includes(lower) || !!PROVIDER_DEFAULTS[lower]?.isLocal;
}


/**
 * The keys this caller MAY use for a provider — filtered by ownership,
 * budget and the model pin, WITHOUT spending an hourly slot.
 *
 * MODULE LEVEL on purpose: `selectKey` is called with `.call(ctx, ...)` by
 * the key-isolation test, so it must not depend on a method existing on the
 * receiver. (That test pins the law that a private key is never selected
 * for another user — a shape change here would break a deploy.)
 *
 * (selectKey spends one slot per selection, because a selected key is an
 * attempted spend. A scorer must NOT spend: it looks at every provider to
 * rank them, and burning a slot on a provider it never uses would throttle
 * the donor's own key for nothing.)
 */
function keyCandidates(keys, preferredModel = null, userId = null, principals = null) {
    if (!keys || keys.length === 0) {return [];}

    // K2 (HIVV_PERSONAL_MODELS_PLAN.md 6): verified identity scopes for THIS
    // caller — 'user:<id>' (session/Bearer), 'visitor:<id>' (SIGNED cookie
    // only), 'node:<id>' (proven x-node-secret). A key with no owner bindings
    // (donated) answers to everyone; a bound key answers only to a matching
    // scope. The raw x-visitor-id header is spoofable and is deliberately NOT
    // a scope.
    const scopes = principals == null ? []
        : (Array.isArray(principals) ? principals : [principals]).filter(Boolean);

    // Is this key owned by somebody who is NOT the current caller?
    //
    // THE OWNERSHIP GATE — and its ONE exception: the owner's SHARE.
    //   · the OWNER (their verified scope matches) — always allowed;
    //   · the HIVE — allowed ONLY through an explicit share_pct, and only
    //     while the share's ceiling has room (lib/key-share.js);
    //   · everybody else — never.
    //
    // The predicate itself lives in key-share.js so the router and the share
    // law can never disagree about who the owner is. It used to live here
    // only, and it read `kk.principal` — a field the AIKey constructor never
    // populated — so every visitor/node-bound personal key (exactly what
    // `hivv add --personal` makes from a bee) read as 'donated' and was
    // spent HIVE-WIDE. The binding is loaded now (providers.js).
    const ownedByOther = (k) => {
        const kk = k.key;
        if (!kk.userId && !kk.principal) {return false;}   // donated / system key
        if (kk.isShared) {return false;}
        // THE ACCESS SCOPE (056) decides WHO may spend this key: owner |
        // hive (bounded by the share) | list (exactly the named principals).
        // It is a HARD filter — the model pin may be relaxed, the ACCESS may
        // never be.
        return !keyShare.maySpend(kk, userId, scopes).allowed;
    };

    // Available AND within its spend caps (key-donation.js windows).
    const usable = (k) => k.key.isAvailable() && !keyDonation.keyOverBudget(k.key);

    // S7 — the donor's deny list is a GATE, same class as ownership: the
    // fallback below relaxes the model PIN, never a deny. A key that may
    // never serve model X must not start serving X the moment the pin
    // falls away (or when the request names no model at all but the
    // provider would pick one — the pin path covers the request's model).
    const denied = (k) => keyDonation.keyDeniedModel(k.key, preferredModel);

    let candidates = keys.filter(k => {
        if (!usable(k)) {return false;}
        if (ownedByOther(k)) {return false;}
        if (denied(k)) {return false;}
        if (preferredModel && k.key.model !== '*' && k.key.model !== preferredModel) {
            return false;
        }
        return true;
    });

    if (candidates.length === 0) {
        // K1 (HIVV_PERSONAL_MODELS_PLAN.md 5 P1): the fallback may relax the
        // MODEL pin, never ownership — K2 never relaxes budget either, and
        // S7 never relaxes a deny.
        candidates = keys.filter(k => usable(k) && !ownedByOther(k) && !denied(k));
    }

    return candidates;
}

class AIRouter {
    constructor(pool) {
        this.pool = pool;
        this.providers = new Map();
        this.keysByProvider = new Map();
        // Local endpoints from env var (comma-separated), or empty if not configured
        const envLocal = process.env.HIVV_LOCAL_ENDPOINTS || process.env.LOCAL_AI_ENDPOINTS || '';
        // NORMALIZE AT THE SOURCE (found 2026-12-10 — the dial-shim 404).
        // The env var is a list of SERVER urls, but every consumer of
        // `getAllEndpoints()` (the dial door, dry-run, relay) passes
        // `t.url` VERBATIM — so a raw `http://localhost:8090/v1/models`
        // reached the shim as its endpoint and llama.cpp answered *File Not
        // Found*, while discovery registered the CORRECT chat url for the
        // same server. Both coexisted, the broken one ranked UP (a 404 was
        // reported as a fast success), and every OpenCode request 404'd.
        // Same rewrite discovery already does, applied here, plus a dedupe:
        // one server must not yield two entries — discovery dedupes against
        // this list by exact url, so normalizing HERE is what lets its
        // `find(e => e.url === ep.url)` actually match.
        const seenLocal = new Set();
        this.localEndpoints = envLocal.split(',')
            .map((url) => dialLib.normalizeChatUrl(String(url).trim()))
            .filter((url) => {
                if (!url || seenLocal.has(url)) return false;
                seenLocal.add(url);
                return true;
            })
            .map((url, i) => ({ url, name: `local-${i + 1}`, provider: 'local' }));
        this.localProviderKeys = new Map();
        this.loadBalancingStrategy = 'priority';
        this.failoverEnabled = true;
        this.maxRetries = 3;
        this.circuitBreaker = new CircuitBreaker({
            failureThreshold: 5,
            successThreshold: 2,
            timeout: 30000
        });
        // Smart Spare-Time Donation: tracks if local nodes are actually busy.
        // Default: if a node takes > 1s to respond to a micro-request, we assume the OWNER is using it.
        // In that case, we skip donating its time to hivv. If it responds in < 300ms, it's IDLE -> Donate it.
        this.spareTimeTracker = new Map();
        this.startSpareTimeMonitor();
        // Reference to orchestrator for node-based routing
        this.orchestrator = null;
        // Measured-routing + relay libs (injected by server.js; optional)
        this.perf = null;
        this.relay = null;
        // hivv OS: capability/policy gate + pluggable route modes (§2/§3)
        this.policy = null;
        this.caps = null;
        this._rankCache = { map: new Map(), at: 0 };
        this._priceMap = new Map();
        // geoIP of THIS box (geography factor) — null until detectHubLocation
        // lands, and null forever when routing.hub_location says 'off'.
        this._hubGeo = null;
        this._hubGeoAt = 0;
        // One copy of ONE table — see AIRouter.DEFAULT_ROUTE_CFG. The
        // quality_weights are cloned so loadConfig()'s merge can never mutate
        // the shared default out from under another instance (or a test).
        this._routeCfg = { ...AIRouter.DEFAULT_ROUTE_CFG,
                           quality_weights: { ...AIRouter.DEFAULT_ROUTE_CFG.quality_weights } };
        // pair-key -> last time the failover loop actually TRIED it. Ephemeral
        // routing state: it deliberately does not ride the node record, because
        // "when we last attempted you" is about this process, not about the bee.
        this._lastAttempt = new Map();
    }

    setOrchestrator(orch) {
        this.orchestrator = orch;
    }

    setPerf(perfLib) { this.perf = perfLib; }
    setRelay(relayLib) {
        this.relay = relayLib;
        // B3: apply any gateway_config.relay quotas loaded before the relay attached
        if (this._relayCfg && relayLib?.setConfig) {relayLib.setConfig(this._relayCfg);}
    }
    setPolicy(policyLib) { this.policy = policyLib; }
    setCapabilities(capsLib) { this.caps = capsLib; }

    // Map an endpoint URL hostname to a registered node (for receipts + perf).
    //
    // `tailscale_ip` MUST be in this list: since lib/dial.js the URL we build
    // can carry the bee's 100.x address, and a miss here does not degrade —
    // it misattributes. `_routeLabel()` falls through to the raw host, so the
    // perf row, the provenance row and the credit for the answer would all be
    // keyed on "100.86.132.95" instead of "khoji", and `hivv stats` would go
    // back to printing 0 for a bee that just answered.
    _nodeByHost(host) {
        if (!this.orchestrator) return null;
        for (const n of this.orchestrator.nodes.values()) {
            if (n.name === host || n.node_id === host || n.ip === host ||
                n.lan_ip === host || n.public_ip === host ||
                n.tailscale_ip === host) return n;
        }
        return null;
    }

    static _prettyModel(m) {
        m = String(m || 'local');
        if (m.includes('/')) m = m.replace(/\/+$/, '').split('/').pop();
        return m.replace(/\.(gguf|bin|safetensors)$/i, '').slice(0, 40);
    }

    _routeLabel(local) {
        try {
            const host = new URL(local.url).hostname;
            const node = this._nodeByHost(host);
            return node ? (node.name || node.node_id) : host;
        } catch { return local.name || 'local'; }
    }

    async initialize() {
        await this.loadProviders();
        await this.loadKeys();
        await this.loadConfig();
        // Geography factor: where IS this hub. Fire-and-forget — a 4s geoIP
        // timeout must never hold the boot, and the factor simply stays NEUTRAL
        // until it lands (or forever, if the box is offline / 'off' is set).
        this.detectHubLocation().catch(() => {});
        await this.discoverLocalEndpoints();
    }

    async loadProviders() {
        if (!this.pool) return;
        try {
            const result = await this.pool.query('SELECT * FROM ai_providers WHERE is_active = TRUE');
            this.providers.clear();
            for (const row of result.rows) {
                this.providers.set(row.name, new AIProvider(row));
                this._priceMap.set(row.name, {
                    in: parseFloat(row.cost_in_per_mtok) || 0,
                    out: parseFloat(row.cost_out_per_mtok) || 0,
                });
            }
        } catch (err) {
            console.error('Failed to load providers:', err.message);
        }
    }

    // ---- hivv OS helpers (§2 route modes / §3 gate) ---------------------
    _isLocalUrl(url) {
        try {
            const h = new URL(url).hostname;
            return h === 'localhost' || h === '127.0.0.1' || h === '[::1]' || h === '::1';
        } catch { return false; }
    }

    // COMPANY SPACE: loopback + RFC1918 + Tailscale. This is the widest a
    // company_private route may ever reach - everything else is a peer bee or
    // a cloud provider, both OUTSIDE the company's own machines.
    _isCompanyUrl(url) {
        try {
            const h = new URL(url).hostname.replace(/^\[|\]$/g, '');
            if (h === 'localhost') return true;
            return egressPolicy.isCompanyAddress(h);
        } catch { return false; }
    }

    // MESH TARGET (C0.6): a private_mesh route may touch this box, company
    // space, and the HIVV_ALLOWED_PEERS allowlist — and nothing else. Relay,
    // free pools, cloud and external APIs are all outside the company, so they
    // are out of scope by construction (mesh.allows has them false).
    _isMeshTarget(t) {
        if (this._isCompanyUrl(t.url)) return true;
        let p = null;
        try { p = privacyMode.current(); } catch (_e) { p = null; }
        if (!p || p.failed || !p.mesh) return false;
        try {
            const h = new URL(t.url).hostname.replace(/^\[|\]$/g, '').toLowerCase();
            if (p.mesh.peers.has(h)) return true;
        } catch (_e) { /* unparseable URL is simply not a peer */ }
        // the node:<id> form matches a registered bee by its id, not its address
        const id = String((t && t.nodeId) || '').toLowerCase();
        if (id) {
            for (const peer of p.mesh.peers) {
                if (peer === 'node:' + id) return true;
            }
        }
        return false;
    }

    // THE CLAMP (privacy-mode L3): the edition's ceiling, applied to whatever
    // the request asked for. Returns the EFFECTIVE privacy - never widens it.
    // On a strict box a client that never heard of privacy still gets
    // company_private, so `any` can never become a cloud hand-off.
    _clampPrivacy(requested) {
        let p = null;
        try { p = privacyMode.current(); } catch (_e) { p = null; }
        // No readable policy -> keep the caller's value (the old behaviour).
        if (!p || p.failed) return requested;
        if (p.privacyMode !== 'strict') return requested;   // controlled/open: unchanged
        // STRICT: the ceiling is company_private. Anything already tighter is
        // kept - a caller may always ask for LESS egress, never more.
        const tighter = ['localhost', 'local_only', 'self'];
        if (tighter.includes(requested)) return requested === 'local_only' ? 'localhost' : requested;
        // A strict box running a private mesh reaches its OWN machines too —
        // that is the entire point of the topology — and nothing else.
        if (p.mesh && p.mesh.enabled) return 'private_mesh';
        return 'company_private';
    }

    // §2 COST signal: does this provider bust the request's max_cost budget?
    // Rough estimate: ~256 prompt + ~512 completion tokens.
    _overCostBudget(providerName, route = {}) {
        if (route == null || route.max_cost == null || route.max_cost === '') return false;
        const max = parseFloat(route.max_cost);
        if (!isFinite(max)) return false;
        const price = this._priceMap.get(providerName) || { in: 0, out: 0 };
        const est = (price.in * 256 + price.out * 512) / 1e6;
        return est > max;
    }

    async _ensureRanks() {
        if (Date.now() - this._rankCache.at < 60000 && this._rankCache.map.size) return this._rankCache.map;
        try {
            const r = await this.pool.query('SELECT node_id, bee_rank, honey FROM hivv_node_stats');
            this._rankCache = { map: new Map(r.rows.map(x => [x.node_id, x])), at: Date.now() };
        } catch {
            this._rankCache = { map: new Map(), at: Date.now() };
        }
        return this._rankCache.map;
    }

    // Can this candidate carry OpenAI tool calls? Cloud key endpoints are
    // assumed capable, and so is ANY loopback endpoint: llama.cpp and ollama
    // serve the OpenAI tools API, and env-seeded local entries carry NO model
    // field — the family regex below tested '' and rejected the FAST bee
    // (localhost:8090) on every tools=true OpenCode turn while remote bees
    // sailed through (measured 2026-12-10: 57.9s sufi cold vs 0.93s local
    // for the same request; localhost:8090 proven to answer with
    // finish_reason: tool_calls and a real calculator call). A PEER bee
    // (nodeId) must still match a known tool-capable family — hub-side truth:
    // model name is all we get from llama.cpp/ollama /v1/models.
    _toolCapable(t) {
        if (this._isLocalUrl(t.url)) return true; // local servers serve the tools API
        if (!t.nodeId) return true; // cloud/provider-key target
        return AIRouter.TOOL_CAPABLE_RE.test(String(t.model || ''));
    }

    // Warm-cache stickiness: the same principal returning within 3 minutes keeps
    // their bee. OpenCode ships a ~5k-token cold prompt on EVERY turn — hopping
    // bees re-pays prompt processing each time (15-45s observed), while a warm
    // llama.cpp prompt cache makes turn 2+ near-instant. Keyed by principal
    // (user:<id> / visitor id) from the hivv OS envelope.
    _stickySet(options, key) {
        const p = options.principal || options.userId;
        if (!p || !key) return;
        if (!this._sticky) this._sticky = new Map();
        this._sticky.set(String(p), { key, until: Date.now() + 180000 });
        if (this._sticky.size > 500) {
            for (const [k, v] of this._sticky) if (v.until < Date.now()) this._sticky.delete(k);
        }
    }

    _stickyGet(options) {
        const p = options.principal || options.userId;
        if (!p || !this._sticky) return null;
        const e = this._sticky.get(String(p));
        if (!e) return null;
        if (Date.now() > e.until) { this._sticky.delete(String(p)); return null; }
        return e.key;
    }

    // The exact stick-key format _scoreTargets compares against — the dial
    // endpoint and /api/route/report reuse it so shim-side affinity lines up.
    stickyKeyFor(t) {
        return `${this._routeLabel(t)}::${AIRouter._prettyModel(t.model || 'local')}`;
    }

    // Prefer the EXACT (node, model) pair: a bee serving two models must not
    // hand both candidates the same tps/latency (the old label-only match
    // aggregated across models, so on masjid the Qwen and the gemma were
    // scored identically). Fall back to the HOST only when we have never
    // seen this pair — an endpoint whose model name we have not measured yet
    // still gets the host's numbers. Because the map is keyed by the pair,
    // "seen but TTFT-less" correctly stays null instead of borrowing.
    //
    // A METHOD, not a closure: the failover loop needs the same lookup to
    // size a timeout, and a second copy of this would drift from the one that
    // chose the candidate.
    _statFor(stats, label, exactKey) {
        if (!stats) return null;
        const exact = stats.get(exactKey);
        if (exact) return exact;
        let out = null;
        const pfx = `${label}::`;
        for (const [k, s] of stats) {
            if (!k.startsWith(pfx)) continue;
            if (!out) { out = { ...s }; continue; }
            out.tps = Math.max(out.tps, s.tps);
            out.ptps = Math.max(out.ptps, s.ptps);
            if (s.lat > 0) out.lat = out.lat > 0 ? Math.min(out.lat, s.lat) : s.lat;
            if (s.ttfb > 0) out.ttfb = out.ttfb > 0 ? Math.min(out.ttfb, s.ttfb) : s.ttfb;
            if (s.okRate != null && (out.okRate == null || s.okRate > out.okRate)) out.okRate = s.okRate;
            if (s.timeouts) out.timeouts = (out.timeouts || 0) + s.timeouts;
            if (s.timeoutStreak) out.timeoutStreak = Math.max(out.timeoutStreak || 0, s.timeoutStreak);
            if (typeof s.cacheHit === 'number') {
                out.cacheHit = (out.cacheHit == null) ? s.cacheHit
                    : (s.cacheHit == null ? out.cacheHit : Math.min(out.cacheHit, s.cacheHit));
            }
        }
        return out;
    }

    // ── ADAPTIVE LOCAL TIMEOUT ────────────────────────────────────────────────
    // ONE hard 15s cap for every local candidate is a claim about every bee's
    // speed, and it is false. Prompt processing dominates a chat request — p50
    // on this hive is 586 prompt tokens — and a bee doing 30 t/s needs ~19s for
    // the MEDIAN request before it has produced a single word. It was aborted
    // every time, the abort was recorded as a reliability failure, and that
    // number then locked it out of routing forever (measured: yalla, 16 served
    // / 39 aborted, reliability 0.31, ranked 4th of 6, served nothing for nine
    // days — because a bee that cannot be tried cannot improve the number that
    // keeps it from being tried).
    //
    // Budget = the prompt this bee will actually PROCESS + the old 15s (which
    // is really the GENERATION budget), clamped to [base, 45s]:
    //   · warm/cold first. llama.cpp prices its work in UNCACHED tokens: the
    //     same 2195-token prompt is 2195 tokens of work cold and 2 warm, at
    //     the same ~26 t/s (measured). Pricing the whole prompt always prices
    //     the cold case — which would clamp every warm request and withhold
    //     the very turns the starvation floor exists to give.
    //   · no rate yet → the PROBE LADDER below (base at rung 0, doubling with
    //     each consecutive timeout). A slow bee must be ABLE to produce its
    //     first measurement, or the cap that starved yalla survives under a
    //     new name.
    //   · clamped at 45s — failover must stay bounded. A bee that needs a
    //     minute for this prompt is a bee that should not have this prompt;
    //     the latency factor already says so, and the loop must not hold the
    //     user hostage to prove it.
    //   · the clamp gates exploration ONLY once the rate is measured — see
    //     _starvationBoost(). Withholding a turn on a GUESS is how yalla went
    //     invisible for nine days.
    // THE OWNER'S OWN KEY — how much a caller who brought the key is
    // preferred over the crowd. It is a BONUS on top of the factor score, not
    // a factor and not a gate: the candidate had to pass every gate to be in
    // the list at all. Sized above the warm-cache bonus (+45) because a paid
    // key the caller owns is a deliberate choice, while a warm bee is a cache.
    static PERSONAL_KEY_BONUS = 60;

    static LOCAL_TIMEOUT_MAX_MS = 45000;
    static LOCAL_TIMEOUT_GEN_MS = 15000;
    // COLD FIRST FRAME — what the FIRST frame of the FIRST request this boot
    // to a pair is held to. A cold bee pays its model load (llama.cpp /
    // ollama layers to GPU: 20.7s measured on the serve, 2026-12-13 retest)
    // BEFORE the first token, and the plain 15s generation budget kills
    // exactly that load — the request dies, gets recorded as a timeout, and
    // only the retry (rung 1 of the ladder, also 30s) survives it. Granted
    // up front instead: the same 30s the ladder would buy anyway, on the
    // one attempt that legitimately needs it.
    static LOCAL_TIMEOUT_COLD_MS = 30000;

    _localTimeoutMs(options, st) {
        const base = options.timeout || 15000;
        try {
            const promptTokens = Number(options.promptEst) || 0;
            // 0 reads as "cache hit unknown" AND as "genuinely nothing cached"
            // — deliberately the same answer: price the whole prompt.
            const hit = st && Number.isFinite(Number(st.cacheHit))
                ? Math.min(1, Math.max(0, Number(st.cacheHit))) : 0;
            const uncached = Math.max(0, Math.round(promptTokens * (1 - hit)));
            // A remainder this small costs milliseconds — the base cap covers
            // it, and no measurement is needed to say so. This is what lets a
            // WARM bee take a big prompt on the normal budget.
            //
            // BUT THE BUDGET ALSO HAS TO COVER GENERATION, and returning here
            // skipped the probe ladder below entirely — so a warm-but-slow bee
            // could never grow its budget, no matter how many times it timed
            // out. Measured live (masjid, 2026-12-10): prefix cache 0.986 on a
            // ~332-token prompt leaves an uncached remainder of 5, so this
            // branch fired EVERY time and returned the flat 15000ms — while the
            // model's own average latency was 14982ms. It timed out on the cap,
            // forever, and stopped being chosen at all. The warm path still
            // skips the ptps sizing (there is nothing to prefill); it must not
            // skip consecutive-timeout recovery.
            if (uncached < 250) {
                const warmRungs = Math.max(0, Math.min(Number(st && st.timeoutStreak) || 0, 3));
                if (warmRungs === 0) return base;
                return Math.min(base * Math.pow(2, warmRungs), AIRouter.LOCAL_TIMEOUT_MAX_MS);
            }
            const ptps = st && Number(st.ptps) > 0 ? Number(st.ptps) : 0;
            if (ptps) {
                const need = Math.ceil((uncached / ptps) * 1000) + AIRouter.LOCAL_TIMEOUT_GEN_MS;
                return Math.min(Math.max(base, need), AIRouter.LOCAL_TIMEOUT_MAX_MS);
            }
            // NO PROMPT-THROUGHPUT MEASUREMENT YET.
            //
            // Guessing a speed would buy a leash on a fiction — but returning
            // the flat cap means a slow bee never gets long enough to produce
            // its FIRST measurement, so it times out forever and the cap that
            // caused this bug stays in force under a new name. Observed live
            // the day 047 shipped: yalla, a 331-token prompt, a 15000ms
            // budget, ptps still 0 — because ptps is only written on success.
            //
            // So: a bounded PROBE LADDER. k consecutive timeouts climb k rungs
            // (base → 2× → 4× …, capped at LOCAL_TIMEOUT_MAX_MS). Either the
            // bee answers — we learn its real rate and this branch is never
            // taken again — or it tops out at the cap, which is a BOUNDED
            // cost of one attempt per idle period until it does answer. Any
            // success resets the streak (see perf.record), so the ladder is
            // a probe, not a probation: it guesses nothing and forgets as
            // soon as it has learned.
            const rungs = Math.max(0, Math.min(Number(st && st.timeoutStreak) || 0, 3));
            if (rungs === 0) return base;
            return Math.min(base * Math.pow(2, rungs), AIRouter.LOCAL_TIMEOUT_MAX_MS);
        } catch (_e) { return base; }
    }

    // ── COLD FIRST FRAME ──────────────────────────────────────────────────────
    // The budget up to the FIRST upstream frame, for the first request this
    // boot to a pair. _localTimeoutMs is deliberately untouched: the ladder,
    // the prompt sizing and every warm-cache pin stay exactly as they were —
    // only the pre-first-frame deadline of a NEVER-ATTEMPTED pair grows.
    //
    // Why here and not in _localTimeoutMs: a cold load costs time between
    // "request sent" and "first frame" (the header timer and the body
    // deadline below), and NOTHING after it — once words are flowing the
    // model is loaded, so the per-chunk idle deadline keeps its normal
    // budget. And why never-attempted: after a gateway boot the perf map is
    // rehydrated from the DB, so yesterday's warm numbers cannot tell us the
    // model on the bee is loaded RIGHT NOW. _lastAttempt can — this process
    // has never put a request on this pair.
    //
    // Three laws it keeps:
    //   · only the PLAIN generation budget (15000) is extended — a caller
    //     that asked for its own tighter leash (250ms in tests, pinned
    //     calls) keeps it verbatim;
    //   · a ladder rung (30000+) already carries its own history and is
    //     returned untouched — never shrunk, never double-extended;
    //   · bounded: once per pair per boot, then _noteAttempt marks it.
    _firstFrameMs(budgetMs, pairKey) {
        try {
            if (budgetMs !== AIRouter.LOCAL_TIMEOUT_GEN_MS) return budgetMs;
            if (this._lastAttempt && this._lastAttempt.get(pairKey)) return budgetMs;
            return AIRouter.LOCAL_TIMEOUT_COLD_MS;
        } catch (_e) { return budgetMs; }
    }

    // ── STARVATION FLOOR — how long since anyone tried this pair? ────────────
    // The jitter that was supposed to keep bees warm is `Math.random() * 8` on
    // a 0-100 score. Measured across six dry-runs: the leader spanned 67.1–73.9
    // and yalla spanned 46.3–52.4 — yalla's BEST draw sat below the leader's
    // WORST, so the exploration budget could never reach it and the mid-tier
    // was structurally unreachable. Jitter keeps an UNKNOWN bee warm; it does
    // nothing for a bee whose measurements are merely poor.
    //
    // So: a pair nobody has tried recently gets a bonus that grows with the
    // silence, up to a cap. It is recorded on ATTEMPT, not on success, so a
    // candidate that fails still waits its turn again instead of monopolising
    // every request — the bonus is "you are due a go", not "you are good".
    //
    // Two gates keep it from becoming a liability:
    //   · the budget must not be CLAMPED (_localTimeoutMs). A candidate that
    //     cannot finish this prompt inside the cap gets no turn at it — that is
    //     the difference between exploring and stalling the user for 45s.
    //   · it only ever ADDS to a score. It cannot buy back a gate, and it is
    //     applied after stickiness, so a warm principal still keeps its cache.
    // Full bonus after this much silence — overridden by
    // gateway_config.routing.starvation_ramp_ms (see _routeCfg).
    //
    // This is the SHARE knob, and it is worth being precise about what it
    // controls: the floor grants a turn per TIME WINDOW, not per REQUEST. A
    // pair becomes "due" after idle/ramp x cap exceeds the gap it must climb,
    // takes one request, and starts over. So the same ramp reads as a big
    // percentage on a quiet hive and a small one on a busy one.
    //
    // Measured 2026-12-01 with cap 200 and a ~33-point gap (yalla natural ~45,
    // masjid ~78): a 4h ramp made yalla due every ~40 min, which was 25% of a
    // hive doing 6 requests/hour — but would have been 2.5% at 60/hour. 2h
    // halves that to ~20 min: ~50% while quiet, ~5% when busy.
    static STARVATION_RAMP_MS = 2 * 60 * 60 * 1000;

    // THE routing defaults, in ONE place. The constructor copies this (the
    // quality_weights cloned), gateway_config.routing overlays the copy, and
    // tests read it — so a fixture can never hardcode a value the production
    // default has moved on from. That is not hypothetical: a test helper
    // pinned starvation: 30 while the code had already shipped 120, and the
    // assertion meant to catch exactly that regression could not see the
    // real number.
    static DEFAULT_ROUTE_CFG = {
        jitter: 8,
        unknown_tps: 8,
        // MEASURED QUALITY (HIVV_QUALITY_ROUTING_PLAN D5, recommendation #2).
        // When false the eval ledger is not even read and qualityFactor
        // returns the name-tier prior — byte-identical to the router before
        // the benchmark existed. One config write, no deploy, no rollback.
        measured_quality: true,
        // TASK-SPECIFIC WISDOM (HIVV_QUALITY_ROUTING_PLAN Phase C, #3).
        // The bucket-classified Bayes term. Off means "never look" — the
        // factor then carries only tier x measured, exactly as Phase A left it.
        wisdom: true,
        // Starvation floor — TWO knobs with two separate jobs, and the first
        // version got the first one wrong.
        //
        //   starvation (the CAP) must clear the worst-case NATURAL gap.
        //   Scores are bounded 0..100 and sticky adds +45 on top, so a cap of
        //   30 — sized against the gap as it looked on 2026-12-01 morning
        //   (leader 72, starved 51) — silently stopped firing the moment the
        //   leader's prefix cache warmed and its latency fell 825ms → 233ms.
        //   Measured that evening: yalla at its FULL 30 still scored 80.1
        //   against masjid's 80.4. A floor that cannot clear the gap it was
        //   built for is not a floor. It must clear the WORST case a leader
        //   can reach — 100 (saturated score) + 45 (sticky) + 8 (jitter) =
        //   153 — with margin for those knobs to move. A cap of 120 looked
        //   generous against the 21-point gap it was tuned on and still lost
        //   to a saturated leader; 200 clears 153 with room.
        //
        //   starvation_ramp_ms is what makes a cap that big safe — and it is
        //   the SHARE knob. A pair is "due" once idle/ramp x cap exceeds the
        //   gap it must climb, takes ONE request, then starts over: a turn per
        //   TIME WINDOW, never a percentage of requests. So a NEAR-TIE rotates
        //   often (it costs nothing — it is as good as the leader) and a POOR
        //   pair rotates rarely, and the same ramp reads very differently
        //   depending on how busy the hive is (measured: 4h = 25% at 6 req/h
        //   but 2.5% at 60; 2h halves the interval to ~20 min).
        //
        //   gateway_config.routing.starvation = 0 turns it off.
        starvation: 200,
        starvation_ramp_ms: 2 * 60 * 60 * 1000,
        quality_weights: { 'gpt-4': 10, 'o1': 10, 'o3': 10, claude: 10, gemini: 9, llama: 8, qwen: 8, gemma: 7, mistral: 7, phi: 5 },
    };

    _starvationBoost(t, pairKey, options, st, cfg) {
        const cap = cfg && Number(cfg.starvation);
        if (!(cap > 0)) return 0;
        // WITHHELD only when we KNOW it cannot finish: a measured prompt rate
        // whose budget still hits the cap. Exploration that sends work to a
        // candidate which cannot complete it is not exploration, it is a
        // 45-second stall with a friendly name.
        //
        // Deliberately NOT applied when the rate is unmeasured. Withholding on
        // a guess is how yalla was invisible for nine days — and an unmeasured
        // pair is exactly the pair that needs a turn in order to BECOME
        // measured (see the probe ladder in _localTimeoutMs). The cost of
        // being wrong is one bounded attempt per idle period; the cost of
        // guessing is permanent invisibility.
        const ptpsKnown = st && Number(st.ptps) > 0;
        if (ptpsKnown && this._localTimeoutMs(options, st) >= AIRouter.LOCAL_TIMEOUT_MAX_MS) return 0;
        let at = this._lastAttempt ? this._lastAttempt.get(pairKey) : 0;
        if (!at) {
            // Never tried in THIS process. Fall back to the bee's own record:
            // last_served_at, else when it registered. A bee that has served
            // nothing since registration is the most starved thing on the
            // network — reading that as "no data → no bonus" is precisely how
            // a bee stays invisible forever (yalla: 347h up, 0 requests).
            // No node at all (a bare discovery entry, a test fixture) floors
            // at 0: provenance we cannot vouch for buys no free lunch.
            const node = this._nodeForTarget(t);
            at = (node && (node.last_served_at || node.registered_at)) || 0;
        }
        if (!at) return 0;
        const idle = Date.now() - at;
        if (!(idle > 0)) return 0;
        const ramp = (cfg && Number(cfg.starvation_ramp_ms)) || AIRouter.STARVATION_RAMP_MS;
        return cap * Math.min(1, idle / ramp);
    }

    // Called for EVERY candidate the failover loop actually tries — before the
    // fetch, so a timeout, a refusal and a success all reset the same clock.
    _noteAttempt(pairKey) {
        try {
            if (!this._lastAttempt) this._lastAttempt = new Map();
            this._lastAttempt.set(pairKey, Date.now());
            if (this._lastAttempt.size > 1000) {
                const cut = Date.now() - 24 * 3600 * 1000;
                for (const [k, v] of this._lastAttempt) if (v < cut) this._lastAttempt.delete(k);
            }
        } catch (_e) { /* accounting must never break a request */ }
    }

    // The parameter count in a model NAME, in billions. 0 = not stated.
    //
    // A FAMILY is not a size. "qwen" covers 0.5B and 72B; "gemma" covers 1B
    // and 27B. The tier table is per family, so it is a statement about the
    // family's FLAGSHIP, not about every model wearing its name.
    static _paramBillions(modelStr) {
        const s = String(modelStr || '').toLowerCase();
        // MoE ("235b-a22b"): the ACTIVE count is what runs per token.
        const moe = s.match(/a(\d+(?:\.\d+)?)b/);
        if (moe) return Number(moe[1]);
        // "e2b" (effective 2B -- Gemma 3n) beats the family number.
        const eff = s.match(/e(\d+(?:\.\d+)?)b/);
        if (eff) return Number(eff[1]);
        const m = s.match(/(\d+(?:\.\d+)?)b(?![a-z0-9])/);
        return m ? Number(m[1]) : 0;
    }

    // The tier a model of THIS SIZE can honestly hold. Only ever caps: a
    // size we cannot read leaves the family tier alone.
    //
    // Why this exists: quality carries the heaviest weight in quality mode
    // (6 of 11.3), and the family table gave "qwen" 8 - so a Qwen2.5-0.5B
    // outranked a 4.6B gemma in EVERY mode. OpenCode was served by the 0.5B
    // model while a gemma-4-E2B sat idle on the same LAN (yalla
    // 2026-11-27). A tier is a claim about capability, and a 0.5B model
    // cannot carry the claim of a 72B one.
    static _sizeCapTier(params) {
        if (!(params > 0)) return 10;   // size not stated: no cap
        if (params < 1) return 4;
        if (params < 2) return 5;
        if (params < 4) return 6;
        if (params < 8) return 7;
        if (params < 16) return 8;
        if (params < 32) return 9;
        return 10;
    }

    _qualityOf(modelStr) {
        const s = String(modelStr || '').toLowerCase();
        let best = 5;
        for (const [k, v] of Object.entries(this._routeCfg.quality_weights || {})) {
            if (s.includes(k)) best = Math.max(best, v);
        }
        // Then the size: a small model may not keep a tier that is really a
        // statement about its family's flagship.
        return Math.min(best, AIRouter._sizeCapTier(AIRouter._paramBillions(modelStr)));
    }

    // WHAT THE HIVE HAS MEASURED about this model — the eval ledger's Wilson
    // lower bound, or null when there is no evidence (HIVV_QUALITY_ROUTING_PLAN
    // A1). _qualityOf answers "how good is this family?" from a name; this
    // answers "how good has it proved to be?" from benchmark runs.
    //
    // Null is the inert case, and it is the COMMON case: an unmeasured model
    // routes exactly as it did before the benchmark existed. The kill switch
    // short-circuits before the snapshot is even touched, so flipping it off
    // is not "set the factor to neutral" — it is "never look".
    _qualityMeasured(modelStr) {
        if (!this._routeCfg || this._routeCfg.measured_quality === false) return null;
        try {
            return evalSnapshot.get(modelStr);
        } catch (_e) {
            // A snapshot problem must never take down scoring — the prior
            // alone is a complete, correct answer.
            return null;
        }
    }

    // TASK-SPECIFIC WISDOM: how has THIS pair done on THIS KIND of task?
    // Null (no bucket evidence, kill switch off, no node yet) is inert —
    // the factor keeps only tier x measured. See route-wisdom.pBucket for
    // why the '*' transport prior is deliberately NOT used to rank: it reads
    // ~1.0 for everyone and would boost history rather than inform it.
    _qualityWisdom(modelStr, nodeId, bucket) {
        if (!this._routeCfg || this._routeCfg.wisdom === false) return null;
        if (!bucket || !nodeId) return null;
        try {
            return routeWisdom.pBucket(nodeId, modelStr, bucket);
        } catch (_e) {
            return null;   // a wisdom problem must never take down scoring
        }
    }

    // Model families known to emit OpenAI tool_calls through /v1/chat/completions.
    static TOOL_CAPABLE_RE = /(gpt-|gpt-?oss|\bo[134]\b|claude|gemini|gemma|qwen|llama-?3|llama3|mistral|ministral|codestral|devstral|command-r|nemo|granite|codellama|starcoder|deepseek|phi-?[34]|glm|kimi|minicpm|aya)/i;

    // ── VISION (image attachments) ────────────────────────────────────────
    // Does THIS request carry an image? Any OpenAI/Anthropic/Responses-style
    // image part counts; a plain string content never does. Cheap: one pass
    // over part types, no base64 inspection.
    static messagesNeedVision(messages) {
        if (!Array.isArray(messages)) return false;
        return messages.some(m => {
            const c = m && m.content;
            if (!Array.isArray(c)) return false;
            return c.some(p => p && typeof p === 'object'
                && (p.type === 'image_url' || p.type === 'image' || p.type === 'input_image'));
        });
    }

    // Can this CANDIDATE receive an image request? The same law as the
    // embedder filter: a name we know is text-only must not receive the
    // image; an unknown/absent model name stays eligible (we cannot prove
    // it cannot), and _visionFilter fails open if nothing survives.
    static _visionCapable(t) {
        const m = t && t.model;
        if (!m || m === 'local' || m === 'auto') return true;   // unknown → eligible
        return modelKind.isVisionModel(m);
    }

    // Prefer vision-capable candidates; if the filter would empty the list,
    // keep the original (A3: never route a request to NOWHERE). A wrong
    // guess then fails over to the next candidate or the cloud, which is
    // recoverable — refusing to route is not.
    static _visionFilter(targets) {
        const capable = (targets || []).filter(AIRouter._visionCapable);
        if (capable.length) return capable;
        if (targets && targets.length) {
            console.log('[ROUTE] no vision-capable candidate known — routing unfiltered (fail-open)');
        }
        return targets;
    }

    // An EMBEDDING model turns text into vectors — it can never answer a chat.
    // A heartbeat advertises whatever the box actually runs, and ashy runs
    // nomic-embed-text:latest beside qwen2.5:0.5b, so a candidate built from
    // local_models could BE an embedder: the server then answers HTTP 400
    // "does not support chat" and we have spent a round-trip to learn nothing.
    // Not a candidate at all. Same families as the CLI's `_is_embed_model`
    // — two implementations, so a parity test pins the lists together
    // (api/tests/embed-model.test.js reads _EMBED_NAME_HINTS out of the CLI).
    // No chat model ships "embed" in its tag, so this cannot take an answer
    // away; a name we cannot identify stays eligible.
    // Delegates to api/lib/model-kind.js — the ONE family list, shared with
    // capabilities.js. Kept as statics so callers (and tests) read naturally.
    static EMBED_MODEL_RE = modelKind.EMBED_MODEL_RE;

    static isEmbedModel(name) {
        return modelKind.isEmbedModel(name);
    }

    // The first model on this bee that can actually CHAT — what a relay job
    // should name. Heartbeats carry `model` (`_detect_local_ai`) while some
    // fixtures use `name`, so read BOTH; and skip embedders, which can no
    // more answer a relay job than a direct one. Falls back to 'local'
    // (llama.cpp tolerates it) when nothing usable is advertised.
    static firstChatModel(models) {
        const first = modelKind.chatModels(models)[0];
        return (first && (first.model || first.name)) || 'local';
    }

    // ── target introspection (feeds the factor vector) ──────────────────────
    // The registered node behind a target. Capacity, queue and geography all
    // live on the heartbeat, not on the endpoint — so a scored candidate that
    // has no node (hub-local discovery entry, cloud key) gets NEUTRAL for them.
    _nodeForTarget(t) {
        if (!this.orchestrator) return null;
        if (t.nodeId) return this.orchestrator.nodes.get(t.nodeId) || null;
        try {
            const byHost = this._nodeByHost(new URL(t.url).hostname);
            if (byHost) return byHost;
        } catch (_e) { /* fall through */ }
        // A LOCALHOST target on the hub box is still a BEE serving traffic —
        // the hub machine is usually registered as a bee itself (its own
        // llama-server on :8080). Without this the hub's own answers were
        // attributed to nobody.
        try {
            if (this._isLocalUrl(t.url)) return this._nodeForThisBox();
        } catch (_e) { /* fall through */ }
        return null;
    }

    // The registered bee that IS this machine (its lan_ip is one of our
    // interface addresses). Used to credit hub-local answers to a bee.
    _nodeForThisBox() {
        if (!this.orchestrator) return null;
        if (this._thisBoxNode && this.orchestrator.nodes.has(this._thisBoxNode.node_id)) {
            return this.orchestrator.nodes.get(this._thisBoxNode.node_id);
        }
        let myIps = new Set();
        try {
            const ifaces = require('os').networkInterfaces();
            for (const list of Object.values(ifaces)) {
                for (const i of (list || [])) myIps.add(i.address);
            }
        } catch (_e) { return null; }
        const matches = [];
        for (const n of this.orchestrator.nodes.values()) {
            if (myIps.has(n.lan_ip) || myIps.has(n.ip)) matches.push(n);
        }
        if (!matches.length) return null;
        // Prefer the LAN address over a docker/bridge address (this box also
        // owns 172.17-21.x docker interfaces) — a bee on the LAN is the one
        // whose llama-server the hub is really talking to.
        const lan = matches.find(n => /^(192\.168\.|10\.)/.test(String(n.lan_ip || n.ip || '')));
        this._thisBoxNode = lan || matches[0];
        return this._thisBoxNode;
    }

    // ── SERVED-TRAFFIC accounting ────────────────────────────────────────
    // The hub is the only place where BOTH transports are visible, so the
    // hub counts what each bee actually served. Without this the REQS column
    // of `hivv stats` was a structural zero (the bee's agent is not in the
    // direct path and the bee never reported anything either).
    _creditAnswer(target, { tokens = 0, transport = 'direct', model = null } = {}) {
        try {
            // The caller may hand over a TARGET (a route candidate) or the bee
            // itself (the relay path already holds the node object).
            const node = (target && target.node_id && !target.url)
                ? target
                : this._nodeForTarget(target);
            if (!node || !this.orchestrator?.creditNodeAnswer) return null;
            return this.orchestrator.creditNodeAnswer(node, { tokens, transport, model });
        } catch (_e) {
            return null;   // accounting must NEVER break an answer
        }
    }

    // Address used to reach this candidate (for the LAN/public privacy split).
    // Falls back to the SAME address lib/dial.js would dial, so a target we
    // could not parse is classified by the route we actually intend to take.
    _addressOf(t, node) {
        try {
            if (!this._isLocalUrl(t.url)) return new URL(t.url).hostname;
        } catch (_e) { /* fall through to the node's own address */ }
        return dialLib.dialHost(node || null) || node?.lan_ip || node?.ip || '';
    }

    // RFC1918 / loopback / link-local / ULA / CGNAT. Anything unparseable is
    // NOT assumed private — an address we cannot read is an address we cannot
    // vouch for, and privacy is the one factor where guessing wrong is costly.
    //
    // 100.64.0.0/10 (Tailscale) was MISSING here while `horizon.isPrivateIp`
    // and `ssrf.js` both knew it — so dialling a bee over its tunnel would
    // have reported the answer as having left private space, and `private`
    // mode would have filtered the very path that makes the bee reachable.
    _isPrivateAddress(addr) {
        const a = String(addr || '').replace(/^\[|\]$/g, '').split('%')[0];
        if (!a) return false;
        if (a === 'localhost') return true;
        if (/^\d{1,3}(\.\d{1,3}){3}$/.test(a)) {
            const [x, y] = a.split('.').map(Number);
            if (x === 10 || x === 127 || x === 0) return true;
            if (x === 172 && y >= 16 && y <= 31) return true;
            if (x === 192 && y === 168) return true;
            if (x === 169 && y === 254) return true;
            if (dialLib.isVpnAddr(a)) return true;   // Tailscale / CGNAT
            return false;
        }
        if (a.includes(':')) return /^(f[cd]|fe[89ab])/i.test(a); // fc00::/7, fe80::/10
        return false;
    }

    // The window a BEE can really hold, as published in its heartbeat.
    //
    // A model NAME is not a context window. llama.cpp divides its context
    // across parallel slots, so "-c 4096 -np 4" is FOUR 1024-token slots
    // behind a model name the table below calls 32768. The hub guessed
    // (CONTEXT_WINDOWS) and routed a 5k-token OpenCode prompt into a
    // 1024-token slot, which answered HTTP 400 "request (4702 tokens)
    // exceeds the available context size (1024 tokens)" -- and the router
    // reported every candidate as fine (yalla 2026-11-27).
    //
    // The bee knows the real number (llama-server /props); it is published
    // as local_models[].ctx_slot. Use it whenever it is there.
    _publishedCtxSlot(t) {
        const node = this._nodeForTarget(t);
        const models = Array.isArray(node?.local_models) ? node.local_models : [];
        if (!models.length) return 0;
        const want = AIRouter._prettyModel(t.model || '').toLowerCase();
        let only = 0;
        for (const m of models) {
            const ctx = Number(m?.ctx_slot) || 0;
            if (!(ctx > 0)) continue;
            const name = String(m?.model || '').toLowerCase();
            if (want && name && (name === want || name.includes(want) || want.includes(name))) {
                return ctx;
            }
            if (!only) only = ctx;
        }
        // ONE model on the bee: its window is the only one that matters.
        return models.length === 1 ? only : 0;
    }

    // What does THIS request need from a candidate? Tri-state: null = not
    // applicable, so an ordinary chat message scores capability NEUTRAL rather
    // than a meaningless 1.0. Tools stay a hard filter upstream too — this is
    // the SOFT half, which only matters once several candidates already pass.
    _taskRequirements(t, options = {}) {
        let contextOk = null;
        const promptEst = Number(options.promptEst) || 0;
        if (promptEst > 0) {
            // The bee's PUBLISHED window beats a guess from the model name:
            // the name is identical on every box, the window is not.
            const published = this._publishedCtxSlot(t);
            const ctx = published || contextWindowFor(t.model || '', options.contextWindow);
            // prompt + room to actually answer: a model that cannot hold it will
            // 413 anyway, so prefer one that can instead of discovering it late.
            contextOk = ctx >= promptEst + 512;
        }
        const toolsOk = (options.tools && options.tools.length) ? this._toolCapable(t) : null;
        return { contextOk, toolsOk };
    }

    // Relay occupancy for a node — NULL when we cannot measure it (never 0,
    // which would read as "idle" and reward the absence of data).
    _relayActiveFor(node) {
        if (!node || !this.relay?.activeForNode) return null;
        try { return this.relay.activeForNode(node.node_id) || 0; } catch (_e) { return null; }
    }

    // Where is the HUB? The geography factor compares against this.
    // gateway_config.routing.hub_location wins ('off' disables the factor);
    // otherwise a cached geoIP lookup of this box's own address (the same call
    // the agent makes). Never blocks a request: returns null until it lands and
    // geography stays NEUTRAL — an unknown distance is not a far one.
    _hubLocation() {
        const cfgLoc = this._routeCfg.hub_location;
        if (cfgLoc === 'off' || cfgLoc === false) return null;
        if (cfgLoc && typeof cfgLoc === 'object') return cfgLoc;
        return this._hubGeo || null;
    }

    async detectHubLocation() {
        // P5 / plan C9 (HIVV_PRIVATE_PLAN): a box whose policy has no public
        // hive has no hub to geolocate — skip the lookup entirely. The
        // egress guard would block ip-api.com anyway, but P5 wants nothing
        // to even TRY (an empty egress-blocked.log is the acceptance), and
        // geography honestly stays NEUTRAL for an unknown distance.
        // A FAILED posture (L2: contradictory config, e.g. join+strict) is
        // also fail-closed here: a box that cannot state its own privacy
        // policy has no business geolocating itself either.
        try {
            const p = privacyMode.current();
            if (p && (p.failed || (p.hive && p.hive.enabled === false))) return null;
        } catch (_e) { return null; }
        if (this._routeCfg.hub_location === 'off' || this._routeCfg.hub_location === false) return null;
        const TTL = 3600000; // 1h — this box does not move
        if (this._hubGeoAt && Date.now() - this._hubGeoAt < TTL) return this._hubGeo || null;
        this._hubGeoAt = Date.now();
        try {
            const res = await fetch(
                'http://ip-api.com/json/?fields=status,country,countryCode,regionName,city,lat,lon',
                { signal: AbortSignal.timeout(4000) });
            const j = await res.json();
            if (j && j.status === 'success' && Number.isFinite(Number(j.lat))) {
                this._hubGeo = { lat: Number(j.lat), lon: Number(j.lon),
                                 country_code: j.countryCode || '', city: j.city || '' };
            }
        } catch (e) {
            // It used to be silent. A silent catch on a lookup that decides
            // whether the maps can place the hive is a blind spot: the box
            // was publishing "unknown" for days and nobody could tell whether
            // the service was down, the DNS was slow, or the code was wrong.
            console.warn('[GEO] hub location lookup failed:', e && e.message ? e.message : e);
            // A FAILED lookup must not burn the hourly TTL — otherwise one
            // boot-time failure hides the location for an hour.
            this._hubGeoAt = Date.now() - 300000;   // retry in ~55 min
        }
        return this._hubGeo || null;
    }

    // Score every candidate under the requested mode; returns sorted [{t, score, dbg}]
    //
    // FACTOR ROUTING (HIVV_ROUTING_PLAN.md §7). Every candidate is reduced to
    // the SAME vector of factors in [0,1] (route-factors.js), and a mode is
    // nothing but a weight table over that vector:
    //
    //     score = 100 · Σ(wᵢ·fᵢ) / Σ(wᵢ)          ∈ [0,100]
    //
    // The old switch(mode) with its five ad-hoc formulas is gone. What remains
    // after the weighted sum are exactly two adjustments that are NOT
    // preferences about which bee is better:
    //   · bigPrompt — prompt-processing speed dominates (OpenCode ships a 5k
    //     token system prompt on every turn), mode intent survives at 30%
    //   · sticky    — a warm prompt cache beats any cold candidate
    //   · starvation — a pair nobody has tried recently is DUE a turn (the
    //     mid-tier could never win on jitter alone: measured, the leader
    //     spanned 67-74 and the starved bee 46-52 — best draw under worst)
    // plus one line of jitter, so unknown bees keep getting traffic.
    // ONE map keyed node::model rather than five parallel caches. This is
    // what makes "this pair exists but has never produced a TTFT"
    // distinguishable from "no data for this pair" — with per-signal maps a
    // model that had no TTFT of its own fell through to the host prefix and
    // silently borrowed a SIBLING model's TTFT (seen live: three localhost
    // endpoints all reporting the same 293ms because only one had answered).
    //
    // EXTRACTED from _scoreTargets: the failover loop's adaptive timeout now
    // reads the same measurement the ranking did. Two copies of this would
    // drift, and a budget computed from different numbers than the score that
    // chose the candidate is a budget for the wrong bee.
    _measuredStats() {
        let rank = null;
        try { rank = this.perf ? this.perf.ranking() : null; } catch (_e) {}
        const stats = new Map();
        if (rank) {
            for (const r of rank) {
                if (r.via && r.via !== 'direct') continue; // relay tps includes queue+poll wait — never a direct-speed signal
                const k = `${r.node}::${r.model}`;
                let s = stats.get(k);
                if (!s) { s = { tps: 0, ptps: 0, lat: 0, ttfb: 0, okRate: null,
                                timeouts: 0, timeoutStreak: 0, cacheHit: null }; stats.set(k, s); }
                // Error-only rows (ok=0) are KEPT, deliberately. Skipping them
                // made the exact pair absent, so the candidate fell back to the
                // host prefix and inherited a HEALTHY sibling's tps/TTFT — a
                // model that had failed 6/6 looked as fast as the one serving
                // traffic. Their counters stay 0 (→ the unknown/pessimistic
                // priors: no speed signal, the 5000ms latency prior), and their
                // okRate is 0 → the reliability FLOOR of 0.25, which is exactly
                // what that floor is for: reachable, never outranking a healthy bee.
                if (r.tps > 0) s.tps = Math.max(s.tps, r.tps);
                if (r.prompt_tps > 0) s.ptps = Math.max(s.ptps, r.prompt_tps);
                if (r.latency_ms > 0) s.lat = s.lat > 0 ? Math.min(s.lat, r.latency_ms) : r.latency_ms;
                // TTFT — the real "when did words start" number, written by the
                // stream loop. Distinct from latency_ms (full completion), which
                // only ever OVERSTATES how long a user waited for the first byte.
                if (r.ttfb_ms > 0) s.ttfb = s.ttfb > 0 ? Math.min(s.ttfb, r.ttfb_ms) : r.ttfb_ms;
                // Reliability: how often this model actually answered. A bee whose
                // model errors on 1 request in 3 is NOT a fast bee, it is a broken
                // one — without this the tps lottery kept handing long prompts to
                // a 0.5B model that answers "I'm sorry, but I can't assist".
                const total = (r.ok || 0) + (r.err || 0);
                if (total > 0) {
                    const rate = (r.ok || 0) / total;
                    if (s.okRate == null || rate > s.okRate) s.okRate = rate;
                }
                // OUR OWN BUDGET expiring, kept apart from every other kind of
                // failure (perf.record()). In-process by design: it counts what
                // this boot has seen.
                if (r.timeouts > 0) s.timeouts = (s.timeouts || 0) + r.timeouts;
                if (r.timeoutStreak > 0) s.timeoutStreak = Math.max(s.timeoutStreak || 0, r.timeoutStreak);
                // The COLDEST reading wins when siblings are merged: pricing a
                // prompt on a warmer sibling's cache hit would under-budget it.
                if (typeof r.cache_hit === 'number') {
                    s.cacheHit = (s.cacheHit == null) ? r.cache_hit : Math.min(s.cacheHit, r.cache_hit);
                }
            }
        }
        return stats;
    }

    async _scoreTargets(targets, mode = 'balanced', options = {}) {
        const stats = this._measuredStats();
        const rankMap = mode === 'trusted' ? await this._ensureRanks() : new Map();
        const RANK_SCORE = { 'queen-bee': 6, 'royal-jelly': 5, scout: 4, forager: 3, worker: 2, larva: 1 };
        const cfg = this._routeCfg;
        const weights = routeFactors.weightsFor(mode, cfg.weights);
        // HIVV-NET: encode THIS request once, then score every candidate's
        // home against the same embedding (the tower runs in JS, no torch).
        // FAIL-OPEN BY CONSTRUCTION: no model loaded -> hivvReq null -> every
        // affinity null -> NEUTRAL for all -> the score is arithmetically
        // what it was before HIVV-NET existed.
        let hivvReq = null;
        try {
            hivvReq = hivvNet.encode({
                capability: options.capability || 'reasoning',
                route_mode: mode,
                endpoint: options.endpoint || '/api/chat',
                total_tokens: options.promptEst || 0,
                hour: new Date().getUTCHours(),
                age_days: 0,
                tools: Array.isArray(options.tools) ? options.tools.slice(0, 32) : [],
            });
        } catch (_e) { hivvReq = null; }
        const stick = this._stickyGet(options);
        const bigPrompt = (options.promptEst || 0) > 1200; // ≈OpenCode's 5k-token system prompt
        // HIVV-MATCH: a free-text intent turns the `semantic` factor from
        // NEUTRAL into this request's per-bee fit. No intent → no map →
        // every candidate reads 0.5 → ordering is unchanged (the weight
        // table shifts all scores by the same affine amount — mode-intent
        // contracts hold; api/tests/route-factors.test.js pins it).
        // The hard gates (privacy / tool-capability) are untouched: semantic
        // only ranks what already passed them.
        let semanticByNode = options.semanticByNode || null;
        if (!semanticByNode && typeof options.intent === 'string' && options.intent.trim()) {
            try {
                const live = [];
                if (this.orchestrator && this.orchestrator.nodes) {
                    for (const n of this.orchestrator.nodes.values()) {
                        const ok = typeof this.orchestrator.isLive === 'function'
                            ? this.orchestrator.isLive(n) : n.status !== 'offline';
                        if (ok) live.push(n);
                    }
                }
                semanticByNode = await matchLib.scoreNodes(options.intent, live);
            } catch (e) {
                console.warn('[MATCH] intent scoring skipped:', e.message);
            }
        }
        const hubLoc = this._hubLocation();
        horizonLib.setHubLoc(hubLoc);   // the horizon's fixed reference point
        const scored = targets.map(t => {
            const label = this._routeLabel(t);
            const st = this._statFor(stats, label, `${label}::${AIRouter._prettyModel(t.model || 'local')}`);
            const tps = st && st.tps > 0 ? st.tps : cfg.unknown_tps;
            // prompt-processing speed: unknown bees get a modest 300 t/s prior so
            // measured-fast prompt caches beat them, but unknown isn't zero
            const ptps = st && st.ptps > 0 ? st.ptps : 300;
            // 5000ms is the PESSIMISTIC prior for an unmeasured bee (the old fast
            // mode's default) — not 'no data'. An unknown latency must not read
            // as 'probably fast'.
            const lat = st && st.lat > 0 ? st.lat : 5000;
            const ttfb = st && st.ttfb > 0 ? st.ttfb : null;
            // rel ∈ [0.25, 1] — a flaky model keeps a floor (so it is still
            // reachable when it is the only bee left) but never outranks a
            // healthy one. 0.25 + 0.75 * successRate²
            const rel = st && st.okRate != null ? 0.25 + 0.75 * Math.pow(st.okRate, 2) : 1;
            const okRate = st ? st.okRate : null;
            const bee = rankMap.get(label);
            const honeyRankScore = RANK_SCORE[bee?.bee_rank] || 0;
            const isLocal = this._isLocalUrl(t.url);
            const isPeer = !!t.nodeId;
            const node = this._nodeForTarget(t);
            // MEASURED trust (Phase 5): identity binding + reliability +
            // signed receipts, blended with honey rank — falls back to the
            // legacy honey-only score when there is no data to measure.
            const trust = trustLib.routerTrustScore(node, honeyRankScore);
            const reqs = this._taskRequirements(t, options);
            const semHit = semanticByNode && node
                ? (semanticByNode.get(node.node_id) || semanticByNode.get(node.name) || null)
                : null;
            const price = this._priceMap.get(t.provider) || this._priceMap.get(t.name);
            const priceUsd = price ? (price.in * 256 + price.out * 512) / 1e6 : null;
            const built = routeFactors.computeFactors({
                ttfbMs: ttfb, latMs: lat, tps, unknownTps: cfg.unknown_tps,
                gpus: node?.gpus || node?.metrics?.gpus || null,
                memPct: node?.metrics?.mem_pct ?? null,
                maxJobs: node ? (node.max_concurrent_jobs ?? null) : null,
                activeTasks: node ? (node.active_tasks ?? 0) : null,
                relayActive: node ? (this._relayActiveFor(node) ?? 0) : null,
                okRate,
                qualityScore: this._qualityOf(t.model),
                // measured quality (eval ledger Wilson bound) — null when
                // unmeasured, which leaves the prior untouched (plan A2)
                qualityMeasured: this._qualityMeasured(t.model),
                // task-specific wisdom: this pair on THIS bucket. Null for a
                // pair with no bucket evidence, which is inert (plan C).
                qualityWisdom: this._qualityWisdom(t.model, t.node, options.bucket),
                free: isLocal || isPeer,
                priceUsd,
                isLocal, isPeer,
                isPublicPeer: isPeer && !this._isPrivateAddress(this._addressOf(t, node)),
                hubLoc, nodeLoc: node?.location || null,
                contextOk: reqs.contextOk, toolsOk: reqs.toolsOk,
                semantic: semHit ? semHit.score : null,   // HIVV-MATCH (NEUTRAL without intent)
                trustScore: trust,
                // null (no model / unknown home) -> NEUTRAL, never 0
                affinity: hivvReq ? hivvNet.affinityOf(label, hivvReq) : null,
            });
            const f = built.factors;
            let score = routeFactors.scoreWith(weights, f);
            // BIG PROMPT (≈OpenCode): a cold 5k-token prompt costs 15-45s on a
            // slow bee — prompt-processing speed becomes the dominant term;
            // hub-local gets a bonus (no LAN hop, most likely warm cache).
            // The mode's intent survives at reduced weight.
            if (bigPrompt) {
                score = ptps * 0.05 * rel + score * 0.3 + (isLocal ? 30 : 0);
            }
            const pairKey = `${label}::${AIRouter._prettyModel(t.model || 'local')}`;
            // WARM STICKY: a principal returning within 3 min keeps their bee —
            // the warm prompt cache beats any cold candidate (skip if unhealthy).
            if (stick && rel > 0.4 && pairKey === stick) {
                score += 45;
            }
            // STARVATION FLOOR — after stickiness, so warmth still wins, and
            // bounded so it can lift a starved mid-tier pair over a leader but
            // never over a gate. See _starvationBoost() for why jitter alone
            // could not do this.
            score += this._starvationBoost(t, pairKey, options, st, cfg);
            // ONE line of jitter (epsilon-greedy): unknown bees stay warm without
            // ever being able to outrank a measured one on the factors alone.
            score += Math.random() * cfg.jitter;
            const roundF = {};
            for (const k of routeFactors.FACTORS) roundF[k] = Number(f[k].toFixed(3));
            return { t, score, dbg: { node: label, model: AIRouter._prettyModel(t.model || 'local'), tps: Math.round(tps), prompt_tps: Math.round(ptps), latency_ms: Math.round(lat), ttfb_ms: ttfb == null ? null : Math.round(ttfb), quality: this._qualityOf(t.model), trust, free: isLocal || isPeer, reliability: Number(rel.toFixed(3)), timeouts: st && st.timeouts ? st.timeouts : 0,
                        cache_hit: st && st.cacheHit != null ? st.cacheHit : null,
                        local_timeout_ms: this._localTimeoutMs(options, st), factors: roundF } };
        });
        scored.sort((a, b) => b.score - a.score);
        return scored;
    }

    async _orderByMode(targets, mode, options = {}) {
        // local_only and localhost mean the same thing at the target level:
        // this box, nothing else. Two names because clients say both.
        if (options.privacy === 'localhost' || options.privacy === 'local_only') targets = targets.filter(t => this._isLocalUrl(t.url));
        // company_private: loopback + company LAN only. Peers and cloud are
        // OUTSIDE the company, so they are filtered here - before scoring, so
        // a weight can never buy back a gate (the same law as GUARD's filter).
        if (options.privacy === 'company_private') targets = targets.filter(t => this._isCompanyUrl(t.url));
        // private_mesh: company space + the peer allowlist. A peer reached by
        // hostname is checked by NAME; its nodeId form matches a bee id.
        if (options.privacy === 'private_mesh') targets = targets.filter(t => this._isMeshTarget(t));
        // OpenCode-style clients send `tools` — only route to candidates that can
        // actually emit tool_calls. If the filter would empty the list, keep the
        // original: never break a request by routing it nowhere (A3 of the plan).
        if (options.tools && options.tools.length) {
            const capable = targets.filter(t => this._toolCapable(t));
            if (capable.length) targets = capable;
            else console.log('[ROUTE] no tool-capable candidate known — routing unfiltered');
        }
        // IMAGE ATTACHMENTS: prefer candidates that can actually see the
        // picture (model-kind.isVisionModel on the advertised model name).
        // Same fail-open law as the tools filter above — an empty result
        // keeps the original list rather than routing the request nowhere.
        if (options.vision) {
            targets = AIRouter._visionFilter(targets);
        }
        // HIVV-GUARD quarantine (HIVV_GUARD_PLAN §3): a bee with an ACTIVE
        // CRITICAL signal stops receiving work — isolation, in the same
        // family as the privacy gate (a weight can never buy back a gate).
        // FAIL-OPEN, twice: no guard data (local mode / no DB / fresh boot)
        // filters nothing, and a filter that would empty the list keeps the
        // original — routing to the worst bee beats routing to nobody. THE
        // LAW: this decides WHERE work goes, never WHAT may happen — the
        // policy gate is untouched by GUARD.
        if (targets.length >= 2) {
            let q = null;
            try { q = require('./guard').quarantineSet(); } catch (_e) { q = null; }
            if (q && q.size) {
                const filtered = require('./guard').filterCandidates(targets, q);
                if (filtered.length < targets.length) {
                    if (filtered.length) {
                        console.log(`[GUARD] quarantined ${targets.length - filtered.length} candidate(s) with active critical signals`);
                        targets = filtered;
                    } else {
                        console.log('[GUARD] quarantine would empty candidates — routing unfiltered (fail-open)');
                    }
                }
            }
        }
        // C6 — the operator's deny list (trust.json): a peer they will not
        // use, whatever it has proven. Same fail-open law as the quarantine
        // above, and the same THE LAW: this decides WHERE work goes, never
        // WHAT may happen — the policy gate never reads trust.json
        // (reputation is never security authorization).
        if (targets.length >= 2) {
            let denied = null;
            try { denied = require('./trust-list').filterCandidates(targets); }
            catch (_e) { denied = null; }
            if (denied && denied.length < targets.length) {
                if (denied.length) {
                    console.log(`[TRUST] deny list removed ${targets.length - denied.length} candidate(s)`);
                    targets = denied;
                } else {
                    console.log('[TRUST] deny list would empty candidates — routing unfiltered (fail-open)');
                }
            }
        }
        if (targets.length < 2) return targets;
        const scored = await this._scoreTargets(targets, mode, options);
        // S12 — keep the VERDICT, not just the order. _scoreTargets computes
        // an 11..13-dim factor vector per candidate and this line used to be
        // the end of it: only `s.t` survived, so "why THIS bee" was
        // answerable in the dry-run but never after the fact. `options` is
        // per-request, so concurrent requests never see each other's rows.
        options._scored = scored;
        return scored.map(s => s.t);
    }

    /**
     * S12 — the chosen candidate's verdict, for the provenance ledger.
     * Returns { score, factors } for the target THIS request scored, or null
     * when it did not come from the factor vector (relay / custom endpoint /
     * fewer than two candidates). Null means "not computed" — never an
     * all-zero vector, which would read as a measured worst case.
     */
    _winnerFactors(options, t) {
        const rows = options && Array.isArray(options._scored) ? options._scored : null;
        const row = rows ? rows.find((r) => r.t === t) : null;
        if (!row || !row.dbg) return null;
        return { score: Number(row.score.toFixed(2)), factors: row.dbg.factors || null };
    }

    // ── K3/K4 (HIVV_PERSONAL_MODELS_PLAN.md §6) ─────────────────────────────
    // principal_defaults + self_owners ride the SAME gateway_config.routing
    // merge loadConfig already does — no extra load, no per-request query.

    /** The stored defaults for this caller's scopes (null when none match). */
    routeDefaultFor(scopes) {
        const map = this._routeCfg && this._routeCfg.principal_defaults;
        if (!map || typeof map !== 'object' || !Array.isArray(scopes)) {return null;}
        const modes = Object.keys(routeFactors.DEFAULT_WEIGHTS);
        for (const s of scopes) {
            const v = map[s];
            if (!v || typeof v !== 'object') {continue;}
            const out = {};
            if (v.mode && modes.includes(v.mode)) {out.mode = v.mode;}
            if (v.privacy && ['localhost', 'hive', 'self', 'any', 'company_private', 'local_only', 'private_mesh'].includes(v.privacy)) {out.privacy = v.privacy;}
            if (out.mode || out.privacy) {return out;}
        }
        return null;
    }

    /**
     * K4 — the nodeIds this caller may reach under privacy 'self':
     *   · the bee they can PROVE (a node:<id> scope — proven x-node-secret),
     *   · nodes they claimed through PUT /api/prefs {self_nodes} (self_owners).
     * No verified scopes → owns nothing (an empty Set, never "everything").
     */
    selfAllowedNodes(scopes) {
        const allowed = new Set();
        if (!Array.isArray(scopes)) {return allowed;}
        const owners = this._routeCfg && this._routeCfg.self_owners;
        for (const s of scopes) {
            if (typeof s !== 'string') {continue;}
            if (s.startsWith('node:')) {allowed.add(s.slice(5));}
            if (owners && typeof owners === 'object') {
                for (const [nid, sc] of Object.entries(owners)) {
                    if (Array.isArray(sc) && sc.includes(s)) {allowed.add(nid);}
                }
            }
        }
        return allowed;
    }

    /** K4 — endpoint candidates: hub-local entries (no nodeId) always stay,
     *  registered-bee entries stay only when this caller may reach them. */
    filterSelfTargets(targets, scopes) {
        const allowed = this.selfAllowedNodes(scopes);
        return (targets || []).filter(t => !t.nodeId || allowed.has(t.nodeId));
    }

    // Dry-run: what WOULD happen — candidates, scores, transports, policy verdict.
    // Executes nothing (the anti-single-protocol test harness).
    async routePreview({ capability = 'reasoning', mode = 'balanced', privacy = 'any', principal = null, keyScopes = [], intent = null, needs = null, minGpu = null } = {}) {
        if (mode === 'private' && (!privacy || privacy === 'any')) privacy = 'hive'; // same mapping as routeWithFailover
        let gate = null;
        try {
            if (this.policy) gate = await this.policy.gate({ capability, principal, mode, transport: 'preview' }, { dryRun: true });
        } catch (e) { gate = { verdict: 'error', rule: e.message }; }
        const targets = this.getAllEndpoints();
        // K4: 'self' shows exactly what a self request would be allowed to touch.
        const selfAllowed = privacy === 'self' ? this.selfAllowedNodes(keyScopes) : null;
        let filtered = privacy === 'localhost' ? targets.filter(t => this._isLocalUrl(t.url))
            : privacy === 'self' ? this.filterSelfTargets(targets, keyScopes)
                : targets;
        // HIVV-GUARD (Phase 2): the dry-run shows what the REAL route would
        // remove — same filter, same fail-open, so preview == reality.
        const guardBlock = { quarantined: [], note: null };
        try {
            const g = require('./guard');
            const q = g.quarantineSet();
            if (q && q.size) {
                const before = filtered;
                filtered = g.filterCandidates(filtered, q);
                const removed = before.filter(t => filtered.indexOf(t) === -1);
                if (removed.length) {
                    guardBlock.quarantined = removed.map(t => t.nodeId || t.name || 'local');
                    guardBlock.note = 'active critical signal — isolated from receiving work (routing only; the policy gate is untouched)';
                }
            }
        } catch (_e) { /* fail-open: preview without guard */ }
        const intentText = typeof intent === 'string' && intent.trim() ? intent.slice(0, 2000) : null;
        // capability rides along so the affinity tower scores the preview
        // exactly as the real request would (same features, same embedding);
        // intent turns the semantic factor from NEUTRAL into this task's fit.
        const scored = await this._scoreTargets(filtered, mode, { capability, intent: intentText });
        const relay = [];
        if (this.orchestrator && privacy !== 'localhost') {
            for (const n of this.orchestrator.nodes.values()) {
                if (n.status === 'online' && (n.volunteer === true || n.volunteer?.on === true)) {
                    if (selfAllowed && !selfAllowed.has(n.node_id)) {continue;}
                    relay.push({ node: n.name || n.node_id, models: (n.local_models || []).length });
                }
            }
        }
        const cloud = [];
        if (privacy === 'any') {
            for (const p of this.providers.values()) {
                if (!p.isCloud) continue;
                const price = this._priceMap.get(p.name) || { in: 0, out: 0 };
                cloud.push({ provider: p.name, cost_per_512_out_est_usd: +(price.out / 1e6 * 512).toFixed(4) });
            }
        }
        // Explain the decision: the weight table that produced these scores,
        // plus which factors each candidate actually had DATA for. A dry-run
        // that only prints a number is a number nobody can argue with.
        const weights = routeFactors.weightsFor(mode, this._routeCfg.weights);
        const hubLoc = this._hubLocation();
        horizonLib.setHubLoc(hubLoc);   // the horizon's fixed reference point
        // gateway_config.routing.weights has TWO shapes in the wild. Per-mode
        // (weights.<mode>.<factor>) is the contract and IS applied. A FLAT map
        // (weights.<factor>) predates this feature and was never read by the old
        // switch(mode) — applying it now would silently rewrite modes nobody
        // asked to change (e.g. {latency: 0.4} would drop fast mode's 2.0 to
        // 0.4 and stop it caring about latency). So: report it, never guess it.
        const wCfg = this._routeCfg.weights && typeof this._routeCfg.weights === 'object'
            ? this._routeCfg.weights : {};
        const appliedModes = Object.keys(wCfg).filter(k => wCfg[k] && typeof wCfg[k] === 'object');
        const flatWeights = Object.fromEntries(
            Object.entries(wCfg).filter(([, v]) => typeof v === 'number' && Number.isFinite(v)));
        // HIVV-NET state — and, when the caller asked for a TEAM (P6), the
        // combination preview: coverage from graph truth, affinity ranking.
        const hn = hivvNet.state();
        // HIVV-PULSE state, said out loud (reporting only in v1 — no factor,
        // no weight; HIVV_PULSE_PLAN §6 prediction ≠ authorization)
        const hp = hivvPulse.state();
        if (Array.isArray(needs) && needs.length) {
            hn.combo = hivvNet.selectCombo(needs, {
                minGpu,
                features: {
                    capability: String(needs[0] || capability), route_mode: mode,
                    endpoint: '/api/chat', total_tokens: 0,
                    hour: new Date().getUTCHours(), age_days: 0, tools: [],
                },
            });
        }
        return {
            capability, mode, privacy,
            policy: gate,
            // HIVV-MATCH: what the intent resolved to, and where its evidence
            // sits (per-candidate `factors.semantic` above). Absent intent →
            // null: the dry-run never pretends it understood anything.
            match: intentText ? {
                ...matchLib.intentOf(intentText),
                note: 'factors.semantic carries this intent\'s per-candidate fit (NEUTRAL 0.5 where absent)',
            } : null,
            guard: guardBlock,
            routing: {
                score: '100 · Σ(weight × factor) / Σ(weight)',
                weights,
                weight_total: +routeFactors.weightTotal(weights).toFixed(2),
                factors: routeFactors.FACTORS,
                // HIVV-NET, said out loud: which model answered this question
                // ("absent" is a STATE, not a zero — HIVV_NET_PLAN §6)
                hivv_net: hn,
                // HIVV-PULSE: forecast state for the operator (absent is a STATE
                // with a reason, never a zero — HIVV_PULSE_PLAN §6)
                hivv_pulse: hp,
                // 'unknown' → the geography factor is NEUTRAL for everyone right now
                hub_location: hubLoc ? (hubLoc.city || hubLoc.country_code || 'set') : 'unknown',
                // modes whose weight table was merged over the defaults
                overrides: appliedModes,
                // a flat weights map is reported, not applied (see above)
                unapplied_weights: Object.keys(flatWeights).length ? flatWeights : null,
                unapplied_note: Object.keys(flatWeights).length
                    ? 'flat gateway_config.routing.weights is NOT applied — rekey it as routing.weights.<mode>.<factor>'
                    : null,
            },
            transports: {
                direct: scored.slice(0, 10).map(s => ({ ...s.dbg, score: +s.score.toFixed(1) })),
                relay,
                cloud,
            },
            order: privacy === 'localhost' ? ['local']
                : privacy === 'self' ? ['local', 'direct', 'relay']   // bees filtered to YOURS; cloud hard-blocked
                    : privacy === 'hive' ? ['local', 'direct', 'relay'] : ['local', 'direct', 'relay', 'cloud'],
            ts: Date.now(),
        };
    }

    // LOCAL MODE: provider keys loaded from files instead of Postgres.
    // Format (one JSON file per provider in $HIVV_DATA_DIR/keys):
    //   { "api_key": "...", "api_endpoint": "https://api.openai.com/v1",
    //     "model": "gpt-4o-mini", "name": "openai" }
    async loadLocalFileKeys(keys, opts) {
        if (!Array.isArray(keys) || !keys.length) return;
        // P6: merge mode APPENDS (used at the end of loadKeys, where the DB
        // fill has just cleared the maps) — without it a company install
        // (which REQUIRES Postgres) never read keys/*.json at all: the file
        // path only ran when there was no database.
        const merge = !!(opts && opts.merge);
        if (!merge) {
            this.keysByProvider.clear();
            this.localProviderKeys.clear();
        }
        for (const spec of keys) {
            const name = String(spec.name || 'local-provider').toLowerCase();
            const providerDef = PROVIDER_DEFAULTS[name] || {};
            // THE LOOKUPS MUST MATCH WHAT PROVIDER_DEFAULTS CALLS THEM:
            // `format` and `url`. The old `api_format` / `defaultEndpoint`
            // names ALWAYS missed (4B) — so every local-file key was sent
            // in the openai dialect (a local Anthropic key 404'd on
            // /v1/messages) with no default endpoint at all. The FILE's
            // own `format` (written by `hivv keys add`) wins first.
            const defFormat = providerDef.format || providerDef.api_format || null;
            const defEndpoint = providerDef.url || providerDef.defaultEndpoint || null;
            const dialect = spec.format || spec.api_format || defFormat || 'openai';
            const endpoint = spec.api_endpoint || spec.url || defEndpoint || null;
            const provider = new AIProvider({
                name,
                display_name: spec.name || name,
                api_format: dialect,
                default_endpoint: endpoint,
                is_cloud: providerDef.isCloud !== false,
            });
            const key = new AIKey({
                id: `local:${name}`,
                provider_id: `local:${name}`,
                key_name: name,
                key_value: spec.api_key,
                api_endpoint: endpoint,
                model: spec.model || null,
                priority: spec.priority || 50,
                weight: 1,
                is_active: true,
                cost_per_1k_input_tokens: spec.cost_in_per_1k || 0,
                cost_per_1k_output_tokens: spec.cost_out_per_1k || 0,
            });
            const isLocal = providerDef.isLocal === true;
            const bucket = isLocal ? this.localProviderKeys : this.keysByProvider;
            if (!bucket.has(key.providerId)) bucket.set(key.providerId, []);
            bucket.get(key.providerId).push({ key, provider });
        }
        console.log(`[ROUTER] loaded ${keys.length} local file key(s)`);
    }

    async loadKeys() {
        if (!this.pool) {
            // No database: the FILE is the only key source — refresh it on
            // every cycle too (boot already loaded it in server.js), so
            // `hivv company provider add` lands without a restart here as
            // well. Empty dir → keep what we have (a deleted file is
            // removed by the next non-empty refresh only if others remain;
            // full removal is a restart — documented, not silently stale).
            try {
                const fk = require('./local-mode').readLocalKeys();
                if (fk.length) await this.loadLocalFileKeys(fk);
            } catch (err) {
                console.error('Failed to refresh local file keys:', err.message);
            }
            return;
        }
        try {
            const result = await this.pool.query(`
                SELECT k.*, p.name as provider_name, p.api_format, p.default_endpoint, p.is_cloud
                FROM ai_keys k
                JOIN ai_providers p ON k.provider_id = p.id
                WHERE k.is_active = TRUE
                AND (k.expires_at IS NULL OR k.expires_at > NOW())
            `);

            this.keysByProvider.clear();
            this.localProviderKeys.clear();

            for (const row of result.rows) {
                const key = new AIKey(row);
                const provider = new AIProvider({
                    name: row.provider_name,
                    api_format: row.api_format,
                    default_endpoint: row.default_endpoint,
                    is_cloud: row.is_cloud
                });

                const providerDef = PROVIDER_DEFAULTS[provider.name];
                // AIProvider exposes the flag as isCloud (camelCase). This line
                // read provider.is_cloud, which is UNDEFINED on every
                // AIProvider - so "!undefined" was TRUE and EVERY cloud key
                // was filed as a LOCAL provider key.
                //
                // The consequence was silent and total: keysByProvider was
                // ALWAYS EMPTY, so selectKey() (the cloud path) never found a
                // key, and the fallback that did find them
                // (tryLocalProviderKeys) sends NO Authorization header - so
                // every cloud provider answered 401. No cloud key has ever
                // actually worked on this hive.
                const isLocalProvider = providerDef?.isLocal || !provider.isCloud;

                if (isLocalProvider) {
                    if (!this.localProviderKeys.has(key.providerId)) {
                        this.localProviderKeys.set(key.providerId, []);
                    }
                    this.localProviderKeys.get(key.providerId).push({ key, provider });
                } else {
                    if (!this.keysByProvider.has(key.providerId)) {
                        this.keysByProvider.set(key.providerId, []);
                    }
                    this.keysByProvider.get(key.providerId).push({ key, provider });
                }
            }

            const sortFn = (a, b) => b.key.priority - a.key.priority;
            for (const [providerId, keys] of this.keysByProvider) {
                keys.sort(sortFn);
            }
            for (const [providerId, keys] of this.localProviderKeys) {
                keys.sort(sortFn);
            }
        } catch (err) {
            console.error('Failed to load keys:', err.message);
        }
        // P6: the file is the operator's LOCAL truth even WITH a database —
        // the company install requires Postgres, so before this merge
        // keys/*.json was read only in no-database mode and pointing a
        // company gateway at a provider meant hand-editing the database.
        // loadKeys just cleared + refilled, so merging here is duplicate-
        // free within a cycle; the 60s refresh re-reads the file, which
        // makes `hivv company provider add` land live (and a deleted file
        // disappear on the next cycle).
        try {
            const fileKeys = require('./local-mode').readLocalKeys();
            if (fileKeys.length) await this.loadLocalFileKeys(fileKeys, { merge: true });
        } catch (err) {
            console.error('Failed to merge local file keys:', err.message);
        }
    }

    async startSpareTimeMonitor() {
        setInterval(async () => {
            const http = require('http');
            const https = require('https');
            
            for (const ep of this.localEndpoints) {
                if (!ep || !ep.url) continue;
                const startTime = Date.now();
                try {
                    // Send a micro-prompt to see if the LLM is currently chewing on something
                    const proto = ep.url.startsWith('https') ? https : http;
                    const payload = JSON.stringify({
                        model: ep.model || 'local',
                        messages: [{ role: 'user', content: '.' }],
                        max_tokens: 1,
                        stream: false
                    });
                    
                    const options = {
                        hostname: new URL(ep.url).hostname,
                        port: new URL(ep.url).port || 80,
                        path: new URL(ep.url).pathname,
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) }
                    };

                    const req = proto.request(options, (res) => {
                        let data = '';
                        res.on('data', chunk => data += chunk);
                        res.on('end', () => {
                            if (res.statusCode === 200) {
                                const latency = Date.now() - startTime;
                                // < 400ms = IDLE (Spare time available!)
                                // > 1000ms = BUSY (Owner is using it, protect that time!)
                                //
                                // A DELEGATED endpoint is not a local model: it forwards
                                // the request to remote compute (a KwaaiNet node resolves
                                // a block chain through the libp2p hivemind DHT, so one
                                // answer crosses several machines). Its latency measures
                                // that chain, not local contention on this box, so the
                                // 400ms idle threshold would read every healthy
                                // distributed endpoint as "the owner is using it" and
                                // skip it forever. Delegated endpoints get their own
                                // threshold; a direct local model keeps the strict one.
                                const idleThreshold = ep.delegated ? 3000 : 400;
                                this.spareTimeTracker.set(ep.url, { idle: latency < idleThreshold, latency: latency, ts: Date.now() });
                            } else {
                                this.spareTimeTracker.delete(ep.url);
                            }
                        });
                    });
                    req.on('error', () => { this.spareTimeTracker.delete(ep.url); });
                    req.setTimeout(2000, () => { req.destroy(); });
                    req.write(payload);
                    req.end();
                } catch(e) {
                    this.spareTimeTracker.delete(ep.url);
                }
            }
        }, 10000); // Check every 10 seconds
    }

    async discoverLocalEndpoints() {
        const discoveryEndpoints = [
            // Standard local LLM ports — auto-discovered, no hardcoded IPs
            { url: 'http://localhost:1234/v1/models', name: 'lmstudio', provider: 'lmstudio' },
            { url: 'http://localhost:11434/api/tags', name: 'ollama', provider: 'ollama' },
            { url: 'http://localhost:8080/v1/models', name: 'llamacpp', provider: 'llamacpp' },
            { url: 'http://localhost:8000/v1/models', name: 'localai', provider: 'localai' },
            { url: 'http://localhost:5000/v1/models', name: 'textgen', provider: 'textgen' },
            { url: 'http://localhost:8000/v1/models', name: 'vllm', provider: 'vllm' },
            { url: 'http://localhost:8080/v1/models', name: 'sglang', provider: 'sglang' },
            { url: 'http://localhost:8000/v1/models', name: 'aphrodite', provider: 'aphrodite' },
            { url: 'http://localhost:5000/v1/models', name: 'koboldcpp', provider: 'koboldcpp' },
            { url: 'http://localhost:5000/v1/models', name: 'oobabooga', provider: 'oobabooga' }
        ];

        // Also discover endpoints from env var (non-local machines on the network)
        const envEndpoints = process.env.HIVV_LOCAL_ENDPOINTS || process.env.LOCAL_AI_ENDPOINTS || '';
        if (envEndpoints) {
            for (const url of envEndpoints.split(',').map(s => s.trim()).filter(Boolean)) {
                const probeUrl = url.split('?')[0].includes('/chat/completions')
                    ? url.split('?')[0].replace('/chat/completions', '/models')
                    : url.split('?')[0];
                const existing = discoveryEndpoints.find(e => e.url === url || e.probeUrl === probeUrl);
                if (!existing) {
                    // A '?delegated=1' suffix marks an endpoint that forwards to
                    // remote compute rather than serving a local model. It rides
                    // on the URL because HIVV_LOCAL_ENDPOINTS is a plain comma
                    // list of URLs and we do not want to invent a second
                    // configuration file for one flag.
                    const delegated = new URL(url).searchParams.get('delegated') === '1';
                    const clean = url.split('?')[0];
                    discoveryEndpoints.push({
                        probeUrl,
                        url: clean.includes('/models') ? clean.replace('/models', '/chat/completions') : clean,
                        name: `remote-${new URL(clean).hostname}`,
                        provider: 'ollama',
                        delegated
                    });
                }
            }
        }

        const timeout = 3000;
        // First pass: deduplicate by probe URL so we only probe each port once.
        const urlToProvider = new Map();
        for (const ep of discoveryEndpoints) {
            const probe = ep.probeUrl || ep.url;
            if (!urlToProvider.has(probe)) {
                urlToProvider.set(probe, ep);
            }
        }

        const liveUrls = new Set();
        const modelByProbe = new Map();
        for (const [probeUrl] of urlToProvider) {
            try {
                const controller = new AbortController();
                const timer = setTimeout(() => controller.abort(), timeout);
                const response = await fetch(probeUrl, { method: 'GET', signal: controller.signal });
                clearTimeout(timer);
                if (response.ok) {
                    liveUrls.add(probeUrl);
                    // Grab the real model id while we're here — routing and
                    // capability signals NEED it: a placeholder/absent model
                    // fails the tool-capable allowlist, which silently hid
                    // hub-local endpoints from every OpenCode (tools) request.
                    try {
                        const j = await response.json();
                        const id = (Array.isArray(j?.data) && j.data[0]?.id)
                                || (Array.isArray(j?.models) && (j.models[0]?.name || j.models[0]?.model))
                                || '';
                        if (id) modelByProbe.set(probeUrl, String(id));
                    } catch (_e) { /* non-JSON probe body — fine */ }
                }
            } catch (err) {}
        }

        // Second pass: register every provider that maps to a live URL.
        const discovered = discoveryEndpoints.filter(ep => liveUrls.has(ep.probeUrl || ep.url));

        // Third pass: dedup registration by stream URL.
        const seenUrls = new Set();
        for (const ep of discovered) {
            // Normalize to the CHAT endpoint first: consumers of getAllEndpoints
            // (dial, dry-run, relay) use t.url verbatim — tryLocalAI used to
            // paper over models URLs with an on-the-fly replace.
            if (ep.url.includes('/v1/models')) {
                ep.url = ep.url.replace('/v1/models', '/v1/chat/completions');
            }
            if (seenUrls.has(ep.url)) { continue; }
            seenUrls.add(ep.url);
            
            // SMART DONATION DEFAULT: Tag every new node so it enters the spare-time tracker.
            // By default, we want nodes to donate their SPARE TIME. 
            // If they are busy (>1s response to ping), they won't be donated.
            if (!ep.allowDonation && ep.url.includes('://')) {
                ep.allowDonation = true;
            }

            console.log(`Discovered local AI: ${ep.name} at ${ep.url}`);
            if (!ep.model) {
                ep.model = modelByProbe.get(ep.probeUrl || ep.url) || ep.model;
            }
            const existing = this.localEndpoints.find(e => e.url === ep.url);
            if (!existing) {
                this.localEndpoints.push(ep);
            } else if (!existing.model && ep.model) {
                // The CONSTRUCTOR already seeded this exact url from
                // HIVV_LOCAL_ENDPOINTS ({url,name,provider} — no model), so
                // the dedupe kept THAT entry and the model id we just fetched
                // was thrown away. Attach it: routing/capability signals need
                // it, and it costs nothing — the probe already happened.
                existing.model = ep.model;
            }
        }
    }

    async loadConfig() {
        if (!this.pool) return;
        try {
            const result = await this.pool.query('SELECT key, value FROM gateway_config');
            for (const row of result.rows) {
                // pg already parses JSONB → JS. Only JSON.parse if value is a JSON-encoded string.
                // (e.g. `'"v2"'::jsonb` round-trips to JS string `"v2"` which parse() handles;
                //  `'v2'::jsonb` is rejected by postgres, so the only string we ever see is the
                //  already-decoded form like `v2`.)
                let value = row.value;
                if (typeof value === 'string') {
                    try { value = JSON.parse(value); } catch { /* already a parsed literal */ }
                }
                switch (row.key) {
                case 'load_balancing_strategy':
                    this.loadBalancingStrategy = (value && value.strategy) || 'priority';
                    break;
                case 'failover_enabled':
                    this.failoverEnabled = !value || value.enabled !== false;
                    break;
                case 'max_retries':
                    this.maxRetries = (value && value.retries) || 3;
                    break;
                case 'routing':
                    if (value && typeof value === 'object') {
                        this._routeCfg = { ...this._routeCfg, ...value };
                    }
                    break;
                case 'relay':
                    // B3: relay quotas live in gateway_config, not in code
                    if (value && typeof value === 'object') {
                        this._relayCfg = { ...(this._relayCfg || {}), ...value };
                        this.relay?.setConfig?.(this._relayCfg);
                    }
                    break;
                }
            }
        } catch (err) {
            console.error('Failed to load config:', err.message);
        }
    }

    _keyCandidates(providerId, preferredModel = null, userId = null, principals = null) {
        return keyCandidates(this.keysByProvider.get(providerId), preferredModel, userId, principals);
    }

    selectKey(providerId, preferredModel = null, userId = null, principals = null) {
        const candidates = keyCandidates(this.keysByProvider.get(providerId), preferredModel, userId, principals);
        if (candidates.length === 0) {return null;}

        switch (this.loadBalancingStrategy) {
        case 'round_robin':
            candidates.sort((a, b) => {
                const aTime = a.key.lastUsedAt ? new Date(a.key.lastUsedAt).getTime() : 0;
                const bTime = b.key.lastUsedAt ? new Date(b.key.lastUsedAt).getTime() : 0;
                return aTime - bTime;
            });
            break;

        case 'weighted':
            candidates.sort((a, b) => b.key.weight - a.key.weight);
            break;

        case 'priority':
        default:
            candidates.sort((a, b) => b.key.priority - a.key.priority);
            break;
        }

        const chosen = candidates[0];
        // Spend one hourly slot NOW: a selected key is an attempted spend,
        // success or failure (that is what stops a hammering loop).
        try { keyDonation.noteKeyRequest(chosen.key.id); } catch (_e) { /* never break selection */ }
        return chosen;
    }

    // ── THE CLOUD TIER ──────────────────────────────────────────────────────
    //
    // The bees and the clouds used to live in two separate worlds: the bees
    // were score-ranked, the clouds were tried in database order. That made a
    // free pool indistinguishable from a paid one, and a pool whose daily
    // budget was gone indistinguishable from a pool that was merely slow.
    //
    // This puts the clouds in the SAME factor vector the bees use:
    //   · a free pool with headroom beats a priced endpoint in cost mode
    //   · a pool whose daily budget is spent DEMOTES ITSELF
    //   · a pool that 429s a lot drops on reliability
    //   · a pool whose model cannot do what the request asks loses on
    //     capability
    //
    // THE GATES ARE STILL GATES. privacy, max_cost, the retention gate and
    // the vision filter remove candidates BEFORE anything is scored — a
    // weight can never buy back a gate (route-factors.js law 2).

    /** Is this provider's REQUESTED model free (a free tier / a free model)? */
    _isFreeCloud(providerName, model) {
        const pool = freePools.poolOf(providerName);
        if (!pool) return false;
        const pricing = pool.pricing || pool.access;
        if (pricing === 'free' || pricing === 'trial') return true;
        if (pricing === 'mixed') return !model || String(model).endsWith(':free');
        return false;
    }

    /** The estimated USD for a ~256-in / 512-out request against this provider. */
    _cloudPriceUsd(providerName) {
        const p = this._priceMap.get(providerName);
        if (!p) return null;
        return (p.in * 256 + p.out * 512) / 1e6;
    }

    /** The success rate of a cloud provider — null when we have no data. */
    _cloudOkRate(providerName) {
        const h = freeHealth.poolHealth(providerName);
        const attempts = h.ok_count + h.fail_count + h.count_429;
        if (!attempts) return null;     // unknown → the factor's own prior
        return h.ok_count / attempts;
    }

    /** The quota signals for a pool — null for a provider with no quota class. */
    _cloudQuotaSignals(providerName) {
        if (!freePools.poolOf(providerName)) return null;
        const h = freeQuota.poolHeadroom(providerName);
        return {
            rpdUsed: h.rpd_used, rpdLimit: h.rpd_limit,
            rpmUsed: h.rpm_used, rpmLimit: h.rpm_limit,
        };
    }

    /** Can this provider's model do what the request asks? null = we do not know. */
    _cloudToolsOk(providerName, model, options) {
        if (!options.tools || !options.tools.length) return null;
        const m = model ? freePools.modelOf(model) : null;
        if (!m || m.provider_id !== providerName) return null;
        return m.tool_calling === true;
    }

    /**
     * Does the CALLER own one of the keys behind this cloud candidate?
     *
     * @returns {string|null} the key's name when they do, null when they do not
     */
    _callerOwnsKey(candidate, preferredModel, options = {}) {
        try {
            if (!candidate || !candidate.provider) {return null;}
            const keys = this._keyCandidates(candidate.provider.id, preferredModel,
                options.userId, options.keyScopes);
            for (const k of keys) {
                // A donation belongs to nobody — it is not 'the caller's key'.
                if (!keyShare.isOwned(k.key)) {continue;}
                if (keyShare.isOwnerCaller(k.key, options.userId, options.keyScopes)) {
                    return k.key.keyName || candidate.name;
                }
            }
        } catch (_e) { /* a scoring pass never breaks a request */ }
        return null;
    }

    /**
     * The client for one key+provider. A SEAM, so a test can replace it —
     * the cloud tier used to build its client inline, which made the whole
     * path untestable without a live provider.
     */
    _clientFor(key, provider) {
        return new ProviderClient(key, provider);
    }

    /**
     * Does this caller own a key for ANY cloud provider?
     *
     * The gate for 'the owner's own key comes first': if it is false, the
     * cloud tier is not worth trying early for this caller.
     *
     * @returns {boolean}
     */
    _callerOwnsACloudKey(options = {}) {
        try {
            for (const [, pairs] of this.keysByProvider) {
                for (const k of pairs) {
                    if (!keyShare.isOwned(k.key)) {continue;}
                    if (keyShare.isOwnerCaller(k.key, options.userId, options.keyScopes)) {return true;}
                }
            }
        } catch (_e) { /* a routing decision never breaks a request */ }
        return false;
    }

    /**
     * Every cloud provider this caller may use, ranked by the factor vector.
     * @returns {{candidates: Array}} the ranked candidates
     */
    _cloudCandidates(preferredModel, options = {}) {
        const mode = (options.route && options.route.mode) || 'balanced';
        const weights = routeFactors.weightsFor(mode, this._routeCfg.weights);
        const dataClass = options.data_class || 'public';
        let out = [];

        for (const p of this.providers.values()) {
            if (!p.isCloud) continue;
            if (isLocalProviderName(p.name)) continue;
            if (this._overCostBudget(p.name, options.route)) continue;
            // THE RETENTION GATE — a sensitive payload never rides a
            // permissive free tier. Absence of terms is NOT permission, so an
            // 'unknown' tier is refused exactly like 'permissive'.
            if (!freePools.allowsDataClass(p.name, dataClass)) continue;
            // A THROTTLED POOL IS SKIPPED, NOT RETRIED. Its budget is gone;
            // the next candidate is the answer.
            if (freeQuota.isThrottled(p.name, '*')) continue;
            // Does this caller have a usable key here at all? (No slot is
            // spent — this is a ranking pass, not an attempt.)
            if (this._keyCandidates(p.id, preferredModel, options.userId, options.keyScopes).length === 0) continue;
            out.push({ provider: p, name: p.name, model: preferredModel });
        }

        // IMAGE ATTACHMENTS: skip providers whose default model is known
        // text-only (deepseek-chat, groq's llama, mistral-large …). Fail-open
        // if the filter empties the list — same law as every other filter.
        let visionBlockedAny = false;
        if (options.vision) {
            const ok = out.filter(c => {
                const m = c.model ? freePools.modelOf(c.model) : null;
                if (m && m.provider_id === c.name) return !!m.vision;
                return providerVisionOk(c.name, c.model);
            });
            if (ok.length) out = ok;
            else if (out.length) console.log('[ROUTE] no vision-capable cloud default known — trying all (fail-open)');
        }

        const scored = out.map(c => {
            const built = routeFactors.computeFactors({
                latMs: freeHealth.poolHealth(c.name).ewma_latency_ms,
                tps: null, unknownTps: (this._routeCfg && this._routeCfg.unknown_tps) || 8,
                okRate: this._cloudOkRate(c.name),
                qualityScore: this._qualityOf(c.model),
                // cloud candidates carry measured quality too — a priced
                // model that benchmarks badly must not outrank a donated
                // one that benchmarks well (plan A2)
                qualityMeasured: this._qualityMeasured(c.model),
                // same wisdom term; the provider name is the key the eval
                // receipt parser produces for a cloud answer, so the rows
                // line up. No match -> null -> inert.
                qualityWisdom: this._qualityWisdom(c.model, c.name, options.bucket),
                free: this._isFreeCloud(c.name, c.model),
                priceUsd: this._cloudPriceUsd(c.name),
                isLocal: false, isPeer: false, isPublicPeer: false,
                hubLoc: null, nodeLoc: null,
                contextOk: null,
                toolsOk: this._cloudToolsOk(c.name, c.model, options),
                semantic: null,
                trustScore: 0,
                quota: this._cloudQuotaSignals(c.name),
                affinity: null,
            });
            let score = routeFactors.scoreWith(weights, built.factors);
            // ── YOUR OWN KEY IS YOUR OWN BUSINESS ───────────────────────────
            // If the CALLER brought this key, it is the one they meant to use:
            // their money, their latency, their data, and it keeps the hive's
            // free capacity for everybody else. So a cloud candidate backed by
            // a key the caller OWNS gets a decisive bonus.
            //
            // This is a PREFERENCE, not a gate: the candidate still had to
            // pass every gate (privacy, capability, quota, cost, retention)
            // to be in the list at all, and a failing provider still falls
            // through to the next candidate. Without it, a caller's own key
            // would almost never be chosen in balanced mode — the free bees
            // outrank every cloud — which would make 'bring your own key'
            // meaningless in exactly the mode people use by default.
            const ownKey = this._callerOwnsKey(c, preferredModel, options);
            if (ownKey) { score += AIRouter.PERSONAL_KEY_BONUS; }
            const roundF = {};
            for (const k of routeFactors.FACTORS) roundF[k] = Number(built.factors[k].toFixed(3));
            return {
                provider: c.provider, name: c.name, model: c.model,
                score, factors: roundF,
                dbg: {
                    provider: c.name, model: c.model || 'default',
                    free: this._isFreeCloud(c.name, c.model),
                    reliability: built.factors.reliability,
                    quota: built.factors.quota,
                    latency_ms: freeHealth.poolHealth(c.name).ewma_latency_ms,
                    // the reason a candidate won, in words — the dry-run
                    // shows it, so a surprising choice can be explained.
                    personal_key: ownKey || null,
                    factors: roundF,
                },
            };
        });
        scored.sort((a, b) => b.score - a.score);
        return { candidates: scored, visionBlockedAny };
    }

    // Account provider-reported usage against the key's daily token budget.
    // Fire-and-forget: a missing `usage` block simply counts nothing extra.
    //
    // WHO spent it matters: the owner's own traffic and the hive's traffic on
    // the owner's key are counted APART, because that split is what makes
    // '2% of my daily tokens' a measurable number (lib/key-share.js).
    _noteProviderSpend(key, res, options = {}, userId = null) {
        try {
            if (!res || !res.ok) {return;}
            // ONE shape: a provider's raw usage is SNAKE, the hub's own
            // accounting objects are CAMEL, and reading one with the other's
            // field names is how a reply's SIZE became zero (undefined +
            // undefined is NaN, and the spend window refuses to count a NaN).
            const raw = (res.data && res.data.usage) || res.usage || null;
            const counted = usageShape.normalizeUsage(raw);
            const total = counted.totalTokens;
            const isOwner = keyShare.isOwnerCaller(key, userId, options.keyScopes);
            keyShare.noteSpend(key.id, total, { isOwner });
            // THE DURABLE COUNTERS. The in-memory window is the LIVE truth and
            // it resets on restart; these are the LONG-TERM truth — and they
            // were never written by anything, so the donor's usage door showed
            // `totals: {requests: 0, tokens: 0}` for every key, for ever.
            this._noteDurableSpend(key.id, total);
        } catch (_e) { /* accounting never breaks a reply */ }
    }

    /**
     * The durable spend counters on ai_keys (requests · tokens · last used).
     *
     * FIRE-AND-FORGET: a reply must never wait on a counter, and a lost
     * counter is survivable (the live window still has the truth). A failure
     * here is a missing number, never a missing reply.
     */
    _noteDurableSpend(keyId, tokens) {
        try {
            if (!this.pool || keyId == null) {return;}
            this.pool.query(
                'UPDATE ai_keys SET total_requests = COALESCE(total_requests,0) + 1, '
                + 'total_tokens_used = COALESCE(total_tokens_used,0) + $2, last_used_at = NOW() '
                + 'WHERE id = $1',
                [keyId, tokens || 0]
            ).catch(() => {});
        } catch (_e) { /* accounting never breaks a reply */ }
    }

    async routeToProvider(providerName, model, messages, streamToRes, options = {}) {
        const provider = this.providers.get(providerName);
        if (!provider) {
            return { ok: false, error: `Unknown provider: ${providerName}` };
        }

        const keyPair = this.selectKey(provider.id, model, options.userId, options.keyScopes);
        if (!keyPair) {
            return { ok: false, error: `No available keys for provider: ${providerName}` };
        }

        try {
            return await this.circuitBreaker.execute(providerName, async () => {
                const client = new ProviderClient(keyPair.key, keyPair.provider);
                const res = await client.makeRequest(model, messages, streamToRes, options);
                this._noteProviderSpend(keyPair.key, res);
                return res;
            });
        } catch (err) {
            return { ok: false, error: err.message, circuitBreakerOpen: this.circuitBreaker.isOpen(providerName) };
        }
    }

    // Get all available LLM endpoints (env var + registered nodes)
    // `opts` is dial's `{ haveVpn }`, threaded through so a CALLER THAT
    // ALREADY KNOWS (and a test) can state whether this box has a tunnel —
    // instead of the answer depending on whether the machine running the
    // code happens to have tailscale up. Absent ⇒ dial does its live
    // interface scan, byte-identical to before this parameter existed.
    getAllEndpoints(opts) {
        const endpoints = [...this.localEndpoints];
        // This box can appear TWICE: env/discovery localhost entries AND as a
        // registered node (lan_ip:port) — the same physical llama-server split
        // across two stick-identities (warm affinity never latches). Keep the
        // localhost form; drop node duplicates that point at THIS machine.
        const localPorts = new Set();
        for (const e of this.localEndpoints) {
            try {
                const u = new URL(e.url);
                if (u.hostname === 'localhost' || u.hostname === '127.0.0.1' || u.hostname === '::1') {
                    localPorts.add(u.port || '80');
                }
            } catch (_e) { /* unparsable discovery entry */ }
        }
        let myIps = new Set();
        try {
            const ifaces = require('os').networkInterfaces();
            for (const list of Object.values(ifaces)) {
                for (const i of (list || [])) myIps.add(i.address);
            }
        } catch (_e) { /* no interfaces? keep both entries */ }
        // Add LLMs from registered nodes
        if (this.orchestrator) {
            const now = Date.now();
            for (const [nodeId, node] of this.orchestrator.nodes) {
                if (node.status !== 'online') continue;
                const hb_age = now - (node.last_heartbeat || 0);
                if (hb_age > 180000) continue; // stale (3+ min)
                for (const m of (node.local_models || [])) {
                    if (m.locked) continue; // keyed LLM (api-key) — visible in
                    // `hivv nodes` but unusable: peers can't auth either
                    // An embedder answers vectors, not chats — never a
                    // chat/completions target (nomic-embed-text on ashy).
                    if (AIRouter.isEmbedModel(m.model || m.name)) continue;
                    // WHICH ADDRESS — see lib/dial.js. The LAN ip was the ONLY
                    // thing ever dialled here, and khoji's lan_ip answers *No
                    // route to host* while its tunnel answers in 5ms: an online
                    // bee with 3 models, 185 attempts, 183 failures and a
                    // structural 0 in `hivv stats`. VPN only when both ends
                    // have one; a hive with no tailscale is unchanged.
                    const addrs = dialLib.dialUrls(node, opts);
                    const ip = addrs[0];
                    if (!ip) continue;
                    const port = m.port || 8080;
                    if (myIps.has(ip) && localPorts.has(String(port))) continue; // = a localhost entry above
                    const url = `http://${ip}:${port}/v1/chat/completions`;
                    // Don't duplicate if already in localEndpoints
                    if (!endpoints.find(e => e.url === url)) {
                        endpoints.push({
                            url,
                            // The bee's OTHER address, tried when this one fails
                            // at the CONNECTION level (see the catch in
                            // tryLocalAI): tunnel-down-but-LAN-alive, and the
                            // reverse, both recover without a restart.
                            altUrls: addrs.slice(1).map(a => `http://${a}:${port}/v1/chat/completions`),
                            name: `${node.name || nodeId}:${port}`,
                            provider: m.provider || 'local',
                            nodeId,
                            model: m.model
                        });
                    }
                }
            }
        }
        return endpoints;
    }

    async tryLocalAI(messages, streamToRes, options = {}) {
        // NO single timeout here on purpose. The base lives in
        // _localTimeoutMs(options, st) and each candidate gets its own budget
        // sized to the prompt and to what that pair has actually measured —
        // one hard number for every bee is the bug that starved yalla.
        const preferredName = options.preferredName;
        const stream = options.stream !== false;
        let targets = this.getAllEndpoints();
        if (preferredName) {
            const pLower = preferredName.toLowerCase();
            const matched = this.localEndpoints.filter(l => 
                (l.name && l.name.toLowerCase() === pLower) || 
                (l.provider && l.provider.toLowerCase() === pLower)
            );
            if (matched.length > 0) targets = matched;
        }

        // K4: privacy 'self' — only hub-local endpoints (no nodeId) and the
        // caller's own bees survive. Applied AFTER the preferred-name pin so
        // a pin can never reach around it.
        if (options.privacy === 'self') {
            targets = this.filterSelfTargets(targets, options.keyScopes);
        }

        // MODEL PINNING for local bees. Every bee serves exactly one model, so
        // the requested `model` used to be ignored for local endpoints — a
        // client asking for "gemma-4-E2B" could still be handed the 0.5B model
        // on the next bee, which answers long prompts with a safety refusal
        // ("I'm sorry, but I can't assist with that"). If the requested model
        // matches at least one advertised local model, restrict the candidate
        // set to those matches. No match → keep every candidate (unchanged
        // behaviour for "auto", "gpt-4o", unknown names, ...).
        const preferredModel = options.preferredModel;
        if (preferredModel && !preferredName) {
            const want = String(preferredModel).toLowerCase();
            if (want && want !== 'auto') {
                const matched = targets.filter(t => t.model && String(t.model).toLowerCase().includes(want));
                if (matched.length > 0) {
                    targets = matched;
                    console.log(`[ROUTE] model pin "${preferredModel}" → ${matched.length} candidate(s): ${matched.map(m => `${m.name}:${m.model}`).join(', ')}`);
                }
            }
        }

        // HIVV OS §2: pluggable routing modes. 'balanced' keeps the measured
        // tokens/sec epsilon-greedy behavior (HIVV_PLAN #7); quality/fast/cost/
        // trusted/private re-score the same candidates. Unknown/slow bees still
        // get exploration jitter so everyone stays warm.
        // rough prompt size (tokens ≈ chars/4) — big prompts care about
        // PROMPT speed (cold 5k-token OpenCode system prompts = 15-45s),
        // not generation tps. Feeds _scoreTargets' big-prompt formula AND the
        // adaptive timeout below, which is why it is computed for EVERY path
        // now, not only the one that re-orders candidates: a pinned candidate
        // still needs a budget sized to the prompt it is about to receive.
        // estimateTokens, not JSON.stringify: a base64 image would count its
        // whole data-URL as prompt text and distort both by orders of magnitude.
        options.promptEst = estimateTokens(messages);
        const mode = (options.route && options.route.mode) || 'balanced';
        if (!preferredName) {
            targets = await this._orderByMode(targets, mode, options);
        }

        // The measurement map the RANKING scored from — recomputed here rather
        // than shared, because options outlives a single call (the tool loop
        // re-enters routeWithFailover) and a memoised map would go stale
        // exactly as long as a conversation runs.
        const measured = this._measuredStats();

        // ADDRESS RETRY — one bee, more than one way to reach it (lib/dial.js).
        // A CONNECTION-level failure on the address we chose first (refused,
        // no route, DNS) is retried against the bee's other address before the
        // bee is written off. This is what makes reachability work with OR
        // without a tunnel instead of requiring the right one to be up:
        //   · tunnel up, LAN dead   → primary fails, alt (100.x) is tried;
        //   · tunnel up, LAN alive  → primary is the tunnel, alt is the LAN;
        //   · no tunnel anywhere    → altUrls is empty, one candidate, and the
        //     loop is byte-for-byte the behaviour before this existed.
        //
        // ONLY connection failures retry. An HTTP answer means the address was
        // RIGHT (nothing a second address could fix) and an abort means we are
        // out of budget — spending a second full budget on the same prompt
        // would double the user's worst-case stall for a guess.
        const _work = targets.slice();
        for (let _wi = 0; _wi < _work.length; _wi++) {
            const local = _work[_wi];
            // SPARE TIME GUARD: Check if the owner is actually using this node.
            // We measure the latency of a model lookup. If < 300ms -> IDLE (Donate it!).
            // If > 1500ms -> BUSY (Reserve time for the owner, don't donate).
            const spareHealth = this.spareTimeTracker?.get(local.url);
            if (spareHealth && !spareHealth.idle && local.allowDonation !== false) {
                console.log(`[SPARE-TIME] Skipping ${local.name}: Owner is using it (${spareHealth.latency}ms). Reserving GPU time.`);
                continue;
            }

            // Declared OUTSIDE the try: the catch reports this number, and a
            // `const` inside the try is not in scope there — naming it in the
            // handler threw a ReferenceError, so the very record that would
            // have shown "our budget expired" was the one that got lost.
            let budgetMs = options.timeout || 15000;
            // STREAM-TERMINATION STATE for THIS candidate — declared OUTSIDE
            // the try for the same reason as budgetMs: the catch must be able
            // to close a stream the try opened, and a `const` inside the try
            // is not in scope there.
            //
            // clientOpen is the line in the sand: once ANY byte has been
            // written to the client the response is committed (headers are
            // on the wire) and failover can only mash a second bee's answer
            // onto a half-delivered one — on a raw response it cannot even
            // do that (setHeader-after-send throws). Until then, rotation is
            // free.
            let clientOpen = false;
            let sawFinishReason = false;
            // The deadline the FIRST frame is held to (the cold extension
            // lives here, not in _localTimeoutMs, so every existing budget
            // pin — the ladder, the prompt sizing, the warm cache — stays
            // exactly as it was).
            let firstFrameMs = budgetMs;
            // Whether an upstream frame ever ARRIVED (even one this loop
            // dropped): it says which deadline was armed when an abort fired
            // — the first-frame timers before it, the per-chunk idle timer
            // after it — so the recorded latency names the wait we actually
            // made.
            let firstChunkSeen = false;
            // THE ONE EXIT for a stream that has opened: whatever the client
            // needs to see the answer as COMPLETE — the optional stats frame,
            // a finish_reason frame synthesized when the upstream died
            // without ever sending one, then `data: [DONE]`, then end. A
            // stream that ends bare is a stream a strict client (OpenCode)
            // rejects and retries: "OpenAI Chat stream ended without
            // finish_reason" — the retry that cost the cold run ~20s
            // (2026-12-13 retest).
            const _closeStream = (statsLine) => {
                if (!clientOpen) return;
                try {
                    // stats first, then the finish, then [DONE] — the same
                    // order a HEALTHY upstream produces (its finish frame is
                    // forwarded during the loop, stats and [DONE] follow), so
                    // a client cannot tell a synthesized terminator from a
                    // real one by position.
                    if (statsLine) streamToRes.write(statsLine + '\n\n');
                    if (!sawFinishReason) {
                        streamToRes.write('data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n');
                    }
                    streamToRes.write('data: [DONE]\n\n');
                    streamToRes.end();
                } catch (_e) { /* client already gone */ }
            };
            try {
                const controller = new AbortController();
                // Per-candidate budget. _statFor reads the SAME map the ranking
                // scored from, so the bee that won the score is the bee whose
                // speed the budget was sized with.
                const pairKey = this.stickyKeyFor(local);
                const st = this._statFor(measured, this._routeLabel(local), pairKey);
                budgetMs = this._localTimeoutMs(options, st);
                // COLD FIRST FRAME — read BEFORE _noteAttempt, which is what
                // marks this pair as attempted for the rest of the boot.
                firstFrameMs = this._firstFrameMs(budgetMs, pairKey);
                // BEFORE the fetch: a timeout, a refusal and a success all reset
                // the starvation clock, so a candidate that cannot answer waits
                // its turn like any other instead of monopolising every request.
                this._noteAttempt(pairKey);
                const timer = setTimeout(() => controller.abort(), firstFrameMs);

                const lastUserMessage = messages.filter(m => m.role === 'user').pop();
                const messageText = lastUserMessage?.content || '';

                // If no model specified, try to get available models from the endpoint
                let modelName = local.model;
                if (!modelName && local.url.includes('/v1/')) {
                    try {
                        // Construct the models URL - handle both chat/completions and models endpoints
                        let modelsUrl = local.url;
                        if (modelsUrl.includes('/chat/completions')) {
                            modelsUrl = modelsUrl.replace('/chat/completions', '/models');
                        } else if (modelsUrl.includes('/completions')) {
                            modelsUrl = modelsUrl.replace('/completions', '/models');
                        } else if (!modelsUrl.includes('/models')) {
                            // If URL doesn't have /models, append it
                            modelsUrl = modelsUrl.replace('/v1/', '/v1/models');
                        }
                        const modelsResp = await fetch(modelsUrl, { signal: controller.signal });
                        if (modelsResp.ok) {
                            const modelsData = await modelsResp.json();
                            const models = modelsData.data || modelsData.models || [];
                            if (models.length > 0) {
                                // Sanitize model name — truncate long HuggingFace GGUF paths, use clean ID/name
                                let rawName = models[0].id || models[0].name || 'local';
                                // Truncate HuggingFace cache paths (>100 chars means full file path)
                                if (rawName.length > 100) {
                                    // Extract last part after final / 
                                    const parts = rawName.split('/');
                                    const shortName = parts[parts.length - 1];
                                    modelName = shortName.replace(/\.(gguf|bin|safetensors)$/i, '');
                                } else {
                                    modelName = rawName;
                                }
                                local.model = modelName;
                            }
                        }
                    } catch (e) {
                        // Ignore model fetch errors
                    }
                }

                // SMART TOKEN BUDGET — see _budgetTokens() below for the
                // full explanation. Replaces the old hardcoded 14k/2048 caps
                // that truncated every OpenCode coding response.
                const budget = _budgetTokens(messages, {
                    modelName,
                    requestedMax: options.gen?.max_tokens,
                    contextWindow: options.contextWindow,
                });
                const safeMaxTokens = budget.maxTokens;
                const trimmedMessages = budget.messages;

                // Start the latency clock BEFORE the fetch. For non-streaming
                // responses `await fetch` only resolves once the backend has
                // finished generating, so starting the clock after the fetch
                // would record elapsed≈0 and poison fast-mode routing (a genuinely
                // fast local bee would look like it has unknown latency).
                const startTime = Date.now();
                let response;
                if (local.url.includes('/v1/')) {
                    // Convert models URL to chat completions URL
                    let chatUrl = local.url;
                    if (chatUrl.includes('/models')) {
                        chatUrl = chatUrl.replace('/models', '/chat/completions');
                    }
                    
                    // THINKING IS NEVER FORCED OFF ON A TOOL-RESULT ROUND: the
                    // Gemma 4 canonical template opens a turn after tool_response
                    // ONLY when enable_thinking is true ('<|channel>thought');
                    // with thinking off the prompt ends at '</tool_response|>'
                    // with no marker and the bee often replies EMPTY (0/6 usable
                    // vs 6/6 with thinking on — yalla 2026-12-07). Fast mode
                    // still applies to every other round.
                    const _lastMsg = trimmedMessages[trimmedMessages.length - 1];
                    const _toolResultRound = !!_lastMsg && _lastMsg.role === 'tool';
                    const requestBody = {
                        model: modelName || 'local',
                        messages: trimmedMessages,
                        max_tokens: safeMaxTokens,
                        stream: stream,
                        chat_template_kwargs: { enable_thinking: (options.gen?.thinking || _toolResultRound) ? true : false }
                    };
                    if (options.gen?.temperature != null) requestBody.temperature = options.gen.temperature;
                    if (options.gen?.top_p != null) requestBody.top_p = options.gen.top_p;
                    if (options.gen?.frequency_penalty != null) requestBody.frequency_penalty = options.gen.frequency_penalty;
                    if (options.gen?.presence_penalty != null) requestBody.presence_penalty = options.gen.presence_penalty;
                    if (options.gen?.stop) requestBody.stop = options.gen.stop;
                    if (options.tools) { requestBody.tools = options.tools; }
                    if (options.toolChoice != null) { requestBody.tool_choice = options.toolChoice; }

                    response = await fetch(chatUrl, {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify(requestBody),
                        signal: controller.signal
                    });
                } else {
                    response = await fetch(local.url, {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({ message: messageText }),
                        signal: controller.signal
                    });
                }

                clearTimeout(timer);

                if (!response.ok) {
                    this.perf?.record({ node: this._routeLabel(local), model: AIRouter._prettyModel(local.model), ok: false });
                    // READ THE BODY BEFORE MOVING ON. A context overflow is
                    // the client's prompt being too big, not the bee being
                    // broken — and it is a DIFFERENT answer than "this
                    // provider is unavailable". Swallowing it (as the old
                    // `continue` did) made every bee fail identically and
                    // produced the misleading "All providers unavailable".
                    let errBody = '';
                    try { errBody = await response.text(); } catch (_e) { /* body already consumed */ }
                    if (isContextOverflow(response.status, errBody)) {
                        console.warn(`[ROUTER] context overflow at ${this._routeLabel(local)}: ${errBody.slice(0, 300)}`);
                        // Tell the truth to the client instead of trying
                        // every other bee — they all have the same limit.
                        streamToRes.statusCode = 413;
                        streamToRes.setHeader('Content-Type', 'application/json');
                        streamToRes.end(JSON.stringify({
                            error: {
                                message: 'Prompt exceeds the model context window',
                                type: 'exceed_context_size_error',
                                detail: errBody.slice(0, 500),
                                hint: 'Shorten the conversation, or raise the model\'s context window.',
                            }
                        }));
                        return { ok: false, error: 'Prompt exceeds the model context window', contextOverflow: true, status: 413 };
                    }
                    continue;
                }

                // BODY DEADLINE — headers are not an answer. A busy
                // llama-server accepts (200), writes its SSE headers, then
                // sits on a full slot for minutes: the old code cleared its
                // timer at the headers and waited forever (live repro
                // 2026-12-05 — provider frame received, then 45s of silence,
                // client hung). NOTHING has been written to the client yet,
                // so a stall here can still fail over to the next candidate.
                // Held to firstFrameMs: this is where a cold model load
                // lives (request → first frame), and it must not be cut off
                // at the plain generation budget.
                const bodyTimer = setTimeout(() => controller.abort(), firstFrameMs);
                const reader = response.body.getReader();
                let firstChunk;
                try {
                    firstChunk = await reader.read();
                } finally {
                    clearTimeout(bodyTimer);
                }
                if (!firstChunk || firstChunk.done) {
                    // 200 with an empty body is not an answer either.
                    this.perf?.record({ node: this._routeLabel(local), model: AIRouter._prettyModel(local.model),
                                        ok: false, timeout: true, latencyMs: firstFrameMs });
                    console.log(`Local ${local.name} (${local.url}) sent headers then no data — failing over`);
                    continue;
                }
                firstChunkSeen = true;

                const routeNode = this._routeLabel(local);
                const routeModel = AIRouter._prettyModel(modelName || local.model || 'local');
                options.onRoute?.({ node: routeNode, model: routeModel, via: 'direct' });
                liveBus.emitRouting({ node: routeNode, model: routeModel, via: 'direct', mode: options.route && options.route.mode });
                emitObs({
                    kind: 'routing.decided', source: 'router',
                    ids: options.trace ? { trace_id: options.trace.trace_id, span_id: options.trace.span_id } : {},
                    attrs: { via: 'direct', node: routeNode, model: routeModel, route_mode: (options.route && options.route.mode) || undefined },
                });

                // THE RESPONSE COMMITS HERE — and only here. Everything
                // (headers, the provider marker, the receipt) used to be
                // written the moment the FIRST upstream chunk arrived, which
                // committed the response before the stream had proven it could
                // answer: a bee that then died with no frames left the client
                // with a bare stream (the provider frame was the only thing it
                // ever saw), and every later candidate threw on
                // setHeader-after-send, so failover was structurally unable to
                // save it. Lazy opening keeps rotation free until a REAL frame
                // reaches for the wire.
                const providerName = local.name || local.model || 'unknown';
                const openClient = () => {
                    if (clientOpen) return;
                    clientOpen = true;
                    streamToRes.setHeader('X-AI-Provider', local.model || local.name);
                    streamToRes.setHeader('X-Hivv-Answered-By', `${routeNode}/${routeModel} (direct)`);
                    // The physical-horizon verdict (the edge/horizon problem):
                    // warn whenever this answer leaves walkable, verifiable space.
                    const hor1 = horizonLib.classify({
                        isLocal: this._isLocalUrl(local.url),
                        isPeer: !!local.nodeId,
                        isPrivatePath: this._isPrivateAddress(this._addressOf(local, this._nodeForTarget(local))),
                        nodeLoc: (this._nodeForTarget(local) || {}).location || null,
                        hubLoc: this._hubLocation(),
                    });
                    try { streamToRes.setHeader('X-Hivv-Horizon', horizonLib.header(hor1)); } catch (_e) {}
                    // Signed route receipt (Phase 6): attribution only — the
                    // stream has not produced an answer body yet. The horizon
                    // verdict is INSIDE the signature — unstrippable.
                    try {
                        const rcpt = identityLib.routeReceiptHeader({
                            answeredBy: `${routeNode}/${routeModel} (direct)`,
                            transport: 'direct',
                            horizon: hor1,
                        });
                        if (rcpt) streamToRes.setHeader('X-Hivv-Receipt', rcpt);
                    } catch (_e) {}
                    if (options.policyReceipt) { try { streamToRes.setHeader('X-Hivv-Policy', options.policyReceipt); } catch (_e) {} }
                    streamToRes.setHeader('Content-Type', 'text/event-stream');
                    streamToRes.setHeader('Cache-Control', 'no-cache');
                    streamToRes.setHeader('Connection', 'keep-alive');
                    streamToRes.setHeader('X-Accel-Buffering', 'no'); // Disable nginx buffering

                    // Provider info as the FIRST SSE event (so the client knows
                    // which node is responding).
                    // X-Hivv-Plain:1 suppresses custom frames for strict OpenAI clients (OpenCode).
                    if (!options.plainStream) {
                        streamToRes.write(`data: {"hivv_provider":"${providerName}"}\n\n`);
                    }
                };

                const decoder = new TextDecoder();
                let totalTokens = 0;
                // TTFT: the instant the FIRST word reaches the client. Distinct
                // from startTime→done (which is the whole reply) — this is the
                // number the routing latency factor ranks on.
                let firstTokenAt = 0;
                // THINKING METRICS — counted here, BEFORE the reasoning strip
                // below, so the live stream reports that a bee thought (and how
                // long / how much) even when the TEXT is withheld from the
                // client. The text belongs to the requester; the numbers are
                // public. thinkStartAt opens the phase, thinkDone closes it
                // exactly once — reasoning and content can interleave.
                let thinkStartAt = 0;
                let thinkTokens = 0;
                let thinkDone = false;
                const _emitThinkDone = () => {
                    if (thinkDone || !thinkStartAt) return;
                    thinkDone = true;
                    liveBus.emitThinking({
                        phase: 'done', node: routeNode, model: routeModel,
                        via: 'direct', mode: options.route && options.route.mode,
                        ms: Date.now() - thinkStartAt, tokens: thinkTokens,
                    });
                };
                // Bounded sample of the actual answer text — the quality gate at
                // stream end must never become a memory problem for long outputs.
                let qualityBuf = '';
                let backendTps = 0;
                let promptTps = 0;
                // How much of the prompt the bee ALREADY had (cache_n) and how
                // much it actually processed (prompt_n) — llama.cpp reports both
                // on the timings object, which appears on the streaming and the
                // non-streaming path alike (usage.prompt_tokens_details does
                // not). This is the warm/cold split the budget reads.
                let promptTokensSeen = 0;
                let cachedTokensSeen = 0;
                // SSE lines can split across TCP reads — buffer partial lines or the
                // finish_reason chunk arrives as two broken fragments and strict
                // clients (OpenCode) see a stream that "ended without finish_reason".
                let lineBuf = '';

                const emitLine = (line) => {
                    if (!line.trim()) return;
                    let outputLine = line;

                    // If this is an SSE data frame, check & sanitize model name
                    if (line.startsWith('data: ') && !line.includes('[DONE]')) {
                        try {
                            const parsed = JSON.parse(line.slice(6));
                            // Sanitize model name — remove long HuggingFace cache paths
                            if (parsed.model && (parsed.model.length > 50 || parsed.model.includes('/models--'))) {
                                const parts = parsed.model.split('/');
                                parsed.model = parts[parts.length - 1].replace(/\.(gguf|bin|safetensors)$/i, '');
                                if (parsed.model.length > 40) {
                                    parsed.model = parsed.model.slice(-35);
                                }
                            }
                            // Also sanitize model in choices
                            if (parsed.choices) {
                                for (const choice of parsed.choices) {
                                    if (choice.model && (choice.model.length > 60 || choice.model.includes('huggingface') || choice.model.includes('.cache'))) {
                                        const parts = choice.model.split('/');
                                        choice.model = parts[parts.length - 1].replace(/\.(gguf|bin|safetensors)$/i, '');
                                    }
                                }
                            }
                            // NOTE: outputLine is stringified AFTER the thinking-off
                            // sanitization below — stringifying here (before the
                            // deletes) made that sanitize dead code: the mutation
                            // never reached the wire.

                            // Count tokens after sanitization
                            if (parsed.choices?.[0]?.delta?.content) {
                                totalTokens++;
                                if (!firstTokenAt) firstTokenAt = Date.now();
                                if (qualityBuf.length < 4000) qualityBuf += parsed.choices[0].delta.content;
                                // The answer has begun — whatever the bee was
                                // thinking about, it is finished thinking.
                                _emitThinkDone();
                            }
                            if (parsed.timings) {
                                backendTps = parsed.timings.predicted_per_second || 0;
                                if (parsed.timings.prompt_per_second > 0) promptTps = parsed.timings.prompt_per_second;
                                const pN = Number(parsed.timings.prompt_n) || 0;
                                const cN = Number(parsed.timings.cache_n) || 0;
                                if (pN + cN > 0) { promptTokensSeen = pN + cN; cachedTokensSeen = cN; }
                            }

                            // THINKING: observed BEFORE the strip, because what
                            // the live stream reports is what the bee DID — a
                            // reasoning frame is a fact about the node whether or
                            // not the client asked to read it. First frame opens
                            // the phase; every frame counts.
                            const choice = parsed.choices?.[0];
                            const _rc = choice?.delta?.reasoning_content;
                            if (_rc) {
                                if (!thinkStartAt) {
                                    thinkStartAt = Date.now();
                                    liveBus.emitThinking({
                                        phase: 'start', node: routeNode, model: routeModel,
                                        via: 'direct', mode: options.route && options.route.mode,
                                    });
                                }
                                thinkTokens += 1;
                                // Content begins → the thinking phase is over.
                                if (choice?.delta?.content) _emitThinkDone();
                            }

                            // STRIP REASONING: Gemma4 includes "reasoning_content" which explodes VRAM and delays response.
                            // We filter it out so users get fast, direct answers instead of reading thinking logs.
                            // If a chunk ONLY has reasoning (no actual content), skip it entirely.
                            if (choice && !choice.delta?.content && choice.delta?.reasoning_content) {
                                // Skip reasoning-only chunks — they're invisible overhead to the client
                                // UNLESS the user explicitly requested thinking mode
                                if (!(options.gen?.thinking)) {
                                    return;
                                }
                            }

                            // Also sanitize: remove reasoning_content from output even if content exists
                            // UNLESS thinking mode is on
                            if (!(options.gen?.thinking)) {
                                if (choice?.delta?.reasoning_content !== undefined) {
                                    delete choice.delta.reasoning_content;
                                }
                            }

                            // THE FINISH — counted only now, AFTER the drop
                            // above: a frame this loop throws away must not
                            // claim the stream terminated for the client, and a
                            // stream that never carries a forwarded finish frame
                            // is the one strict clients (OpenCode) reject as
                            // "ended without finish_reason".
                            if (choice?.finish_reason) sawFinishReason = true;

                            // Stringify LAST: every mutation above (model-name
                            // sanitize, the reasoning strip) has to happen before
                            // this line, or the frame written to the client is the
                            // pre-sanitize one and the deletes above never reach
                            // the wire.
                            outputLine = 'data: ' + JSON.stringify(parsed);
                        } catch {}
                    } else if (line.startsWith('data: ')) {
                        // [DONE] or other marker — don't forward upstream's [DONE]; the
                        // hub writes its own after the stats frame.
                        if (line.includes('[DONE]')) return;
                    } else {
                        // Non-SSE line — could be a complete JSON response (tool_calls come in non-streaming)
                        try {
                            const parsed = JSON.parse(line);
                            // Non-streaming body: the finish lives on choices[0]
                            // of the message shape — same law as the delta shape.
                            if (parsed.choices?.[0]?.finish_reason) sawFinishReason = true;
                            if (parsed.choices?.[0]?.delta?.content) {
                                totalTokens++;
                                if (!firstTokenAt) firstTokenAt = Date.now();
                                if (qualityBuf.length < 4000) qualityBuf += parsed.choices[0].delta.content;
                            } else if (parsed.choices?.[0]?.message?.content) {
                                // NON-STREAMING answer: one JSON body, no deltas.
                                // Without this branch the reply counted ZERO tokens
                                // (so it contributed no speed signal at all) and
                                // never set a TTFT. For a non-streaming reply the
                                // body arriving IS the first visible token — that
                                // is the honest TTFT for this transport.
                                const txt = parsed.choices[0].message.content;
                                if (txt) {
                                    totalTokens += Math.max(1, Math.round(String(txt).length / 4));
                                    if (!firstTokenAt) firstTokenAt = Date.now();
                                    if (qualityBuf.length < 4000) qualityBuf += String(txt);
                                }
                            }
                            if (parsed.timings) {
                                backendTps = parsed.timings.predicted_per_second || 0;
                                // PROMPT THROUGHPUT on the NON-STREAMING path too.
                                // /api/chat defaults to stream:false, so reading it
                                // only off the streaming branch meant prompt_tps —
                                // the adaptive timeout's only input — was never
                                // recorded for most of this hive's traffic, and a
                                // restart then had nothing to rehydrate it from.
                                if (parsed.timings.prompt_per_second > 0) promptTps = parsed.timings.prompt_per_second;
                                const pN2 = Number(parsed.timings.prompt_n) || 0;
                                const cN2 = Number(parsed.timings.cache_n) || 0;
                                if (pN2 + cN2 > 0) { promptTokensSeen = pN2 + cN2; cachedTokensSeen = cN2; }
                            }
                            // Preserve tool_calls — wrap as SSE frame so parseSSE() can extract them
                            if (parsed.choices?.[0]?.message?.tool_calls) {
                                if (!firstTokenAt) firstTokenAt = Date.now();
                                outputLine = 'data: ' + JSON.stringify(parsed);
                            }
                        } catch {}
                    }
                    // THE FIRST REAL FRAME opens the response (headers +
                    // provider marker — see openClient). Until this line the
                    // candidate can still be rotated away from.
                    openClient();
                    // SSE events are separated by a BLANK line — spec-compliant
                    // decoders (OpenCode, OpenAI SDKs) treat the whole stream as one
                    // event otherwise, concatenating every JSON payload.
                    streamToRes.write(outputLine + '\n\n');
                };

                // IDLE DEADLINE — a stream that STOPS mid-answer is as dead as
                // one that never started. Re-arm on every chunk: a stuck bee
                // aborts into the catch (recorded as a timeout, EWMA-penalised)
                // instead of holding the client's socket open forever.
                let idleTimer = setTimeout(() => controller.abort(), budgetMs);
                let pendingChunk = firstChunk;
                while (true) {
                    const chunk = pendingChunk || await reader.read();
                    pendingChunk = null;
                    if (chunk.done) {break;}
                    clearTimeout(idleTimer);
                    idleTimer = setTimeout(() => controller.abort(), budgetMs);
                    const textChunk = lineBuf + decoder.decode(chunk.value, { stream: true });
                    const lines = textChunk.split('\n');
                    lineBuf = lines.pop(); // keep the trailing partial line for the next read
                    for (const line of lines) emitLine(line);
                }
                clearTimeout(idleTimer);
                if (lineBuf) emitLine(lineBuf); // flush the final partial line
                // A reasoning-ONLY answer never saw a content frame, so close the
                // thinking phase here or the feed would show a bee still thinking
                // forever. No-op when content already closed it.
                _emitThinkDone();

                // THE DEAD-STREAM LAW — a stream that produced NOTHING never
                // opened the client (openClient is lazy), so the response is
                // still un-committed and the NEXT candidate can take the
                // request. This is the fast fail: the upstream has already
                // closed, so rotation costs no budget at all — and the client
                // never sees a bare stream end. Before this, the provider
                // marker alone committed the response, this loop wrote
                // [DONE] regardless of finish_reason, and a strict client
                // read the result as "stream ended without finish_reason"
                // and retried the whole request (~20s, 2026-12-13 retest).
                if (!clientOpen) {
                    const deadMs = Math.round(Date.now() - startTime);
                    this.perf?.record({ node: routeNode, model: routeModel,
                                        ok: false, latencyMs: deadMs });
                    console.log(`Local ${local.name} (${local.url}): stream ended with no frames — rotating to the next candidate`);
                    continue;
                }

                // Calculate tokens/sec
                const elapsed = (Date.now() - startTime) / 1000;
                const tokensPerSec = backendTps > 0 ? Math.round(backendTps) : (totalTokens > 0 ? Math.round(totalTokens / elapsed) : 0);

                // measured-routing data (HIVV_PLAN #7) — receipt header was set pre-stream.
                // ok:false on a degenerate answer: the EWMA reliability factor then
                // punishes this bee's score, so a fast garbage model gets routed
                // LESS traffic instead of winning the speed lottery (network guard).
                // ttfbMs = request sent → first word: the latency FACTOR reads this,
                // latencyMs (whole reply) is kept for the duration picture.
                // TTFT (time to first token) as its own DISTRIBUTION, not
                // just an EWMA: `ttft_ms` is what the Observatory's MEASURE
                // door reads for percentiles. Recorded only when a genuine
                // first-token timestamp exists — a non-stream reply has no
                // first token (the whole JSON IS the first byte) and folding
                // it in would measure the wait under a name that overstates it.
                const ttftMs = firstTokenAt ? firstTokenAt - startTime : 0;
                this.perf?.record({
                    node: routeNode, model: routeModel, tps: tokensPerSec,
                    latencyMs: Math.round(elapsed * 1000),
                    ttfbMs: ttftMs,
                    ok: !looksDegenerate(qualityBuf), promptTps,
                    promptTokens: promptTokensSeen, cachedTokens: cachedTokensSeen,
                });

                // DEEPER TELEMETRY — the bee-level span. This is the second
                // hop of the waterfall: the request span above says "the hive
                // answered"; THIS says which machine answered, how fast, and
                // whether the answer was worth listening to.
                try {
                    const telemetry = require('./telemetry');
                    const parent = options.trace || null;
                    const child = parent ? telemetry.childContext(parent) : telemetry.startContext(null);
                    telemetry.span(child, {
                        name: 'bee.completion',
                        kind: 'server',
                        status: looksDegenerate(qualityBuf) ? 'error' : 'ok',
                        error_class: looksDegenerate(qualityBuf) ? 'empty_completion' : null,
                        attributes: {
                            node: routeNode,
                            model: routeModel,
                            transport: 'direct',
                        },
                    });
                    telemetry.histogram('bee_completion_ms', { node: routeNode, model: routeModel }, Math.round(elapsed * 1000));
                    telemetry.histogram('bee_tokens_per_sec', { node: routeNode, model: routeModel }, tokensPerSec);
                    if (ttftMs > 0) telemetry.histogram('ttft_ms', { transport: 'direct' }, ttftMs);
                    telemetry.counter('bee_completions_total', { node: routeNode, model: routeModel, status: looksDegenerate(qualityBuf) ? 'degenerate' : 'ok' });
                } catch (_e) { /* telemetry must never break a completion */ }
                // warm-cache stickiness: same principal back within 3 min → same bee
                // The bee SERVED this request — credit it. The hub counts both
                // transports (the bee's own agent cannot see direct calls).
                this._creditAnswer(local, { tokens: totalTokens, transport: 'direct', model: routeModel });
                this._stickySet(options, `${routeNode}::${AIRouter._prettyModel(local.model || 'local')}`);

                // THE TERMINATOR, through the ONE exit: the stats frame
                // (custom, suppressed by X-Hivv-Plain), a finish_reason frame
                // synthesized when the upstream closed cleanly without one
                // (mid-answer death), then the standard OpenAI `data: [DONE]`
                // — strict clients (OpenCode) need all of it.
                _closeStream(options.plainStream ? null
                    : `data: {"hivv_stats":{"tokens_per_sec":${tokensPerSec},"total_tokens":${totalTokens},"elapsed_ms":${Math.round(elapsed * 1000)}}}`);

                return { ok: true, provider: local.model || local.name, tokensPerSec, totalTokens,
                         servedModel: routeModel,
                         routeFactors: this._winnerFactors(options, local),
                         answeredBy: `${routeNode}/${routeModel} (direct)` };
            } catch (err) {
                const msg = String((err && err.message) || err);
                // An abort is OUR budget expiring, not the bee refusing — the
                // distinction is the whole point of perf's `timeout` flag
                // (see perf.record). Node names the abort "This operation was
                // aborted"; a signal from AbortSignal.timeout says "aborted".
                const timedOut = /abort/i.test(msg);

                // THE CLIENT ALREADY HAS BYTES — the response committed the
                // moment the first real frame was forwarded (openClient), so
                // rotation is no longer available: another candidate's
                // setHeader throws on a raw response, and even where it does
                // not (the tool-stream interceptor swallows it) a second
                // bee's answer would be MASHED onto a half-delivered one.
                // So: terminate instead — a synthesized finish_reason, [DONE],
                // end — and report the interruption so routeWithFailover does
                // not hand this client to yet another transport. This is the
                // exact shape that used to end the stream bare and make
                // OpenCode retry: "stream ended without finish_reason".
                if (clientOpen) {
                    console.log(`Local ${local.name} (${local.url}) stream interrupted mid-answer: ${msg}`);
                    this.perf?.record({ node: this._routeLabel(local), model: AIRouter._prettyModel(local.model),
                                        ok: false, timeout: timedOut,
                                        // After the first frame the only deadline
                                        // still armed is the per-chunk idle timer,
                                        // which fires at budgetMs.
                                        latencyMs: timedOut ? budgetMs : 0 });
                    _closeStream(null);
                    return { ok: false, interrupted: true,
                             error: `stream interrupted: ${msg}`,
                             provider: local.model || local.name };
                }

                // CONNECTION-LEVEL and we still have an address to try: retry
                // THIS bee on its other address rather than moving on. Cheap
                // (a refused connect returns in ms, it does not eat a budget)
                // and it is the difference between a hive that needs the
                // tunnel up and one that does not care.
                //
                // Deliberately NOT retried: a timeout (we are already out of
                // budget — see above) and an HTTP error (the address worked,
                // the SERVER said no; a different address cannot help).
                if (!timedOut && local.altUrls && local.altUrls.length) {
                    const alt = local.altUrls.shift();
                    console.log(`[ROUTE] ${local.name}: ${local.url} unreachable (${msg}) — trying ${alt}`);
                    const next = Object.assign({}, local, { url: alt });
                    // Keep the ORIGINAL url in the name so the receipt still
                    // reads "khoji:8080" whichever address answered.
                    _work.push(next);
                    continue;
                }

                console.log(`Local ${local.name} (${local.url}) failed: ${msg}`);
                // latencyMs = the budget we cut it off at: we do not know the
                // real completion time, but "at least this long" IS measured,
                // and without it the latency factor keeps showing a stale,
                // optimistic number for a pair whose actual behaviour is
                // "exceeds the cap" (yalla: lat 3967ms while every real
                // attempt ran past 15s).
                // Which deadline was armed: the first-frame timers (header +
                // body) before any frame arrived, the per-chunk idle timer
                // after — the number recorded is the wait we actually made.
                const cutAtMs = firstChunkSeen ? budgetMs : firstFrameMs;
                this.perf?.record({ node: this._routeLabel(local), model: AIRouter._prettyModel(local.model),
                                    ok: false, timeout: timedOut, latencyMs: timedOut ? cutAtMs : 0 });
                if (timedOut) {
                    console.log(`[ROUTE] ${local.name} exceeded its ${cutAtMs}ms deadline for a ~${options.promptEst || 0}-token prompt`);
                }
            }
        }
        return { ok: false };
    }

    async tryLocalProviderKeys(messages, streamToRes, timeout = 15000) {
        for (const [providerId, keys] of this.localProviderKeys) {
            for (const { key, provider } of keys) {
                try {
                    const endpoint = key.apiEndpoint || provider.defaultEndpoint;
                    if (!endpoint) {continue;}

                    const controller = new AbortController();
                    const timer = setTimeout(() => controller.abort(), timeout);

                    const body = JSON.stringify({
                        model: key.model || provider.supportedModels?.[0] || 'local',
                        messages: messages,
                        stream: true
                    });

                    const proto = endpoint.startsWith('https') ? require('https') : require('http');
                    const url = new URL(endpoint);

                    const options = {
                        hostname: url.hostname,
                        port: url.port || (url.protocol === 'https:' ? 443 : 80),
                        path: url.pathname + url.search,
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) }
                    };

                    const result = await new Promise((resolve) => {
                        const req = proto.request(options, (res) => {
                            if (res.statusCode !== 200) {
                                resolve({ ok: false, status: res.statusCode });
                                return;
                            }

                            streamToRes.setHeader('X-AI-Provider', provider.name);
                            streamToRes.setHeader('X-AI-Key-Id', String(key.id));
                            streamToRes.setHeader('Content-Type', 'text/event-stream');
                            streamToRes.setHeader('Cache-Control', 'no-cache');
                            streamToRes.setHeader('Connection', 'keep-alive');

                            let _streamTokens = 0;
                            res.on('data', chunk => {
                                streamToRes.write(chunk);
                                const m = chunk.toString().match(/"content":\s*"[^"]+"/g);
                                if (m) {_streamTokens += m.length;}
                            });
                            res.on('end', () => { streamToRes.end(); resolve({ ok: true, totalTokens: _streamTokens }); });
                            res.on('error', e => resolve({ ok: false, error: e.message }));
                        });

                        req.on('error', e => resolve({ ok: false, error: e.message }));
                        req.setTimeout(timeout, () => { req.destroy(); resolve({ ok: false, error: 'timeout' }); });

                        req.write(body);
                        req.end();
                    });

                    clearTimeout(timer);

                    if (result.ok) {
                        return { ok: true, provider: provider.name, keyId: key.id, providerId: provider.id, totalTokens: result.totalTokens || 0 };
                    }
                } catch (err) {
                    console.log(`Local provider ${provider.name} key ${key.id} failed: ${err.message}`);
                }
            }
        }
        return { ok: false };
    }

    async tryCustomEndpoint(apiUrl, messages, streamToRes, options = {}) {
        try {
            const controller = new AbortController();
            const timeoutMs = options.timeout || 45000;
            const timer = setTimeout(() => controller.abort(), timeoutMs);

            const lastUserMessage = Array.isArray(messages)
                ? messages.filter(m => m.role === 'user').pop()
                : null;
            const messageText = lastUserMessage?.content || (typeof messages === 'string' ? messages : '');

            let reqBody;
            if (apiUrl.includes('/chat/stream') || apiUrl.includes(':8888') || !apiUrl.includes('/v1/')) {
                reqBody = JSON.stringify({ message: messageText });
            } else {
                const req = {
                    model: options.preferredModel || options.model || 'local',
                    messages: Array.isArray(messages) ? messages : [{ role: 'user', content: messageText }],
                    stream: true
                };
                if (options.tools) { req.tools = options.tools; }
                if (options.toolChoice != null) { req.tool_choice = options.toolChoice; }
                reqBody = JSON.stringify(req);
            }

            const response = await fetch(apiUrl, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: reqBody,
                signal: controller.signal
            });

            clearTimeout(timer);

            if (!response.ok) {
                let errBody = '';
                try { errBody = await response.text(); } catch (_e) { /* body already consumed */ }
                if (isContextOverflow(response.status, errBody)) {
                    // Same rule as the local-bee path: a too-big prompt is
                    // the caller's problem to fix, and saying so beats a
                    // generic HTTP error.
                    return { ok: false, error: 'Prompt exceeds the model context window', contextOverflow: true, status: 413, detail: errBody.slice(0, 500) };
                }
                return { ok: false, error: `Custom endpoint returned HTTP ${response.status}` };
            }

            streamToRes.setHeader('X-AI-Provider', 'local-custom');
            // RECEIPT. Without it provenance gets answered_by = null, so
            // transport falls back to extra.provider === 'local-custom' and
            // `hivv speeds` prints that PROVIDER NAME in its "per answering
            // bee" rollup as though it were a machine. The local-bee path has
            // always set this header; this path never did. The hostname is the
            // same label _routeLabel() would give it, so provenance and
            // hivv_model_perf finally agree about who answered.
            let customHost = 'local-custom';
            try { customHost = new URL(apiUrl).hostname || 'local-custom'; } catch (_e) { /* keep fallback */ }
            streamToRes.setHeader('X-Hivv-Answered-By', `${customHost}/local (direct)`);
            streamToRes.setHeader('Content-Type', 'text/event-stream');
            streamToRes.setHeader('Cache-Control', 'no-cache');
            streamToRes.setHeader('Connection', 'keep-alive');
            streamToRes.setHeader('X-Accel-Buffering', 'no');

            // BODY DEADLINE — headers are not an answer (the same law as
            // the local-bee path): a custom endpoint that accepts and then
            // stalls must fail over, not hold the client's socket open.
            let bodyTimer = setTimeout(() => controller.abort(), timeoutMs);
            const reader = response.body.getReader();
            const decoder = new TextDecoder();
            let totalTokens = 0;
            let startTime = Date.now();
            let firstTokenAt = 0;
            // Same thinking metrics as the bee path — this door forwards the
            // raw stream, so reasoning is already visible to the client; the
            // bus still gets the numbers so the feed is uniform across paths.
            let thinkStartAt = 0;
            let thinkTokens = 0;
            let thinkDone = false;
            const _emitThinkDone = () => {
                if (thinkDone || !thinkStartAt) return;
                thinkDone = true;
                liveBus.emitThinking({
                    phase: 'done', node: 'local-custom', via: 'local',
                    ms: Date.now() - thinkStartAt, tokens: thinkTokens,
                });
            };

            while (true) {
                const { done, value } = await reader.read();
                if (done) break;
                clearTimeout(bodyTimer);
                bodyTimer = setTimeout(() => controller.abort(), timeoutMs);
                const chunk = decoder.decode(value, { stream: true });
                streamToRes.write(chunk);

                const lines = chunk.split('\n');
                for (const line of lines) {
                    if (line.startsWith('data: ') && !line.includes('[DONE]')) {
                        try {
                            const data = JSON.parse(line.slice(6));
                            const delta = data.choices?.[0]?.delta;
                            if (delta?.reasoning_content) {
                                if (!thinkStartAt) {
                                    thinkStartAt = Date.now();
                                    liveBus.emitThinking({
                                        phase: 'start', node: 'local-custom', via: 'local',
                                    });
                                }
                                thinkTokens += 1;
                            }
                            // Count BOTH fields. A thinking model (gemma-4) puts its
                            // entire answer in reasoning_content, so counting only
                            // `content` reported total_tokens = 1 for a whole reply
                            // and left the tps division nothing to work with.
                            if (delta?.content || delta?.reasoning_content) {
                                totalTokens++;
                                if (!firstTokenAt) firstTokenAt = Date.now();
                                if (delta?.content) _emitThinkDone();
                            }
                        } catch {}
                    }
                }
            }

            clearTimeout(bodyTimer);
            _emitThinkDone();
            const elapsed = (Date.now() - startTime) / 1000;
            // GENERATION speed, not wall clock. startTime is stamped before the
            // read loop, so `elapsed` swallowed prompt PREFILL: measured live, a
            // 4000-token prompt plus one token of output divided out to tps = 0,
            // while the same 1-token reply through the local-bee path reported
            // tps 70. The EWMA then ranked the hub's own fast endpoint dead last
            // (localhost gemma tps 2.0 vs ashy gemma tps 32.7 — same model).
            // Divide by the time since the FIRST TOKEN instead; if nothing was
            // generated, wall clock is still the honest fallback.
            const genSeconds = firstTokenAt > 0 ? (Date.now() - firstTokenAt) / 1000 : elapsed;
            const tokensPerSec = totalTokens > 0 ? Math.round(totalTokens / Math.max(genSeconds, 0.1)) : 0;
            // MEASURE — TTFT for the provider-key path, its own series so the
            // Observatory can show "direct bee" and "provider" waits apart.
            // Same law as the bee path: only a genuine first token counts.
            try {
                const ttftMs = firstTokenAt ? firstTokenAt - startTime : 0;
                if (ttftMs > 0) require('./telemetry').histogram('ttft_ms', { transport: 'provider' }, ttftMs);
            } catch (_e) { /* telemetry must never break a completion */ }
            streamToRes.write(`data: {"choices":[{"finish_reason":"stats","index":0,"delta":{},"hivv_stats":{"tokens_per_sec":${tokensPerSec},"total_tokens":${totalTokens},"elapsed_ms":${Math.round(elapsed * 1000)}}}]}\n\n`);
            streamToRes.end();

            liveBus.emitRouting({ node: 'local-custom', via: 'local' });
            emitObs({
                kind: 'routing.decided', source: 'router',
                ids: options.trace ? { trace_id: options.trace.trace_id, span_id: options.trace.span_id } : {},
                attrs: { via: 'local', node: 'local-custom' },
            });
            return { ok: true, provider: 'local-custom', tokensPerSec, totalTokens };
        } catch (err) {
            return { ok: false, error: err.message };
        }
    }

    // HIVV_PLAN #5 — relay fallback: when no direct endpoint answers, queue an
    // inference job on a volunteer node via its long-poll inbox and stream the
    // result back. Opt-in only: nodes must `hivv volunteer on` to receive work.
    async _tryRelay(messages, streamToRes, options = {}) {
        if (!this.relay || !this.orchestrator || !streamToRes) return { ok: false };
        if (options.stream === false || typeof streamToRes.setHeader !== 'function') return { ok: false };
        if (options.privacy === 'localhost') return { ok: false }; // payload must not leave this box
        // company_private: a relay bee is ANOTHER machine, by definition not on
        // this company's hardware. Refuse before any candidate is chosen.
        if (options.privacy === 'company_private') return { ok: false };
        // private_mesh: a relay bee is some OTHER volunteer on the public hive
        // by definition — never a company machine. Refuse before candidates.
        if (options.privacy === 'private_mesh') return { ok: false };
        const budgetMs = Math.min(options.timeout || 45000, 45000);
        const relayCfg = this.relay.getConfig ? this.relay.getConfig() : {};
        let cands = Array.from(this.orchestrator.nodes.values()).filter(n =>
            n.status === 'online' &&
            (n.volunteer === true || n.volunteer?.on === true) &&
            // A servable model: NOT keyed (peers can't auth a locked LLM) and
            // NOT an embedder (nomic-embed-text answers vectors, not chats —
            // it would be picked, firstChatModel would fall back to 'local',
            // and the job would come back HTTP 400 "does not support chat").
            // Same predicate the direct path and capabilities already use.
            (n.local_models || []).some(m =>
                !m.locked && !modelKind.isEmbedModel(m.model || m.name)) &&
            this.relay.activeForNode(n.node_id) < (relayCfg.maxActivePerNode || 2));
        // K4: privacy 'self' — relay crosses NAT to ANOTHER machine, so under
        // 'self' it may only reach the caller's own bees.
        if (options.privacy === 'self') {
            const allowed = this.selfAllowedNodes(options.keyScopes);
            cands = cands.filter(n => allowed.has(n.node_id));
        }
        // Same model pin as the direct path — a relay bee that only serves
        // Qwen2.5-0.5B must not answer a request that asked for gemma-4-E2B.
        const wantModel = options.preferredModel || options.model;
        if (wantModel && String(wantModel).toLowerCase() !== 'auto') {
            const want = String(wantModel).toLowerCase();
            const pinned = cands.filter(n => (n.local_models || []).some(m =>
                m.model && String(m.model).toLowerCase().includes(want)));
            if (pinned.length) cands = pinned;
        }
        // IMAGE ATTACHMENTS: a bee whose only model is text-only cannot see
        // the picture — prefer bees advertising a vision model. Fail-open
        // (same law as _orderByMode): if none claim vision, send anyway —
        // a wrong guess fails over, refusing to send goes nowhere.
        if (options.vision) {
            const visCands = cands.filter(n => (n.local_models || [])
                .some(m => !m.locked && modelKind.isVisionModel(m.model || m.name)));
            if (visCands.length) cands = visCands;
            else console.log('[RELAY] no vision-capable volunteer — queueing unfiltered (fail-open)');
        }
        if (!cands.length) return { ok: false };
        cands.sort(() => Math.random() - 0.5);

        const start = Date.now();
        for (const node of cands.slice(0, 3)) {
            // Keep EVERY system message (the persona + the HIVE identity) and
            // the last few turns — a plain slice(-8) could drop the system
            // prompt entirely on a long chat, leaving the bee with no persona.
            const sysMsgs = messages.filter(m => m.role === 'system');
            const turnMsgs = messages.filter(m => m.role !== 'system');
            const relayMessages = [...sysMsgs, ...turnMsgs.slice(-6)];
            const created = this.relay.createJob({
                nodeId: node.node_id,
                // K1.3: the trace rides the job — a bee that echoes it in
                // its result POST joins this waterfall instead of starting
                // a blind one. Old bees omit it; nothing breaks.
                traceparent: require('./edge').currentTraceparent(),
                request: {
                    // First model this bee can actually CHAT with. The old
                    // code took the FIRST entry's `name` field — but heartbeats
                    // carry `model` (`_detect_local_ai`), so that read was
                    // always undefined and every relay job said 'local', which
                    // ollama 404s. Also skips embedders: nomic-embed-text
                    // cannot answer a relay job any more than a direct one.
                    model: options.model || AIRouter.firstChatModel(node.local_models),
                    messages: relayMessages,
                    max_tokens: options.gen?.max_tokens || (relayCfg.defaultTokens || 700),
                    temperature: options.gen?.temperature,
                    top_p: options.gen?.top_p,
                    ...(options.tools ? { tools: options.tools } : {}),
                    ...(options.toolChoice != null ? { tool_choice: options.toolChoice } : {}),
                }
            });
            if (created.error) continue;
            const jobId = created.job.id;
            console.log(`[RELAY] job ${jobId} queued for ${node.node_id}`);
            while (Date.now() - start < budgetMs) {
                await new Promise(r => setTimeout(r, 800));
                const job = this.relay.getJob(jobId);
                if (!job) break;
                if (job.status === 'done') {
                    const content = String(job.result?.content || '');
                    const toolCalls = Array.isArray(job.result?.tool_calls) ? job.result.tool_calls : null;
                    if (!content && !toolCalls) break;
                    const nodeName = node.name || node.node_id;
                    const model = job.result?.model || 'local';
                    const elapsedMs = Date.now() - start;
                    const approxTokens = Math.max(1, Math.round(content.length / 4));
                    const tps = Math.round(approxTokens / Math.max(0.5, elapsedMs / 1000));
                    const route = `${nodeName}/${model} (relay)`;
                    const hor2 = horizonLib.classify({
                        isLocal: false, isPeer: true,
                        isPrivatePath: horizonLib.isPrivateIp(String(node.ip || node.lan_ip || '')),
                        nodeLoc: node.location || null,
                        hubLoc: this._hubLocation(),
                    });
                    try {
                        streamToRes.setHeader('X-AI-Provider', route);
                        streamToRes.setHeader('X-Hivv-Answered-By', route);
                        streamToRes.setHeader('X-Hivv-Horizon', horizonLib.header(hor2));
                        const rcpt = identityLib.routeReceiptHeader({
                            answeredBy: route, transport: 'relay',
                            durationMs: elapsedMs, horizon: hor2,
                        });
                        if (rcpt) streamToRes.setHeader('X-Hivv-Receipt', rcpt);
                        streamToRes.setHeader('Content-Type', 'text/event-stream');
                        streamToRes.setHeader('Cache-Control', 'no-cache');
                        if (content) {
                            const frame = options.plainStream
                                ? { choices: [{ index: 0, delta: { content } }] }
                                : { hivv_provider: route, choices: [{ index: 0, delta: { content } }] };
                            streamToRes.write(`data: ${JSON.stringify(frame)}\n\n`);
                        }
                        // Preserve tool_calls so OpenAI-tool clients (OpenCode) work over relay (A4)
                        if (toolCalls) {
                            streamToRes.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { tool_calls: toolCalls }, finish_reason: job.result?.finish_reason || 'tool_calls' }] })}\n\n`);
                        }
                        if (!options.plainStream) {
                            streamToRes.write(`data: {"hivv_stats":{"tokens_per_sec":${tps},"total_tokens":${approxTokens},"elapsed_ms":${elapsedMs},"via":"relay"}}\n\n`);
                        }
                        streamToRes.write('data: [DONE]\n\n');
                        streamToRes.end();
                    } catch (e) {
                        console.log(`[RELAY] stream write failed: ${e.message}`);
                    }
                    this.perf?.record({ node: nodeName, model, tps, latencyMs: elapsedMs, ok: true, via: 'relay' });
                    // DEEPER TELEMETRY — the relay hop of the waterfall. The
                    // bee is behind NAT here: the hub could not reach it
                    // directly, it went through the inbox. Saying so is the
                    // difference between "slow model" and "slow network".
                    try {
                        const telemetry = require('./telemetry');
                        const parent = options.trace || null;
                        const child = parent ? telemetry.childContext(parent) : telemetry.startContext(null);
                        telemetry.span(child, {
                            name: 'bee.completion',
                            kind: 'server',
                            attributes: { node: nodeName, model, transport: 'relay' },
                        });
                        telemetry.histogram('bee_completion_ms', { node: nodeName, model }, elapsedMs);
                        telemetry.counter('bee_completions_total', { node: nodeName, model, status: 'ok' });
                    } catch (_e) { /* telemetry must never break a completion */ }
                    options.onRoute?.({ node: nodeName, model, via: 'relay' });
                    liveBus.emitRouting({ node: nodeName, model, via: 'relay', mode: options.route && options.route.mode });
                    emitObs({
                        kind: 'routing.decided', source: 'router',
                        ids: options.trace ? { trace_id: options.trace.trace_id, span_id: options.trace.span_id } : {},
                        attrs: { via: 'relay', node: nodeName, model, route_mode: (options.route && options.route.mode) || undefined },
                    });
                    // The bee SERVED this request (through its inbox) — credit it,
                    // so a relay-only bee is not invisible in the traffic table.
                    this._creditAnswer(node, { tokens: approxTokens, transport: 'relay', model });
                    return { ok: true, provider: route, tokensPerSec: tps, totalTokens: approxTokens, servedModel: model, answeredBy: route };
                }
                if (job.status === 'error' || job.status === 'expired') {
                    console.log(`[RELAY] job ${jobId} ${job.status}: ${job.error || ''}`);
                    this.perf?.record({ node: node.name || node.node_id, model: options.model || 'local', ok: false, via: 'relay' });
                    break;
                }
            }
        }
        return { ok: false };
    }

    /**
     * THE CLOUD TIER — every provider this caller may use, ranked, tried in
     * order. Used by the normal path AND by the burst rule.
     */
    async _tryCloudTier(messages, streamToRes, options = {}, preferredModel = null, userId = null) {
        // ── THE PRIVACY GATE — CLOUD IS REFUSED, NOT RANKED ──────────────────
        // privacy 'any' is the ONLY tier that may reach a cloud provider.
        // 'hive' (which route.mode=private maps to) means local + direct +
        // relay and NEVER a cloud: the payload must not leave the network.
        //
        // The dry-run has always promised this (the `transports` block below
        // lists cloud only when privacy === 'any'), but the LIVE path lost
        // the filter in the free-pools refactor — the gate was dropped when
        // the cloud tier was extracted into this method, and nothing carried
        // it over. So a `route.mode=private` request could still be answered
        // by a cloud provider while the dry-run said it never would be.
        //
        // A gate is a gate: it is checked HERE, before a single candidate is
        // built, and no weight can ever buy it back.
        const privacyTier = options.privacy || 'any';
        if (privacyTier !== 'any') {
            return {
                ok: false,
                error: `privacy gate: route privacy '${privacyTier}' forbids cloud providers`,
                privacyBlocked: true,
                privacy: privacyTier,
            };
        }

        // The clouds are ranked by the SAME factor vector the bees use, so a
        // free pool with headroom beats a priced endpoint in cost mode and a
        // pool whose daily budget is spent demotes ITSELF.
        const ranked = this._cloudCandidates(preferredModel, options);

        // ── ONE AI PER CONVERSATION ─────────────────────────────────────────
        // The provider that answered this conversation last time is tried
        // FIRST, so the context stays hot with one model. A PREFERENCE, not a
        // pin: the list is reordered, never truncated, so a 429 on the
        // remembered provider still falls through to the next candidate.
        // The gates already ran — affinity can only REORDER what survived.
        const convKey = affinity.conversationKey(messages, options.conversation_id);
        const { candidates: cloudCands } = affinity.prefer(convKey, ranked.candidates);

        let visionBlockedAny = false;
        for (const cand of cloudCands) {
            const provider = cand.provider;
            const keyPair = this.selectKey(provider.id, preferredModel, userId, options.keyScopes);
            if (!keyPair) {continue;}
            const modelUsed = cand.model || preferredModel;

            const client = this._clientFor(keyPair.key, provider);
            for (let attempt = 0; attempt < this.maxRetries; attempt++) {
                // Every ATTEMPT is a spend of the pool's budget, whether it
                // succeeds or not (that is what stops a hammering loop).
                freeQuota.noteRequest(provider.name, modelUsed);

                // PASS THROUGH for cloud: don't modify any options
                const res = await client.makeRequest(modelUsed, messages, streamToRes, {
                    userId,
                    timeout: options.timeout,
                    passThrough: true,
                    vision: options.vision,
                    tools: options.tools || null,
                    toolChoice: options.toolChoice ?? null,
                    gen: options.gen,
                });
                if (res.visionBlocked) { visionBlockedAny = true; break; } // this provider's KEY pins a text-only model — no point retrying it
                if (res.ok) {
                    this._noteProviderSpend(keyPair.key, res, options, userId);
                    // THE CONVERSATION NOW HAS AN AI. Remember it, so the next
                    // turn of THIS conversation goes back to the same one.
                    if (convKey) {affinity.set(convKey, provider.name, modelUsed);}
                    freeHealth.noteOk(provider.name, modelUsed, res.latency);
                    if (res.usage) {
                        const used = (res.usage.inputTokens || 0) + (res.usage.outputTokens || 0);
                        freeQuota.noteTokens(provider.name, modelUsed, used);
                    }
                    liveBus.emitRouting({ node: provider.name, model: preferredModel, via: 'cloud', mode: options.route && options.route.mode });
                    emitObs({
                        kind: 'routing.decided', source: 'router',
                        ids: options.trace ? { trace_id: options.trace.trace_id, span_id: options.trace.span_id } : {},
                        attrs: { via: 'cloud', node: provider.name, model: preferredModel, route_mode: (options.route && options.route.mode) || undefined },
                    });
                    // THE RECEIPT NAMES THE WINNER. Without this the cloud tier
                    // answered SILENTLY: the receipt said 'unknown' and the
                    // X-Hivv-Answered-By header was absent, so a client could
                    // not tell whether their own key had been used at all.
                    // The local tier names itself the same way ('node/model
                    // (direct)'); the cloud names itself 'provider/model
                    // (cloud)'.
                    return {
                        ...res,
                        provider: provider.name,
                        servedModel: modelUsed,
                        answeredBy: `${provider.name}/${modelUsed || 'auto'} (cloud)`,
                    };
                }

                // A 429 IS A MEASUREMENT, NOT A FAILURE. Record it, honour
                // Retry-After, and move to the NEXT candidate — a tight retry
                // loop is how a hive burns a daily budget in ninety seconds.
                if (res.throttled) {
                    freeQuota.note429(provider.name, modelUsed, res.retryAfterMs);
                    freeHealth.note429(provider.name, modelUsed);
                    console.log('[FREE] ' + provider.name + ' is rate-limited — demoting it and trying the next pool');
                    break;
                }

                freeHealth.noteFail(provider.name, modelUsed, res.error);
                console.log('Provider ' + provider.name + ' attempt ' + (attempt + 1) + ' failed: ' + res.error);
                // A context overflow is the CLIENT's prompt being too big.
                // Every other provider has the same or a smaller limit, so
                // trying them all is pointless — and the honest answer is
                // NOT "All providers unavailable" (which says the hive is
                // down). Stop and report the truth.
                if (res.contextOverflow) {
                    return { ok: false, error: res.error || 'Prompt exceeds the model context window', contextOverflow: true, status: 413, detail: res.detail };
                }
            }
        }

        return { ok: false, error: 'All providers unavailable', visionBlocked: visionBlockedAny };
    }

    /**
     * Is EVERY local candidate saturated?
     *
     * A candidate with no declared capacity is NOT saturated — we refuse to
     * call a box "busy" when it never told us its limit. The burst rule is
     * opt-in AND conservative on purpose.
     */
    _localSaturated() {
        let targets = [];
        try { targets = this.getAllEndpoints(); } catch (e) { return false; }
        if (!targets.length) return false;
        return targets.every(t => {
            const node = this._nodeForTarget(t);
            const max = node ? node.max_concurrent_jobs : null;
            const active = node ? (node.active_tasks || 0) : 0;
            if (max != null && max > 0) return active >= max;
            return false;
        });
    }

    async routeWithFailover(messages, options = {}) {
        // IMAGE ATTACHMENTS travel as content parts — detect them ONCE here
        // so every entry point (/api/chat, /v1, MCP, A2A, bridge) gets the
        // same routing without each caller remembering to pass a flag.
        if (options.vision == null) options.vision = AIRouter.messagesNeedVision(messages);
        // THE BUCKET, computed ONCE for this request and stashed on options:
        // both scoring sites (_scoreTargets and _cloudCandidates) receive
        // options but NOT messages, so this is the only place the classifier
        // can run without being called per candidate. Pure + synchronous, so
        // it costs one pass over the user's text — no I/O, no model.
        if (options.bucket == null) {
            try {
                options.bucket = require('./route-bucket').bucketOf(messages).bucket;
            } catch (_e) {
                options.bucket = null;   // classifier trouble must not stop routing
            }
        }
        // The LIVE bus: every routed action announces itself BEFORE any
        // decision — this is the instant "incoming request" event.
        liveBus.emitRequest({
            capability: options.capability,
            mode: options.route && options.route.mode,
            via: options.via,
        });
        const preferredProvider = options.preferredProvider || options.provider;
        const preferredModel = options.preferredModel || options.model;
        const userId = options.userId;
        const stream = options.stream !== false;
        const apiUrl = options.apiUrl || options.api_url;

        const streamToRes = options.response;

        // ── hivv OS §3: THE GATE. Every action enters YES / MAYBE / NO here. ──
        // Chat (capability 'reasoning') lands on the cached allow fast-path —
        // policy is a map lookup, not a DB write, so conversation stays free.
        // K3 (HIVV_PERSONAL_MODELS_PLAN.md §6): per-principal defaults from
        // gateway_config.routing.principal_defaults fill in ONLY the fields
        // this request did not set — an explicit route.mode / route.privacy
        // from the caller always wins. keyScopes are VERIFIED identities
        // (session · signed cookie · proven node secret), never the raw
        // x-visitor-id header.
        let routeSpec = options.route || {};
        if (Array.isArray(options.keyScopes) && options.keyScopes.length) {
            const pref = this.routeDefaultFor(options.keyScopes);
            if (pref) {
                if (pref.mode && !routeSpec.mode) routeSpec = { ...routeSpec, mode: pref.mode };
                if (pref.privacy && !routeSpec.privacy) routeSpec = { ...routeSpec, privacy: pref.privacy };
            }
        }
        // privacy 'self' (K4) passes through like any other value: it blocks
        // cloud (privacy !== 'any' below) and filters direct/relay candidates.
        let privacy = routeSpec.privacy || (routeSpec.mode === 'private' ? 'hive' : 'any');
        if (options.privacy && ['localhost', 'hive', 'any', 'self', 'company_private', 'local_only', 'private_mesh'].includes(options.privacy)) privacy = options.privacy;
        // THE CLAMP - the edition ceiling is applied LAST, so no route.mode,
        // no principal default and no client header can widen past it.
        privacy = this._clampPrivacy(privacy);
        options.privacy = privacy;
        options.route = { ...routeSpec, privacy };
        if (this.policy) {
            try {
                // An image request IS the vision capability — same
                // compute/allow tier as reasoning (fast path unchanged:
                // both are allow/ASk-never), but the receipt and the audit
                // chain say what actually happened. The caller's explicit
                // capability always wins; we only upgrade the default.
                const gateCap = options.vision
                    && (!options.capability || options.capability === 'reasoning')
                    ? 'vision' : (options.capability || 'reasoning');
                const gate = await this.policy.gate({
                    capability: gateCap,
                    principal: options.principal || (userId ? `user:${userId}` : null),
                    provider: preferredProvider || null,
                    mode: routeSpec.mode || 'balanced',
                    data_class: options.data_class || null,
                    args_summary: options.capability_args || null,
                    reason: options.reason || null,
                    via: options.via || null,
                    node: options.node || null,
                });
                if (gate.verdict === 'deny') {
                    return { ok: false, denied: true, policy: gate, error: `policy refused '${gate.key}' (${gate.rule})` };
                }
                if (gate.verdict === 'ask') {
                    return { ok: false, asked: true, policy: gate, error: gate.memo || 'human approval required' };
                }
                options.policyReceipt = `ALLOW ${gate.rule}`;
                if (gate.grant_id) options.policyReceipt = `ALLOW via grant ${gate.grant_id}`;
            } catch (e) {
                console.warn(`[POLICY] gate error (fail-open for chat): ${e.message}`);
            }
        }

        // If explicit custom API URL provided, route directly to it
        if (apiUrl) {
            const customRes = await this.tryCustomEndpoint(apiUrl, messages, streamToRes, options);
            if (customRes.ok) { return customRes; }
            console.log(`Custom api_url ${apiUrl} failed: ${customRes.error}`);
        }

        const isLocalProvider = isLocalProviderName;

        // ── THE BURST RULE (opt-in) ─────────────────────────────────────────
        // "Pair free cloud pools with local nodes: use fast or broad free
        // APIs to burst when local queues are busy, while keeping local
        // models as the zero-quota, zero-external-leakage anchor."
        //
        // OFF by default, and even when asked for it fires ONLY if every
        // local candidate is saturated. The local tier still answers if the
        // clouds cannot — the anchor is never removed, only deferred.
        if (options.route && options.route.burst === true && privacy === 'any'
            && !preferredProvider && this._localSaturated()) {
            const burstRes = await this._tryCloudTier(messages, streamToRes, options, preferredModel, userId);
            if (burstRes.ok) { return burstRes; }
        }

        // ── THE OWNER'S OWN KEY COMES FIRST ─────────────────────────────────
        // The caller brought this key. It is their money, their latency and
        // their data — and it is the reason 'bring your own key' is a thing
        // at all. The local bees are the hive's FREE capacity: they should
        // serve everyone else, not the person who is paying for a provider.
        //
        // Without this, a caller's own key was almost never chosen: the local
        // tier answers first, so the cloud tier was only reached when the
        // bees were down. The personal-key BONUS in the cloud ranking was
        // real, but it never got a chance to be counted.
        //
        // It is a PREFERENCE, not a gate: if the owner's cloud fails, the
        // local tier still answers (the code below runs unchanged), and the
        // privacy gate still forbids the cloud entirely when privacy !== 'any'.
        if (!preferredProvider && privacy === 'any'
            && this._callerOwnsACloudKey(options)) {
            const ownRes = await this._tryCloudTier(messages, streamToRes, options, preferredModel, userId);
            if (ownRes.ok) { return ownRes; }
        }

        if (!preferredProvider || isLocalProvider(preferredProvider)) {
            const localRes = await this.tryLocalAI(messages, streamToRes, {
                timeout: 15000,
                preferredName: preferredProvider,
                preferredModel: preferredModel,
                vision: options.vision,
                stream: options.stream,
                tools: options.tools || null,
                toolChoice: options.toolChoice ?? null,
                plainStream: !!options.plainStream,
                principal: options.principal,
                userId: options.userId,
                keyScopes: options.keyScopes,
                onRoute: options.onRoute,
                route: options.route,
                privacy: options.privacy,
                policyReceipt: options.policyReceipt,
                gen: options.gen,
                // The trace context travels down so the bee-level span is a
                // CHILD of the request span, not a separate story.
                trace: options.trace,
            });
            if (localRes.ok) {return localRes;}
            // A stream that ALREADY STARTED (partial content reached the
            // client) was closed by tryLocalAI with a proper terminator —
            // it must NOT be handed to another transport, which would write
            // into a half-answered stream (and on a raw response, throw on
            // setHeader-after-send and leave the client with a bare end).
            if (localRes.interrupted) {return localRes;}

            const localKeyRes = await this.tryLocalProviderKeys(messages, streamToRes);
            if (localKeyRes.ok) {return localKeyRes;}

            // HIVV_PLAN #5: no direct route worked — ask a volunteer bee via the hub
            const relayRes = await this._tryRelay(messages, streamToRes, options);
            if (relayRes.ok) {return relayRes;}
        }

        if (preferredProvider && !isLocalProvider(preferredProvider)) {
            if (privacy !== 'any') {
                // NO SILENT FALLBACK. The request did NOT go anywhere - say so in
                // a shape a client can branch on, and name what IS missing (a local
                // model) rather than pretending the provider is merely unavailable.
                const strict = privacy === 'company_private' || privacy === 'local_only' || privacy === 'localhost';
                return {
                    ok: false,
                    privacyBlocked: true,
                    status: strict ? 503 : 403,
                    code: strict ? 'LOCAL_ONLY_VIOLATION' : 'PRIVACY_BLOCKED',
                    error: strict
                        ? "LOCAL_ONLY_VIOLATION: privacy=" + privacy + " forbids sending this to '" + preferredProvider + "'. " +
                          "No approved local model answered. Start a local backend (ollama, llama.cpp, vLLM, LM Studio) " +
                          "- HIVV will not fall back to an external AI."
                        : "privacy=" + privacy + " blocks the cloud provider '" + preferredProvider + "' - no local/relay bee answered",
                };
            }
            if (this._overCostBudget(preferredProvider, options.route)) {
                return { ok: false, costBlocked: true, error: `'${preferredProvider}' exceeds the request's max_cost` };
            }
            // THE RETENTION GATE - a PINNED provider must not be a way around
            // it. Naming a permissive free tier does not make it safe for a
            // secret; the gate is the gate, however the pool was chosen.
            if (!freePools.allowsDataClass(preferredProvider, options.data_class || 'public')) {
                return { ok: false, privacyBlocked: true, status: 403,
                    error: "'" + preferredProvider + "' is a " + freePools.privacyTierOf(preferredProvider) +
                           "-retention pool and cannot carry a " + (options.data_class || 'sensitive') +
                           " payload - route it to a local or trusted node" };
            }
            // IMAGE + a pinned provider whose default model is text-only:
            // say so NOW instead of burning maxRetries on guaranteed 400s.
            if (options.vision && !providerVisionOk(preferredProvider, preferredModel)) {
                return { ok: false, visionBlocked: true, status: 400,
                    error: `'${preferredProvider}' cannot view images — detach the image, or pick Auto, OpenAI, Anthropic or Google` };
            }
            for (let attempt = 0; attempt < this.maxRetries; attempt++) {
                freeQuota.noteRequest(preferredProvider, preferredModel);
                const res = await this.routeToProvider(preferredProvider, preferredModel, messages, streamToRes, {
                    userId,
                    timeout: options.timeout,
                    tools: options.tools || null,
                    toolChoice: options.toolChoice ?? null,
                    vision: options.vision,
                    gen: options.gen,
                });
                if (res.ok) {
                    freeHealth.noteOk(preferredProvider, preferredModel, res.latency);
                    if (res.usage) {
                        freeQuota.noteTokens(preferredProvider, preferredModel,
                            (res.usage.inputTokens || 0) + (res.usage.outputTokens || 0));
                    }
                    return res;
                }
                // A 429 on a PINNED pool: there is no next candidate (the
                // caller named this one), so the honest answer is the 429
                // itself - with the pool marked throttled for everyone else.
                if (res.throttled) {
                    freeQuota.note429(preferredProvider, preferredModel, res.retryAfterMs);
                    freeHealth.note429(preferredProvider, preferredModel);
                    return { ok: false, throttled: true, status: 429, retryAfterMs: res.retryAfterMs,
                        error: "'" + preferredProvider + "' is rate-limited (429) - try again in " +
                               Math.ceil((res.retryAfterMs || 1000) / 1000) + "s or route to another pool" };
                }
                freeHealth.noteFail(preferredProvider, preferredModel, res.error);

                console.log(`Attempt ${attempt + 1} failed for ${preferredProvider}: ${res.error}`);
                // A too-big prompt will be too big for every retry too.
                if (res.contextOverflow) {
                    return { ok: false, error: res.error || 'Prompt exceeds the model context window', contextOverflow: true, status: 413, detail: res.detail };
                }
            }
            return { ok: false, error: `All retries exhausted for ${preferredProvider}` };
        }

        // ── THE CLOUD TIER ───────────────────────────────────────────────────
        let visionBlockedAny = false;
        const cloudRes = await this._tryCloudTier(messages, streamToRes, options, preferredModel, userId);
        if (cloudRes.ok) { return cloudRes; }
        if (cloudRes.visionBlocked) { visionBlockedAny = true; }
        if (options.vision && visionBlockedAny) {
            return { ok: false, visionBlocked: true, status: 400,
                error: 'no reachable model here can view images — detach the image, or pick Auto/OpenAI/Anthropic/Google' };
        }
        return { ok: false, error: 'All providers unavailable' };
    }

    async chatCompletion(messages, options = {}) {
        const { model, stream = true, provider, userId, apiUrl, api_url, tools, toolChoice } = options;

        // ── DEEPER TELEMETRY: one trace per request ──────────────────────
        // Every chat path on the hive funnels through here — /api/chat,
        // /v1/chat/completions, MCP, A2A and the hive-to-hive bridge — so
        // this is the ONE place where a request becomes a span.
        //
        // An inbound W3C `traceparent` is INHERITED, so a request that
        // arrives from a peer hive keeps its trace_id across the crossing
        // and the waterfall reads as one story, not two.
        const telemetry = require('./telemetry');
        const traceCtx = telemetry.startContext(
            options.traceparent ? telemetry.parseTraceparent(options.traceparent) : null
        );
        const traceStarted = Date.now();

        const capture = new StreamCapture();
        const rOpts = {
            trace: traceCtx,
            preferredProvider: provider,
            preferredModel: model,
            userId,
            apiUrl: apiUrl || api_url,
            stream,
            tools,
            toolChoice,
            capability: options.capability,
            route: options.route,
            intent: options.intent,   // HIVV-MATCH: free-text task → semantic factor
            principal: options.principal,
            keyScopes: options.keyScopes,   // K2: verified scopes → selectKey
            data_class: options.data_class,
            capability_args: options.capability_args,
            reason: options.reason,
            via: options.via,
            // Generation params (max_tokens / temperature / top_p …) parsed by
            // the route handler. They were dropped here, so a client's
            // max_tokens never reached a local bee — the model then generated
            // up to 2048 tokens (~60s on a 2B model) for every chat turn.
            gen: options.gen,
            response: capture,
            timeout: options.timeout || 120000
        };
        const res = await this.routeWithFailover(messages, rOpts);

        if (!res.ok) {
            // A failure is still a measurement: WHICH class it was is the
            // whole point of the taxonomy. countError() normalises it.
            telemetry.countError(res.error || new Error('route failed'), { status: res.status });
            telemetry.counter('requests_total', {
                endpoint: options.endpoint || 'chat',
                transport: 'failed',
                status: 'error',
            });
            telemetry.histogram('request_duration_ms', {
                transport: 'failed',
                endpoint: options.endpoint || 'chat',
            }, Date.now() - traceStarted);
            telemetry.span(traceCtx, {
                name: 'hive.chat',
                kind: 'server',
                status: 'error',
                error_class: telemetry.classifyError(res.error || new Error('route failed'), { status: res.status }),
                attributes: { endpoint: options.endpoint || 'chat', transport: 'failed' },
            });
            return res;
        }

        // routeWithFailover stamps rOpts.policyReceipt (the gate's ALLOW rule) —
        // surface it so the non-streaming path can set X-Hivv-Policy too.
        const policyReceipt = rOpts.policyReceipt || null;

        // The request-level measurement: ONE counter, ONE histogram sample,
        // ONE root span. The transport is read from the receipt the router
        // already stamps ("node/model (direct)" or "(relay)").
        const answeredBy = res.answeredBy || '';
        const transport = /\(relay\)/.test(answeredBy) ? 'relay'
            : /\(direct\)/.test(answeredBy) ? 'direct'
            : 'cloud';
        const servedModel = res.servedModel || res.provider || 'unknown';
        telemetry.counter('requests_total', {
            endpoint: options.endpoint || 'chat',
            transport,
            status: 'success',
        });
        telemetry.histogram('request_duration_ms', {
            transport,
            endpoint: options.endpoint || 'chat',
            model: servedModel,
        }, Date.now() - traceStarted);
        telemetry.span(traceCtx, {
            name: 'hive.chat',
            kind: 'server',
            attributes: {
                endpoint: options.endpoint || 'chat',
                transport,
                model: servedModel,
                answered_by: answeredBy,
            },
        });

        if (!stream) {
            const parsed = capture.parseSSE();
            const hasToolCalls = parsed.toolCalls && parsed.toolCalls.length > 0;
            return {
                ok: true,
                provider: res.provider,
                answeredBy: res.answeredBy || null,
                // S12: the winner's factor vector reaches every provenance
                // recorder through this one seam (both tails below).
                routeFactors: res.routeFactors || null,
                servedModel: res.servedModel || null,
                // The gate's receipt must reach the caller even on the
                // non-streaming path — a GUI tool (or any OpenAI client) uses
                // X-Hivv-Policy to show WHICH rule allowed the request.
                policyReceipt: policyReceipt,
                tokensPerSec: res.tokensPerSec || 0,
                data: {
                    id: `chatcmpl-${  Date.now()}`,
                    object: 'chat.completion',
                    created: Math.floor(Date.now() / 1000),
                    model: model || res.provider || 'unknown',
                    choices: [{
                        index: 0,
                        message: {
                            role: 'assistant',
                            content: parsed.content,
                            // reasoning rides when the client asked for it —
                            // OR when content is EMPTY and the reasoning IS
                            // the answer (some GGUFs ignore enable_thinking
                            // and answer entirely in reasoning_content; the
                            // CLI has the same swap for its direct paths, and
                            // without this a fast-mode hub reply is empty).
                            ...(parsed.reasoning
                                && (options.gen?.thinking || !parsed.content)
                                ? { reasoning_content: parsed.reasoning } : {}),
                            ...(hasToolCalls ? { tool_calls: parsed.toolCalls } : {})
                        },
                        finish_reason: hasToolCalls ? 'tool_calls' : 'stop'
                    }],
                    usage: parsed.usage || { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 }
                }
            };
        }

        return { ok: true, provider: res.provider, servedModel: res.servedModel || null,
                 answeredBy: res.answeredBy || null,
                 routeFactors: res.routeFactors || null,
                 policyReceipt: policyReceipt,
                 totalTokens: res.totalTokens || 0, tokensPerSec: res.tokensPerSec || 0 };
    }
}

module.exports = AIRouter;
