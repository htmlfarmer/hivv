// api/routes/dial-routes.js — "connect once, then go direct" (HIVV_OPENCODE_PLAN).
//
// The shim (`hivv dial`, a localhost OpenAI-compatible proxy) calls:
//   POST /api/route/dial   — rarely: scored candidate list (endpoints + stick
//                            keys + tickets) so requests can bypass the hub
//   POST /api/route/report — per request, async: perf + warm-sticky feedback
//                            without being in the hot path
// The routing brain does SELECTION here; the data plane goes point-to-point.
// NAT'd/unreachable bees fall back to the always-last "transport: hub"
// candidate (relay path), so the shim degrades to today's behavior, never dead.

const express = require('express');
const crypto = require('crypto');
const os = require('os');
const dialLib = require('../lib/dial');   // normalizeChatUrl / isChatUrl (the dial-shim 404)
const provenance = require('../lib/request-provenance');   // the ledger + the LIVE wire

const router = express.Router();

let orchestrator = null;
let aiRouter = null;
let perfLib = null;
router.inject = (orch, rtr, perf) => { orchestrator = orch; aiRouter = rtr; perfLib = perf; };

const HUB_BASE = (process.env.HIVV_HUB || 'https://hivv.org').replace(/\/+$/, '');
const MODES = ['balanced', 'quality', 'fast', 'cost', 'private', 'trusted'];
const DIAL_SECRET = crypto.randomBytes(32); // per-boot: tickets are freshness tokens, not identity

// Simple per-IP limiter (dials are rare; 120/min is generous).
// TWO BUCKETS, ON PURPOSE: /report fires once per completion while /dial fires
// once per few — sharing one counter would let a busy chat session spend the
// whole budget on reports and then get its DIALS refused, which breaks the
// chat path instead of the telemetry. Same ceiling, separate accounts.
const _hits = new Map();
function _rateLimited(ip, bucket = 'dial') {
  const now = Date.now();
  const key = bucket + '|' + ip;
  const e = _hits.get(key);
  if (!e || now > e.reset) { _hits.set(key, { n: 1, reset: now + 60000 }); return false; }
  e.n++;
  if (_hits.size > 5000) for (const [k, v] of _hits) if (now > v.reset) _hits.delete(k);
  return e.n > 120;
}

function _mintTicket(nodeId) {
  const exp = Math.floor(Date.now() / 1000) + 3600;
  const sig = crypto.createHmac('sha256', DIAL_SECRET)
    .update(`${nodeId}|${exp}`).digest('base64url');
  return Buffer.from(JSON.stringify({ n: nodeId, e: exp, s: sig })).toString('base64url');
}

// The context window a DIRECT candidate can actually hold — cheapest truth
// first, 0 = UNKNOWN (an unknown candidate is NEVER skipped; see
// dial.skipOversized). The 15-minute 35k-prompt retest: every small-ctx
// candidate used to be dialled and timed out before the hub (which trims)
// was reached, and this door already RECEIVES prompt_est — the ladder can
// know before it dials.
const LOCAL_CTX_FALLBACK = 16384; // the measured common case for a hub-local
                                 // llama.cpp slot when nothing publishes one
function _candidateCtx(t) {
  if (!t) return 0;
  // 1. the endpoint row's own hint, if discovery/ops ever attached one.
  const row = Number(t.ctx ?? t.n_ctx ?? t.context_length ?? 0) || 0;
  if (row > 0) return row;
  // 2. the PUBLISHED window (heartbeat local_models[].ctx_slot): the bee's
  //    real slot size, which a model NAME cannot tell you — "-c 4096 -np 4"
  //    is four 1024-token slots behind a name the table calls 32768. Works
  //    for peers AND for hub-local targets once this box is a registered bee.
  try {
    if (typeof aiRouter?._publishedCtxSlot === 'function') {
      const pub = Number(aiRouter._publishedCtxSlot(t)) || 0;
      if (pub > 0) return pub;
    }
  } catch (_e) { /* unknown, not small */ }
  // 3. a HUB-LOCAL endpoint with nothing published: the conservative default
  //    (the measured common case). Only loopback gets this — a remote/peer
  //    candidate with no published ctx stays UNKNOWN (never skipped: skipping
  //    every unknown would empty the ladder).
  try {
    if (typeof aiRouter?._isLocalUrl === 'function' && aiRouter._isLocalUrl(t.url)) {
      return LOCAL_CTX_FALLBACK;
    }
  } catch (_e) { /* fall through */ }
  return 0;
}

// Bearer → user principal (same contract as /v1/chat/completions A2 auth).
async function _principal(req) {
  const h = req.headers.authorization || '';
  if (!h.toLowerCase().startsWith('bearer ')) return null;
  const token = h.slice(7).trim();
  if (!token) return null;
  try {
    const pool = require('../server').pool;
    const r = await pool.query('SELECT id FROM users WHERE api_key = $1 LIMIT 1', [token]);
    return r.rows.length ? `user:${r.rows[0].id}` : null;
  } catch (_e) {
    return null;
  }
}

// ── POST /api/route/dial ─────────────────────────────────────────────────
router.post('/dial', async (req, res) => {
  const ip = req.ip || req.connection?.remoteAddress || '?';
  if (_rateLimited(ip)) return res.status(429).json({ error: 'dial rate limit' });
  if (!aiRouter) return res.status(503).json({ error: 'router not ready' });

  const b = req.body || {};
  const mode = MODES.includes(b.mode) ? b.mode : 'balanced';
  const promptEst = Math.max(0, parseInt(b.prompt_est, 10) || 0);
  const tools = !!b.tools;
  const shim = String(b.shim || 'anon').slice(0, 64);
  const shimHost = String(b.shim_host || '').slice(0, 128);
  const principal = `shim:${shim}`; // shim-side stickiness (reports use the same key space)

  try {
    let targets = aiRouter.getAllEndpoints();
    // Hub-local endpoints (localhost:PORT) are only reachable when the shim
    // runs ON this box — hostname match, not IP (Caddy makes every caller
    // look like 127.0.0.1).
    if (shimHost !== os.hostname()) {
      targets = targets.filter(t => !aiRouter._isLocalUrl(t.url));
    }
    // Tool-capability filter — same rule as the chat path (A3), same fallback.
    if (tools && targets.length) {
      const capable = targets.filter(t => aiRouter._toolCapable(t));
      if (capable.length) targets = capable;
    }
    const ordered = await aiRouter._orderByMode(targets, mode, {
      promptEst, tools, principal,
    });

    // ── CONTEXT FAST-REJECT (the 15-minute 35k-prompt retest) ───────────
    // prompt_est is the shim's len(raw)//4 of the WHOLE body (tools
    // included), so a direct candidate whose window provably cannot hold it
    // is SKIPPED here — not dialled, timed out and only then rotated past
    // (the ~10 extra peer hops before the hub, which trims, was reached at
    // 23:56). Unknown ctx is never skipped, and the hub below is appended
    // UNCONDITIONALLY (hasFallback: true) — all directs skipped ⇒ the
    // ladder IS the hub, which is exactly correct.
    const dialId = crypto.randomBytes(8).toString('hex');
    const { kept: orderKept, skipped } = dialLib.skipOversized(
      ordered, promptEst, _candidateCtx, { hasFallback: true });
    for (const s of skipped) {
      const t = s.target;
      const label = t.name || t.nodeId || t.url || 'candidate';
      console.log(`[DIAL] ${dialId} prompt_est=${promptEst} > ${label} ctx=${s.ctx} → skipping`);
    }

    // THE ENDPOINT THE SHIM WILL ACTUALLY POST TO (found 2026-12-10).
    // `t.url` used to be handed out VERBATIM, and an env-seeded
    // `http://localhost:8090/v1/models` is not a slower candidate — it is
    // a GUARANTEED 404 that llama.cpp answers with *File Not Found*, which
    // the shim passed straight through to OpenCode. Rewrite it to the chat
    // url, REFUSE one that still is not a chat path (an ollama
    // `/api/tags` can never answer this POST — drop it and let the next
    // candidate, and always the hub, take its place), and never hand out
    // the same endpoint twice.
    const seenEndpoints = new Set();
    const candidates = [];
    for (const t of orderKept) {
      if (candidates.length >= 6) break;
      const endpoint = dialLib.normalizeChatUrl(t.url);
      if (!dialLib.isChatUrl(endpoint) || seenEndpoints.has(endpoint)) continue;
      seenEndpoints.add(endpoint);
      candidates.push({
        transport: 'direct',
        endpoint,
        node_id: t.nodeId || 'localhost',
        model: t.model || 'local',
        stick_key: aiRouter.stickyKeyFor(t),
        ticket: _mintTicket(t.nodeId || 'localhost'),
      });
    }
    // Always-present safety net: relay/NAT/direct-fail all land here, which is
    // exactly today's hub path — the shim degrades to status quo, never dead.
    candidates.push({
      transport: 'hub',
      endpoint: `${HUB_BASE}/v1/chat/completions`,
      node_id: 'hub',
      model: 'auto',
      stick_key: null,
      ticket: _mintTicket('hub'),
    });

    console.log(`[DIAL] ${dialId} shim=${shim} mode=${mode} prompt_est=${promptEst} `
      + `tools=${tools} → ${candidates.length} candidate(s) `
      + `(${candidates.map(c => c.transport === 'hub' ? 'hub' : c.node_id).join(',')})`
      + (skipped.length
        ? ` · skipped ${skipped.length} oversized (ctx < ${Math.ceil(promptEst / 0.8)})`
        : ''));
    res.json({ v: 1, dial_id: dialId, candidates });
  } catch (e) {
    console.log(`[DIAL] dial failed: ${e.message}`);
    res.status(500).json({ error: `dial failed: ${e.message}` });
  }
});

// ── POST /api/route/report ───────────────────────────────────────────────
// Async result from the shim: keeps perf + warm-sticky working while the hot
// path bypasses us. Report-only signal — never blocks, never trusted blindly
// (spoofing your own reports only poisons your own routing reputation).
//
// WHY THIS DOOR NOW ALSO KEEPS THE LEDGER (2026-12-17)
// The shim forwards the completion STRAIGHT TO THE BEE, so the router never
// runs and nothing else in the hub learns the request happened. Found live:
// seven real requests in one morning left no provenance row, no usage row and
// no live-bus event — /live/ showed yesterday, /api/public/status said
// "0 today", and the honest page was the only one lying by omission. This
// door is the hub's ONLY per-request signal about that traffic, so it records
// it here. Two laws it keeps:
//   * transport 'hub' is EXCLUDED — that request passed through the hub and
//     was already recorded there; writing it again would double-count.
//   * it is still report-only telemetry: a spoofed report poisons the
//     reporter's own routing reputation and their own row, never anyone else's.
router.post('/report', async (req, res) => {
  const b = req.body || {};
  try {
    if (_rateLimited(req.ip || '', 'report')) {
      return res.status(429).json({ ok: false, error: 'report rate limit' });
    }
    const nodeId = String(b.node_id || '').slice(0, 128);
    const model = String(b.model || '').slice(0, 256);
    const stick = String(b.stick_key || '').slice(0, 320);
    const ok = !!b.ok;
    const latencyMs = Math.max(0, parseInt(b.latency_ms, 10) || 0);
    const tps = Math.max(0, parseInt(b.tps, 10) || 0);
    const promptTps = Math.max(0, parseInt(b.prompt_tps, 10) || 0);
    // The RAW transport decides who served it; 'via' is the perf label.
    const rawTransport = String(b.transport || '');
    const via = rawTransport === 'relay' ? 'relay' : 'direct';
    const hubServed = rawTransport === 'hub' || rawTransport === 'local-key';
    if (nodeId && model) {
      perfLib?.record({
        node: nodeId, model, tps, latencyMs, ok, via, promptTps,
      });
    }
    if (stick && ok) {
      const shim = String(b.shim || 'anon').slice(0, 64);
      aiRouter?._stickySet({ principal: `shim:${shim}` }, stick);
    }
    if (nodeId && model && !hubServed) {
      // Fires the live-bus RESULT (the wire above) even with no database —
      // record() emits before it ever looks for a pool, which is exactly what
      // a local-first install needs. No prompt, no tokens we never measured:
      // who answered, how long, did it work.
      provenance.recordAsync({
        request_id: crypto.randomUUID(),
        endpoint: '/v1/chat/completions',
        method: 'POST',
        feature: 'dial',
        status: ok ? 'success' : 'error',
        ip_address: req.ip || null,
        user_agent: req.headers && req.headers['user-agent'],
        model,
        answered_by: nodeId,
        answered_by_node: nodeId,
        transport: via,
        duration_ms: latencyMs,
        success: ok,
      });
    }
    res.json({ ok: true });
  } catch (e) {
    res.json({ ok: false, error: String(e.message).slice(0, 120) });
  }
});

module.exports = router;
