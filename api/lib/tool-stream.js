// api/lib/tool-stream.js — run a tool loop inside a STREAMING chat response.
//
// THE PROBLEM
// ───────────
// The hub's non-streaming chat path runs a tool loop: the model asks for a
// tool, the hub runs it, feeds the result back, and the model answers. That
// path was easy — the whole response is in memory.
//
// The STREAMING path is the default for /api/chat, and it was never able to
// do that. The router writes provider frames straight to the response
// socket, so by the time we see a tool_call it has already been sent to the
// client. A client that receives an unexpected tool_call will try to execute
// it itself — double execution, and the tool runs on the wrong machine.
//
// WHAT THIS DOES
// ──────────────
// It intercepts the SSE stream and holds back the frames that carry tool
// calls, forwarding content frames to the client as they arrive:
//
//   round 1  → model asks for `current_time`
//              → the tool_call frames are HELD (never reach the client)
//              → the hub runs the tool
//   round 2  → model answers with the time
//              → content frames stream to the client normally
//
// The client sees ONE clean answer. It never sees a tool_call it did not ask
// for, and it never has to implement a tool loop of its own.
//
// This mirrors what LiteLLM's proxy does for OpenAI-compatible clients.
//
// ── THE OWNERSHIP LAW (2026-12-08) ────────────────────────────────────────
//
// The hub may only EXECUTE tool calls for tools IT attached to the request.
// A client that sends its OWN `tools` array (OpenCode, Cline, any
// OpenAI-compatible client with its own tools) gets nothing attached by the
// hub — so every tool_call in the response belongs to the CLIENT and must be
// FORWARDED untouched: the client executes it and posts the tool result back
// with its next request.
//
// Before this law, the interceptor held EVERY tool_call frame and the hub
// ran it hub-side: the model called the client's `execute`, the hub's
// toolkit answered `unknown tool 'execute'`, the model burned its rounds,
// and the stream ended on finish_reason:"tool_calls" with NO content —
// every tool-using OpenCode session through hivv.org returned an empty
// answer (reproduced 3/3 live).
//
// The caller says who owns the round via constructor opts:
//   clientOwnedTools: true  → the client supplied its tools: forward all.
//   hubToolNames: Set       → the hub's own attached tool names (aliases
//                             included): hold for hub execution. A name
//                             NOT in the set is forwarded too (defensive:
//                             a model hallucinating a tool name the client
//                             owns must still reach the client).
//   (neither)               → legacy default: hold everything, as before.
//
// ROUND-LEVEL ATOMICITY: one round is resolved to ONE owner (a model only
// ever sees one tools array, so a mixed round is a hallucination). A
// client-owned round forwards its held frames in arrival order, then the
// terminator, and the caller ends the stream — the hub never runs a call
// the client also saw, and never spends a hub round on it.
//
// SSE RULES (learned the hard way — see AGENTS.md)
// ───────────────────────────────────────────────
//   · every frame is separated by a blank line (\n\n)
//   · a TCP read can split a frame in half, so lines are BUFFERED
//   · the stream ends with `data: [DONE]`
//   · custom frames stay choice-less (top-level keys, never finish_reason)
//   · THE FINISH IS HELD WITH THE TERMINATOR (2026-12-15): a frame carrying
//     a truthy `choices[0].finish_reason` is held back exactly like [DONE].
//     A finish frame has an EMPTY delta, so it classified as 'other' and was
//     forwarded immediately — while the tool_call frames it described were
//     still held for release(). The wire then read `finish → tool_calls`, and
//     OpenCode (AI-SDK) threw "OpenAI Chat received content after the finish
//     reason" on EVERY tool-using turn (reproduced 2/2 live against
//     hivv.org, 2026-12-15). release() now emits:
//     held tool frames → the finish → trailers → [DONE].

// ── frame parsing ───────────────────────────────────────────────────────────

/**
 * Split a buffer into complete SSE frames.
 * @returns {{frames: string[], rest: string}}
 */
function splitFrames(buffer) {
    const frames = [];
    let rest = String(buffer || '');
    let idx;
    while ((idx = rest.indexOf('\n\n')) !== -1) {
        frames.push(rest.slice(0, idx));
        rest = rest.slice(idx + 2);
    }
    return { frames, rest };
}

/**
 * Read the JSON payload out of one SSE frame.
 * @returns {object|null} the parsed `data:` payload, or null
 */
function framePayload(frame) {
    const text = String(frame || '');
    const lines = text.split('\n');
    for (const line of lines) {
        if (!line.startsWith('data:')) continue;
        const data = line.slice(5).trim();
        if (!data || data === '[DONE]') continue;
        try { return JSON.parse(data); } catch (_e) { return null; }
    }
    return null;
}

/**
 * Decide what a frame is.
 * @returns {{kind:'tool'|'content'|'other', toolCalls?:Array, content?:string}}
 */
function classifyFrame(frame) {
    const payload = framePayload(frame);
    if (!payload) return { kind: 'other' };
    const choice = payload.choices && payload.choices[0];
    const delta = choice && choice.delta;
    if (delta && Array.isArray(delta.tool_calls) && delta.tool_calls.length) {
        return { kind: 'tool', toolCalls: delta.tool_calls };
    }
    if (delta && typeof delta.content === 'string' && delta.content) {
        return { kind: 'content', content: delta.content };
    }
    return { kind: 'other' };
}

/**
 * The `finish_reason` a frame carries, or null.
 *
 * A finish frame has an EMPTY delta (or none at all), so classifyFrame()
 * calls it 'other' — which is exactly how it used to be forwarded in front
 * of the tool_call frames it describes. Truthy check: every content frame
 * ships `finish_reason: null`.
 * @returns {string|null}
 */
function finishReasonOf(frame) {
    const payload = framePayload(frame);
    if (!payload || !Array.isArray(payload.choices)) return null;
    const fr = payload.choices[0] && payload.choices[0].finish_reason;
    return fr ? String(fr) : null;
}

/** True for the `data: [DONE]` terminator. */
function isDoneFrame(frame) {
    return /data:\s*\[DONE\]/i.test(String(frame || ''));
}

/**
 * Merge OpenAI-style streamed tool_call deltas into complete tool calls.
 * Deltas arrive as {index, id?, type?, function:{name?, arguments?}} and must
 * be concatenated by index.
 */
function mergeToolCalls(deltas) {
    const byIndex = new Map();
    for (const d of (deltas || [])) {
        const idx = typeof d.index === 'number' ? d.index : byIndex.size;
        const cur = byIndex.get(idx) || { index: idx, id: null, type: 'function', function: { name: '', arguments: '' } };
        if (d.id) cur.id = d.id;
        if (d.type) cur.type = d.type;
        if (d.function) {
            if (d.function.name) cur.function.name += d.function.name;
            if (d.function.arguments) cur.function.arguments += d.function.arguments;
        }
        byIndex.set(idx, cur);
    }
    return [...byIndex.values()].sort((a, b) => a.index - b.index);
}

// ── the interceptor ─────────────────────────────────────────────────────────

/**
 * A response-like object the router can write to. It forwards content frames
 * to the real response as they arrive and holds back tool-call frames.
 */
class ToolStreamInterceptor {
    /**
     * @param {object} realRes   the real express response
     * @param {object} opts
     * @param {number} opts.maxRounds  how many model rounds to allow (default 5)
     * @param {boolean} [opts.clientOwnedTools]  the CLIENT supplied the tools:
     *   every tool frame belongs to it and is forwarded, never executed.
     * @param {Iterable<string>} [opts.hubToolNames]  the names (canonical +
     *   aliases) of the tools the HUB attached: only those are held for hub
     *   execution; anything else is forwarded. Absent → legacy hold-all.
     */
    constructor(realRes, opts = {}) {
        this.real = realRes;
        this.maxRounds = Math.max(1, parseInt(opts.maxRounds) || 5);
        this.clientOwnedTools = !!opts.clientOwnedTools;
        this.hubToolNames = opts.hubToolNames
            ? new Set([...opts.hubToolNames].map((n) => String(n).toLowerCase()))
            : null;
        this._decision = undefined;   // round owner, resolved once (lazily)
        this.buffer = '';             // partial frame, waiting for its separator
        this.heldTools = [];          // tool_call frames (never sent to the client)
        this.heldEnd = [];            // the finish + trailers + [DONE] for this round
        this.sawFinish = false;       // a finish frame has been seen this round
        this.toolDeltas = [];         // tool_call deltas seen this round
        this.content = '';            // assistant content seen this round
        this.headers = {};
        this.statusCode = 200;
        this.ended = false;
        this.headersSent = false;
        this.round = 0;
        this.framesForwarded = 0;
        this.finished = false;
    }

    // ── the response API the router uses ─────────────────────────────────────
    setHeader(name, value) {
        this.headers[name] = value;
        this.headersSent = true;
        try { this.real.setHeader(name, value); } catch (_e) { /* already sent */ }
    }
    getHeader(name) { return this.headers[name]; }
    removeHeader(name) {
        delete this.headers[name];
        try { this.real.removeHeader(name); } catch (_e) { void _e; }
    }
    write(chunk) {
        this.buffer += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
        this._drain();
        return true;
    }
    end(chunk) {
        if (chunk !== undefined && chunk !== null && chunk !== '') this.write(chunk);
        if (this.buffer.trim()) {
            // a final frame that never got its blank-line separator
            const frame = this.buffer;
            this.buffer = '';
            this._handleFrame(frame);
        }
        this.ended = true;
        // NOTE: we do NOT close the real response here. The router ends every
        // round, but a round that asked for a tool must not close the stream —
        // the hub is going to run the tool and ask the model again. The
        // caller decides when the HTTP response really ends: finish().
    }

    /** Close the real response. Call this exactly once, at the very end. */
    finish() {
        if (this.finished) return;
        // Safety net: never close the socket with frames still held. Every
        // current call site releases first (so this is a no-op there), but a
        // path that ends the stream without releasing must not produce the
        // OTHER strict-client failure — "stream ended without finish_reason".
        this.release();
        this.finished = true;
        try { this.real.end(); } catch (_e) { /* client gone */ }
    }

    // ── internals ───────────────────────────────────────────────────────────
    _drain() {
        const { frames, rest } = splitFrames(this.buffer);
        this.buffer = rest;
        for (const frame of frames) this._handleFrame(frame);
    }

    _handleFrame(frame) {
        const info = classifyFrame(frame);
        if (info.kind === 'tool') {
            this.toolDeltas.push(...info.toolCalls);
            this.heldTools.push(frame);      // hold it back — the client must not see it
            return;
        }
        if (info.kind === 'content') {
            this.content += info.content;
            // Content that arrives AFTER the finish would violate the same
            // law — splice it in front of the finish instead of forwarding it.
            if (this.sawFinish) { this._holdAfterFinish(frame); return; }
            this._forward(frame);
            return;
        }
        // 'other' — the terminator, the finish, the stats/usage frames,
        // provider markers. All of them belong to the round we are in: hold
        // them, because if this round turns out to be a tool call the stream
        // must continue — and because the finish must never overtake the
        // tool_call frames it describes.
        if (isDoneFrame(frame)) {
            this.heldEnd.push(frame);
            return;
        }
        if (finishReasonOf(frame)) {
            this.sawFinish = true;
            this.heldEnd.push(frame);
            return;
        }
        if (this.sawFinish) { this._holdAfterFinish(frame); return; }  // a trailer (usage/stats)
        this._forward(frame);
    }

    /**
     * Hold a frame that arrived AFTER the finish. A payload frame (content)
     * goes in FRONT of the finish — the finish must be the last thing that
     * describes the answer; a trailer (usage, stats) keeps its arrival order
     * behind it. [DONE] always ends up last (see release()).
     */
    _holdAfterFinish(frame) {
        if (!this.sawFinish) { this._forward(frame); return; }
        if (classifyFrame(frame).kind === 'content') {
            const fi = this.heldEnd.findIndex((f) => finishReasonOf(f));
            if (fi >= 0) { this.heldEnd.splice(fi, 0, frame); return; }
        }
        this.heldEnd.push(frame);
    }

    _forward(frame) {
        this.framesForwarded++;
        try { this.real.write(frame + '\n\n'); } catch (_e) { /* client gone */ }
    }

    /** The tool calls the model asked for this round (complete, merged). */
    toolCalls() {
        return mergeToolCalls(this.toolDeltas);
    }

    /**
     * Resolve — ONCE — who owns this round's tool calls:
     *   'client' → they name tools the CLIENT supplied (or a name outside the
     *              hub's attached set): release() FORWARDS them, with the
     *              terminator, and the caller ends the stream. The client
     *              executes them and posts the results back — the hub never
     *              runs them and never spends a hub round on them.
     *   'hub'    → they name the hub's own attached tools: release() drops
     *              the frames (the hub ran them) — the classic loop.
     *   null     → this round asked for no tools.
     * Resolved lazily so the caller (before release) and release() itself
     * always see the same answer.
     */
    _resolveRound() {
        if (this._decision !== undefined) return this._decision;
        this._decision = null;
        if (this.toolDeltas.length) {
            if (this.clientOwnedTools) {
                this._decision = 'client';
            } else if (this.hubToolNames === null) {
                // No ownership signal given (legacy construction): hold all,
                // exactly as this class always has.
                this._decision = 'hub';
            } else {
                const names = this.toolCalls()
                    .map((c) => String((c.function && c.function.name) || '').toLowerCase());
                this._decision = (names.length > 0 && names.every((n) => this.hubToolNames.has(n)))
                    ? 'hub' : 'client';
            }
        }
        return this._decision;
    }

    /**
     * True when this round's tool calls belong to the CLIENT: their frames
     * are (or will be) forwarded untouched and the hub must NOT execute them.
     */
    passthroughRound() {
        return this._resolveRound() === 'client';
    }

    /** True when this round asked for at least one tool. */
    hadToolCalls() {
        return this.toolDeltas.length > 0;
    }

    /**
     * The assistant message for this round, in the shape the next request
     * needs: {role:'assistant', content, tool_calls}.
     */
    assistantMessage() {
        const calls = this.toolCalls();
        const msg = { role: 'assistant', content: this.content || null };
        if (calls.length) msg.tool_calls = calls;
        return msg;
    }

    /**
     * End this round's stream.
     *
     * The held TOOL frames are forwarded IN ARRIVAL ORDER when the round is
     * client-owned (they belong to the client — it executes them and sends
     * the results back with its next request), or dropped, never sent, when
     * the round is hub-owned (the hub ran them — the client asked a question,
     * not for a tool call). Either way the held terminator is forwarded
     * LAST, so the client's SSE closes cleanly and finish_reason always
     * arrives after the frames it describes.
     *
     * ORDER (the 2026-12-15 law): held TOOL frames → the finish → trailers
     * (usage/stats, in arrival order) → [DONE]. [DONE] is moved to the very
     * end because the local-custom path writes the stats frame AFTER the
     * upstream's own [DONE], and a frame after [DONE] is one some clients
     * never read. Idempotent: a second call finds empty lists and forwards
     * nothing (finish() calls it as a safety net).
     */
    release() {
        const decision = this._resolveRound();
        const heldTools = this.heldTools;
        const held = this.heldEnd;
        this.heldTools = [];
        this.heldEnd = [];
        this.sawFinish = false;
        if (decision === 'client') {
            for (const frame of heldTools) this._forward(frame);
        }
        const done = held.filter(isDoneFrame);
        const rest = held.filter((f) => !isDoneFrame(f));
        for (const frame of rest) this._forward(frame);
        for (const frame of done) this._forward(frame);
        return held.length;
    }
}

// ── who owns a tool call ──────────────────────────────────────────────────

const toolkit = require('./toolkit');

/**
 * THE OWNERSHIP LAW, decided once per request: which tool calls may the hub
 * EXECUTE, and which belong to the CLIENT?
 *
 * @param {*} tools         the raw `tools` from the request body
 * @param {*} effectiveTools  what resolveToolAttachment() decided to attach
 * @returns {{clientOwned: boolean, hubNames: Set<string>|null,
 *           hubOwns: (tc: object) => boolean}}
 *   · clientOwned  — the CLIENT supplied its own tools array; the hub
 *                    attached nothing, so EVERY tool_call is forwarded
 *                    untouched and never run hub-side.
 *   · hubNames     — the names the HUB attached (canonical + aliases), or
 *                    null when the hub attached nothing of its own.
 *   · hubOwns(tc)  — true only for a call naming a tool the hub attached.
 *
 * The third state matters: a request that opted OUT of tools (tools:false /
 * X-Hivv-Tools: off) also has hubNames === null, but clientOwned false — the
 * caller's existing "opted out" branch must keep handling it before any
 * forwarding happens, so opted-out frames are never handed to a client that
 * explicitly refused tools.
 */
function toolOwnership(tools, effectiveTools) {
    const toolsAttached = Array.isArray(effectiveTools) && effectiveTools.length > 0;
    if (!toolsAttached) {
        return { clientOwned: false, hubNames: null, hubOwns: () => false };
    }
    if (Array.isArray(tools) && tools.length) {
        // The client sent its OWN tools — the hub attached none of its own.
        return { clientOwned: true, hubNames: null, hubOwns: () => false };
    }
    const hubNames = new Set();
    for (const t of effectiveTools) {
        const nm = t && t.function && t.function.name;
        if (!nm) continue;
        hubNames.add(String(nm).toLowerCase());
        // An alias of an attached tool is still the hub's tool: a model may
        // legally call `calc` for the attached `calculator`.
        const resolved = toolkit.resolveTool(nm);
        if (resolved) {
            hubNames.add(String(resolved.name).toLowerCase());
            for (const a of (resolved.aliases || [])) hubNames.add(String(a).toLowerCase());
        }
    }
    return {
        clientOwned: false,
        hubNames,
        hubOwns: (tc) => {
            const fn = (tc && (tc.function || tc.function_)) || {};
            return !!(fn.name && hubNames.has(String(fn.name).toLowerCase()));
        },
    };
}

module.exports = {
    splitFrames,
    framePayload,
    classifyFrame,
    finishReasonOf,
    isDoneFrame,
    mergeToolCalls,
    ToolStreamInterceptor,
    toolOwnership,
};
