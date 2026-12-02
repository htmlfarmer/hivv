// api/routes/tool-routes.js — the tool surface.
//
//   GET  /api/tools            — the bees that share tools (unchanged shape)
//   GET  /api/tools/catalog    — the twelve tools: schema, capability, verdict
//   GET  /api/tools/:tool/invoke   — invoke (query-string form, back-compat)
//   POST /api/tools/:tool/invoke   — invoke (JSON body form)
//
// THE HUB IS AUTHORITATIVE
// ───────────────────────
// api/lib/toolkit.js holds the one implementation of every tool. This router
// runs it here, on the hub, where the sandbox, the document store and the
// memory table live. Every bee can reach the hub, so every bee gets every
// tool without installing anything.
//
// A bee can still be used directly — pass {"via":"node"} (or ?via=node) and
// the call is proxied to a bee that advertises the tool instead. That is how
// a member reaches the files on its OWN disk.
//
// POLICY
// ──────
// The gate runs inside toolkit.execute(). Its verdict shapes the response:
//   deny → 403 {verdict:'NO', …}
//   ask  → 202 {verdict:'MAYBE', grant_id, …}   (approve: hivv approve G_xxx)
//   allow→ 200 {tool, ok, data, via, policy}
// The X-Hivv-Policy header carries the same receipt the chat path returns.

const express = require('express');
const router = express.Router();
const crypto = require('crypto');

const toolkit = require('../lib/toolkit');
const policy = require('../lib/policy');
const caps = require('../lib/capabilities');
const placeTz = require('../lib/place-tz');

const ANONYMOUS_TTL = 90 * 24 * 60 * 60 * 1000;   // 90 days for anonymous

// ── injected by server.js ───────────────────────────────────────────────────
let orchestrator = null;
let aiRouter = null;
let pool = null;
// pool rides the same inject as everything else rather than being pulled
// from require('../server') inside a handler: that require BOOTED the whole
// gateway in a test process (timers, discovery, warm probes) and the process
// then never exited. Injected, the door is testable in isolation.
router.inject = (orch, rt, pgPool) => {
    orchestrator = orchestrator || orch;
    aiRouter = aiRouter || rt;
    pool = pgPool || pool;
};

/**
 * WHO is asking — the same identity the chat path uses.
 *
 * This used to fall back to `ip:<req.ip>`, which is WRONG behind a CDN: the
 * source IP is the edge node's, and it changes between requests. A standing
 * grant ("this person may fetch URLs") was therefore never reusable — every
 * call minted a fresh MAYBE and asked a human again.
 *
 * The signed `hivv_visitor` cookie is the stable identity. The CLI sends
 * `x-visitor-id`; a signed-in member gets `user:<id>` from the session.
 */
function getVisitorId(req, res) {
    let visitorId = req.signedCookies?.hivv_visitor
        || req.headers['x-visitor-id']
        || req.query?.visitor_id
        || req.session?.sessionId;
    if (!visitorId) {
        visitorId = `v_${crypto.randomBytes(16).toString('hex')}`;
    }
    if (!req.signedCookies?.hivv_visitor) {
        // Writing the cookie writes a header — which throws once the response
        // has started. Never let that break the call.
        if (!res.headersSent) {
            try {
                res.cookie('hivv_visitor', visitorId, {
                    signed: true,
                    httpOnly: true,
                    maxAge: ANONYMOUS_TTL,
                    sameSite: 'lax'
                });
            } catch (_e) { /* cookies disabled — the id still identifies this call */ }
        }
    }
    return String(visitorId).slice(0, 128);
}

function isAdmin(req) {
    try {
        const ip = String(req.ip || '');
        if (ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1') return true;
        const token = req.headers['x-control-token'];
        const expected = process.env.HIVV_CONTROL_TOKEN;
        if (token && expected && token.length === expected.length &&
            require('crypto').timingSafeEqual(Buffer.from(String(token)), Buffer.from(String(expected)))) return true;
    } catch (_e) { void _e; }
    return false;
}

// ── GET /api/tools/catalog ──────────────────────────────────────────────────
router.get('/catalog', async (req, res) => {
    // ?profile=fast → the four allow-tier tools + the briefing that matches
    // THEM. The default (no profile) is byte-identical to before: a client
    // that has never heard of profiles must see exactly what it always saw.
    const profile = String(req.query.profile || '').trim().toLowerCase();
    const profNames = (profile && profile !== 'all') ? (toolkit.PROFILES[profile] || null) : null;
    const tools = profNames ? toolkit.catalog().filter((t) => profNames.includes(t.name)) : toolkit.catalog();
    const advertised = toolkit.advertisedTools().map((t) => t.name);
    let verdicts = {};
    try {
        const principal = getVisitorId(req, res);
        for (const t of tools) {
            const g = await policy.gate({
                capability: t.capability,
                principal,
                transport: 'tool-catalog',
            }, { dryRun: true });
            verdicts[t.name] = {
                verdict: g.verdict,
                rule: g.rule,
                tier: g.tier,
                risk: g.risk,
                grant_id: g.grant_id || null,
            };
        }
    } catch (_e) {
        verdicts = {};
    }
    res.json({
        total: tools.length,
        advertised,
        web_search_enabled: toolkit.isWebSearchEnabled(),
        // The system message that tells a model WHEN to reach for these tools.
        // The CLI's direct-to-bee path has no hub prompt at all, so it fetches
        // this and prepends it: a model handed tool schemas with no instruction
        // improvises — on a time question it either called a tool with a
        // made-up zone or answered from memory.
        // A briefing filtered to THIS payload — never tell a model to use a
        // tool it was not given.
        briefing: profNames ? toolkit.toolBriefing(toolkit.openaiSchemas({ only: profNames })) : toolkit.toolBriefing(null),
        profile: profNames ? profile : 'all',
        profiles: toolkit.PROFILES,
        tools: tools.map((t) => ({ ...t, for_you: verdicts[t.name] || null }))
    });
});

// ── POST /api/tools/time-context — the measured clock, as a system message ──
//
// WHY THIS EXISTS
// ───────────────
// The CLI's direct-to-bee path builds its prompt from NOTHING but the user's
// message — no identity message, no toolkit briefing, no clock. Asked
// "what time is it now in jinja uganda", a model answers from memory and
// labels whatever it produces with the place the user named. That is how a
// UTC value was reported as the local time in Uganda, three hours wrong.
//
// The hub owns the place → IANA zone table (api/lib/place-tz.js), so the CLI
// asks for the clock line here — exactly as it already asks for the tool
// catalog. The reply is a ready-to-prepend system message.
//
// It carries no policy gate: it reads the system clock and a static table,
// stores nothing, and has no side effects. The caller only sends text that
// already looks like a question about time.
//
// POST (not GET) because the message is arbitrary user text: a query string
// would hit URL limits and land in access logs.
router.post('/time-context', express.json({ limit: '8kb' }), (req, res) => {
    const text = String((req.body && req.body.text) || '').slice(0, 4000);
    const system = placeTz.timeContext(text);
    if (!system) {
        // Not a question about time — the caller must not pay for a system
        // message (and must not rewrite its prompt prefix) for no reason.
        return res.json({ ok: true, time_related: false, system: null });
    }
    const now = new Date();
    const place = placeTz.resolvePlace(text);
    res.json({
        ok: true,
        time_related: true,
        system,
        utc: now.toISOString(),
        place: place ? { zone: place.zone, label: place.label, source: place.source } : null
    });
});

// ── GET /api/tools — the bees that share tools ──────────────────────────────
router.get('/', (req, res) => {
    const tool = req.query.tool;
    const all = orchestrator
        ? Array.from(orchestrator.nodes.values()).filter((n) => (typeof orchestrator.isLive === 'function' ? orchestrator.isLive(n) : n.status !== 'offline'))
        : [];
    const withTools = all
        .filter((n) => n.tools && n.tools.length > 0)
        .map((n) => ({
            node_id: n.node_id,
            name: n.name,
            tools: n.tools,
            tools_port: n.tools_port,
            location: n.location || {},
            lan_ip: n.lan_ip,
            uptime_seconds: n.uptime_seconds
        }));
    if (tool) {
        const filtered = withTools.filter((n) => n.tools.includes(tool));
        return res.json({ tool, available: filtered.length, nodes: filtered });
    }
    res.json({
        total: withTools.length,
        nodes: withTools,
        // the hub itself is always a provider — this is the authoritative list
        catalog: toolkit.catalog().map((t) => ({ name: t.name, capability: t.capability, tier: t.tier, default_verdict: t.default_verdict, advertised: t.advertised, runs_on: t.runs_on })),
    });
});

// ── the node proxy (used when a tool must run on a bee) ─────────────────────
async function invokeOnNode(tool, args, timeoutMs) {
    if (!orchestrator) return { ok: false, error: 'the node registry is not ready' };
    const all = Array.from(orchestrator.nodes.values())
        .filter((n) => (typeof orchestrator.isLive === 'function' ? orchestrator.isLive(n) : n.status !== 'offline')
          && (n.tools || []).includes(tool) && n.tools_port > 0);
    if (!all.length) return { ok: false, error: `no bee on the hive is sharing '${tool}'` };
    const node = all.sort((a, b) => (a.total_cpu_percent || 0) - (b.total_cpu_percent || 0))[0];
    const hosts = [];
    if (node.lan_ip) hosts.push(node.lan_ip);
    if (node.ip && node.ip !== node.lan_ip) hosts.push(node.ip);
    hosts.push('127.0.0.1', 'localhost');

    const payload = JSON.stringify(args || {});
    let lastError = null;
    for (const host of hosts) {
        for (const [method, url] of [
            ['POST', `http://${host}:${node.tools_port}/tool/${encodeURIComponent(tool)}`],
            ['GET', `http://${host}:${node.tools_port}/${encodeURIComponent(tool)}?${new URLSearchParams(
                Object.entries(args || {}).filter(([, v]) => v !== undefined && v !== null && typeof v !== 'object')
                    .map(([k, v]) => [k, String(v)])).toString()}`],
        ]) {
            let timer = null;
            try {
                const ctrl = new AbortController();
                timer = setTimeout(() => ctrl.abort(), timeoutMs);
                const r = await fetch(url, {
                    method,
                    signal: ctrl.signal,
                    headers: method === 'POST' ? { 'Content-Type': 'application/json' } : undefined,
                    body: method === 'POST' ? payload : undefined,
                });
                clearTimeout(timer);
                const text = await r.text();
                let data;
                try { data = JSON.parse(text); } catch (_e) { data = { raw: text }; }
                if (!r.ok) {
                    lastError = new Error(`HTTP ${r.status}: ${text.slice(0, 200)}`);
                    continue;
                }
                return { ok: true, node: node.name, provider: node.node_id, data };
            } catch (e) {
                if (timer) clearTimeout(timer);
                lastError = e;
            }
        }
    }
    return { ok: false, error: `could not reach ${node.name}: ${lastError ? lastError.message : 'no route'}` };
}

// ── the invoke handler (shared by GET and POST) ────────────────────────────
async function handleInvoke(req, res) {
    const rawName = req.params.tool;
    const tool = toolkit.resolveTool(rawName);
    const wantsNode = String(req.query.via || (req.body && req.body.via) || '').toLowerCase() === 'node';

    // A tool the hub does not know (e.g. a bee-specific one) goes straight
    // to the node path. A tool the hub DOES know runs on the hub unless the
    // caller explicitly asked for a bee.
    if (!tool && !wantsNode) {
        const r = await invokeOnNode(rawName, req.body || {}, 8000);
        if (!r.ok) {
            return res.status(404).json({
                error: `unknown tool '${rawName}'`,
                hint: 'GET /api/tools/catalog lists every tool the hive knows',
            });
        }
        return res.json({ tool: rawName, ok: true, via: 'node', node: r.node, provider: r.provider, data: r.data });
    }

    const args = (req.method === 'POST' && req.body && typeof req.body === 'object') ? { ...req.body } : { ...req.query };
    delete args.via;

    if (wantsNode) {
        const r = await invokeOnNode(tool ? tool.name : rawName, args, 15000);
        if (!r.ok) return res.status(502).json({ error: r.error });
        return res.json({ tool: tool ? tool.name : rawName, ok: true, via: 'node', node: r.node, provider: r.provider, data: r.data });
    }

    const principal = getVisitorId(req, res);
    const result = await toolkit.execute(tool ? tool.name : rawName, args, {
        principal,
        transport: 'hive-tool',
        ip: req.ip,
        isAdmin: isAdmin(req),
        reason: `hivv call ${tool ? tool.name : rawName}`,
        via: 'hub',
    });

    const name = result.tool || rawName;

    // Policy verdicts get the same HTTP shapes the rest of the OS uses.
    if (result.policy && result.policy.verdict === 'deny') {
        return res.status(403).json({
            verdict: 'NO', capability: result.policy.capability, rule: result.policy.rule,
            error: `policy refused '${result.policy.capability}' — ${result.policy.rule}`,
        });
    }
    if (result.policy && result.policy.verdict === 'ask') {
        return res.status(202).json({
            verdict: 'MAYBE', capability: result.policy.capability, rule: result.policy.rule,
            grant_id: result.policy.grant_id,
            message: `human approval required — approve with: hivv approve ${result.policy.grant_id}`,
        });
    }
    if (result.policy) {
        res.setHeader('X-Hivv-Policy', `${String(result.policy.verdict || 'allow').toUpperCase()} ${result.policy.rule || ''}`.trim());
    }
    if (!result.ok) {
        return res.status(400).json({ tool: name, ok: false, error: result.error, policy: result.policy || null });
    }
    return res.json({ tool: name, ok: true, via: result.via || 'hub', data: result.data, policy: result.policy || null });
}

// ── GET /api/tools/usage — the catalog AND how much it is actually used ────
// "Keep track of all the tools we can use" needs two different truths side
// by side: what the hive HAS (the catalog — always known) and how much it
// is USED (measured). They are reported separately because they are
// different kinds of number:
//
//   calls     telemetry tool_calls_total — counted since the GATEWAY
//             STARTED. Absent means a measured 0 (the counter increments on
//             every call, so nothing observed is nothing that happened).
//   requests  provenance tool_names — durable, over ?days, survives a
//             restart. NULL when there is no database: no data, not zero.
//
// A tool nobody has called yet is therefore "0 calls this boot, no durable
// history" — not "unpopular". The window travels with the numbers so a
// reader can never mistake one for the other.
router.get('/usage', async (req, res) => {
    const days = Math.min(Math.max(1, parseInt(req.query.days, 10) || 30), 365);
    const catalog = toolkit.catalog();

    // 1 · in-process counters (always available, resets on restart)
    let calls = null;
    let telemetryWindow = null;
    try {
        const telemetry = require('../lib/telemetry');
        calls = Object.create(null);
        telemetryWindow = 'since gateway start';
        for (const c of telemetry.countersList()) {
            if (c.metric !== 'tool_calls_total') continue;
            const t = c.labels && c.labels.tool;
            if (!t) continue;
            const slot = calls[t] || (calls[t] = { ok: 0, error: 0 });
            const st = c.labels.status;
            if (st === 'ok') slot.ok += c.value;
            else if (st === 'error') slot.error += c.value;
            else slot.error += c.value;   // unknown status still counts as not-ok
        }
    } catch (_e) {
        calls = null;            // telemetry absent -> null, never zeros
        telemetryWindow = null;
    }

    // 2 · durable provenance (survives restarts; null without a database)
    let requests = null;
    let requestsError = null;
    try {
        if (pool) {
            // tool_names is JSONB, not a text[] — unnest() does not exist for
            // it and threw "function unnest(jsonb) does not exist", which the
            // catch below then reported as "no database". A QUERY BUG dressed
            // as absent infrastructure is the worst kind of wrong answer, so
            // the reason is carried out now instead of swallowed.
            const r = await pool.query(
                'SELECT t AS tool, count(*)::int AS requests, '
                + '       count(*) FILTER (WHERE success)::int AS ok '
                + '  FROM hivv_request_provenance, '
                + '       LATERAL jsonb_array_elements_text(tool_names) AS t '
                + ' WHERE created_at > NOW() - ($1 || \' days\')::interval '
                + '   AND tool_names IS NOT NULL '
                + '   AND jsonb_typeof(tool_names) = \'array\' '
                + '   AND t <> \'\' '   // 32 rows carry an empty name — not a tool
                + ' GROUP BY t ORDER BY requests DESC LIMIT 200',
                [String(days)]);
            requests = Object.create(null);
            for (const row of r.rows) {
                requests[row.tool] = { requests: row.requests, ok: row.ok };
            }
        }
    } catch (e) {
        requests = null;
        // Distinguish "no database" (expected, local-first) from "the query
        // broke" (a bug). Both render null, but only one is honest about why.
        requestsError = pool ? ('query failed: ' + String(e.message || e).slice(0, 160))
                             : 'no database on this gateway';
    }

    res.set('Cache-Control', 'public, max-age=30');
    res.json({
        ok: true,
        total: catalog.length,
        window: {
            calls: telemetryWindow,
            requests: requests ? days + ' days' : null,
            // why the durable window is absent — never a bare null that a
            // reader has to guess at
            requests_note: requestsError,
        },
        sources: {
            catalog: 'api/lib/toolkit.js',
            calls: telemetryWindow ? 'telemetry tool_calls_total' : null,
            requests: requests ? 'hivv_request_provenance.tool_names' : null,
        },
        tools: catalog.map((t) => {
            const c = calls ? (calls[t.name] || { ok: 0, error: 0 }) : null;
            const p = requests ? (requests[t.name] || null) : null;
            return {
                name: t.name,
                description: t.description,
                capability: t.capability,
                tier: t.tier,
                default_verdict: t.default_verdict,
                advertised: t.advertised,
                runs_on: t.runs_on,
                aliases: t.aliases,
                // null = no data on that axis; never a zero we did not measure
                calls: c,
                requests: p,
            };
        }),
    });
});

router.get('/:tool/invoke', handleInvoke);
router.post('/:tool/invoke', express.json({ limit: '1mb' }), handleInvoke);

// ── GET /api/tools/:tool — the schema for one tool ─────────────────────────
router.get('/:tool', (req, res) => {
    const tool = toolkit.resolveTool(req.params.tool);
    if (!tool) return res.status(404).json({ error: `unknown tool '${req.params.tool}'` });
    const cap = caps.get(tool.capability);
    res.json({
        name: tool.name,
        aliases: tool.aliases || [],
        description: tool.description,
        capability: tool.capability,
        tier: cap ? cap.tier : 'unknown',
        default_verdict: cap ? cap.default_verdict : 'ask',
        advertised: (() => { try { return tool.advertise ? tool.advertise() !== false : true; } catch (_e) { return true; } })(),
        runs_on: tool.runs || ['hub'],
        parameters: tool.parameters,
    });
});

module.exports = router;
