'use strict';

// api/lib/responses-adapter.js - the OpenAI RESPONSES API, spoken by HIVV.
//
// THE PROBLEM
// -----------
// OpenAI has TWO wire APIs. The CHAT one (/v1/chat/completions) is what
// HIVV has always served. The RESPONSES one (/v1/responses) is what the
// Codex CLI speaks - and a request to a HIVV that serves only the chat
// surface answers 404 "no such endpoint".
//
// THE APPROACH
// ------------
//   1. The REQUEST: a Responses body is translated into the chat body
//      the hub already understands. The input array becomes messages;
//      instructions becomes the system message; the tools carry over
//      (they are already the same shape).
//   2. The ANSWER: a chat answer is translated BACK into the Responses
//      shape - the JSON body, or the SSE event sequence Codex reads.
//
// THE LAWS
// -------
//   R1  THE HUB'S ROUTING IS NOT REIMPLEMENTED. This file translates
//       SHAPES; it never decides where a request goes. The same auth,
//       the same quota, the same policy gate, the same router.
//   R2  A CODE-MODEL CLIENT GETS A CODE-MODEL ANSWER. Codex asks for
//       tool calls in the Responses shape (flat function calls with an
//       id); a chat-shaped tool call would be silently dropped, and the
//       agent would answer "I cannot use tools" instead of using them.
//   R3  THE SSE SEQUENCE IS A CONTRACT, NOT A SUGGESTION. Codex reads
//       response.created -> output_item.added -> content_part.added ->
//       output_text.delta -> ... -> response.completed. A missing event
//       is a dropped frame, and a dropped frame is a truncated answer.
//   R4  NEVER LIE ABOUT THE ANSWER. If the hub refused (policy, quota,
//       privacy, cost), the refusal crosses as a refusal - the SAME
//       status code and body, not a 200 with an apology inside.
//   R5  NO RAW PROMPTS ARE STORED. The translation is in memory; the
//       ledger keeps digests and counts, exactly as the chat door does.

/**
 * ONE Responses tool -> the chat tool shape.
 *
 * The two APIs nest the function differently:
 *   Responses: { type:function, name, description, parameters, strict }
 *   chat:      { type:function, function:{ name, description, parameters } }
 *
 * A tool sent in the wrong shape is a tool the model never calls - and a
 * code-model client that cannot call its tools is just a chat client.
 */
function toChatTool(tool) {
    if (!tool || typeof tool !== "object") return tool;
    // Already the chat shape (it has a function object).
    if (tool.function && typeof tool.function === "object") return tool;
    const fn = {
        name: tool.name || '',
        description: tool.description || '',
        parameters: tool.parameters || { type: 'object', properties: {} },
    };
    const out = { type: 'function', function: fn };
    if (tool.strict != null) out.function.strict = tool.strict;
    return out;
}

/**
 * The Responses `reasoning` field -> the chat surface's `thinking` boolean.
 *
 * OpenAI's Responses API sends reasoning as an OBJECT ({"effort":"high"}).
 * The chat door coerces `thinking` with `=== true || === 'true' || === '1'`,
 * so handing the raw object across made it read as FALSE — a client that
 * explicitly asked for reasoning was answered with thinking switched off.
 *
 *   object (unless effort is "none") -> true
 *   boolean                          -> itself
 *   "none" / "" / null               -> false
 *   any other string                 -> true (it named a level)
 */
function reasoningToThinking(reasoning) {
    if (reasoning === true || reasoning === false) return reasoning;
    if (reasoning == null) return false;
    if (typeof reasoning === "object") {
        const effort = reasoning.effort;
        if (typeof effort === "string" && effort.toLowerCase() === "none") return false;
        return true;
    }
    const s = String(reasoning).trim().toLowerCase();
    if (s === "" || s === "none") return false;
    return true;
}

/**
 * A Responses request -> the chat body the hub already understands.
 */
function toChatBody(body) {
    const b = body || {};
    const messages = [];

    // The instructions are the SYSTEM message. Codex sends them as a
    // top-level string, and the chat surface wants them as role=system.
    if (typeof b.instructions === 'string' && b.instructions.trim()) {
        messages.push({ role: 'system', content: b.instructions });
    }

    // The input array: each item is either a message (role + content)
    // or a function call / function call output (the tool halves).
    const input = Array.isArray(b.input) ? b.input : [];
    for (const item of input) {
        if (!item || typeof item !== 'object') continue;
        const type = String(item.type || '');

        if (type === 'function_call') {
            messages.push({
                role: 'assistant',
                tool_calls: [{
                    id: item.call_id || item.id || 'call_1',
                    type: 'function',
                    function: {
                        name: item.name || '',
                        arguments: typeof item.arguments === 'string'
                            ? item.arguments
                            : JSON.stringify(item.arguments || {}),
                    },
                }],
            });
            continue;
        }
        if (type === 'function_call_output') {
            messages.push({
                role: 'tool',
                tool_call_id: item.call_id || item.id || 'call_1',
                content: typeof item.output === 'string'
                    ? item.output
                    : JSON.stringify(item.output || ''),
            });
            continue;
        }

        const role = String(item.role || 'user');
        messages.push({ role, content: contentToText(item.content) });
    }

    // A bare string input is a user message.
    if (typeof b.input === 'string' && b.input.trim()) {
        messages.push({ role: 'user', content: b.input });
    }

    const out = { model: b.model, messages, stream: !!b.stream };
    if (b.temperature != null) out.temperature = b.temperature;
    if (b.top_p != null) out.top_p = b.top_p;
    if (b.max_output_tokens != null) out.max_output_tokens = b.max_output_tokens;
    if (b.max_tokens != null) out.max_tokens = b.max_tokens;
    // Responses carries `reasoning` — OpenAI sends an OBJECT
    // ({effort:"high"}), and the chat door coerces thinking with
    // `=== true || === 'true' || === '1'`, so the raw object reads as FALSE:
    // a client that explicitly asked for reasoning got thinking switched OFF.
    // Map it to a real boolean: object (unless effort is "none") -> on,
    // boolean -> itself, string "none"/"" -> off.
    if (b.reasoning !== undefined && b.reasoning !== null) {
        out.thinking = reasoningToThinking(b.reasoning);
    }
    if (Array.isArray(b.tools) && b.tools.length) {        out.tools = b.tools.map(toChatTool);    }
    if (b.tool_choice) {
        out.tool_choice = typeof b.tool_choice === 'string'
            ? b.tool_choice
            : (b.tool_choice.name || 'auto');
    }
    if (b.parallel_tool_calls != null) out.parallel_tool_calls = b.parallel_tool_calls;
    if (b.route) out.route = b.route;
    if (b.provider) out.provider = b.provider;
    if (b.intent) out.intent = b.intent;
    if (b.capability) out.capability = b.capability;
    return out;
}

/**
 * The content of a Responses item -> plain text for the chat surface.
 */
function contentToText(content) {
    if (typeof content === 'string') return content;
    if (!Array.isArray(content)) return '';
    const parts = [];
    for (const p of content) {
        if (!p || typeof p !== 'object') continue;
        const t = String(p.type || '');
        if (t === 'input_text' || t === 'output_text' || t === 'text') {
            parts.push(String(p.text || ''));
        } else if (t === 'input_image' || t === 'image_url') {
            const url = (p.image_url && p.image_url.url) || p.url || '';
            if (url) parts.push(String(url));
        }
    }
    return parts.join('\n');
}

/**
 * A chat answer -> the Responses JSON body.
 */
function toResponseBody(chat, model) {
    const c = chat || {};
    const choice = (c.choices && c.choices[0]) || {};
    const msg = choice.message || {};
    const text = typeof msg.content === 'string' ? msg.content : '';

    const output = [];
    // R2 - the tool calls come FIRST in the Responses shape.
    if (Array.isArray(msg.tool_calls) && msg.tool_calls.length) {
        for (const tc of msg.tool_calls) {
            const fn = tc.function || {};
            output.push({
                type: 'function_call',
                id: 'fc_' + (tc.id || 'call_1'),
                call_id: tc.id || 'call_1',
                name: fn.name || '',
                arguments: typeof fn.arguments === 'string'
                    ? fn.arguments
                    : JSON.stringify(fn.arguments || {}),
                status: 'completed',
            });
        }
    }
    if (text) {
        output.push({
            type: 'message',
            id: 'msg_' + (c.id || 'resp'),
            role: 'assistant',
            status: 'completed',
            content: [{ type: 'output_text', text, annotations: [] }],
        });
    }

    const usage = c.usage || {};
    return {
        id: c.id || 'resp_' + Date.now(),
        object: 'response',
        created_at: Math.floor(Date.now() / 1000),
        status: 'completed',
        model: c.model || model || 'auto',
        output,
        output_text: text,
        usage: {
            input_tokens: usage.prompt_tokens || 0,
            output_tokens: usage.completion_tokens || 0,
            total_tokens: usage.total_tokens
                || (usage.prompt_tokens || 0) + (usage.completion_tokens || 0),
        },
        error: null,
        incomplete_details: null,
        parallel_tool_calls: false,
        store: false,
    };
}

/**
 * The SSE frame for one Responses event.
 */
function sseFrame(event, data) {
    // The DATA type MUST equal the event name. A client that dispatches
    // on data.type (Codex does) never matches a frame whose type says
    // just response - and a frame it cannot match is a frame it drops.
    const payload = (data && typeof data === "object" && !Array.isArray(data))
        ? { ...data, type: data.type === "response" ? event : data.type }
        : data;
    return 'event: ' + event + '\ndata: ' + JSON.stringify(payload) + '\n\n';
}

/**
 * The WHOLE event sequence for one non-streaming chat answer.
 */
function toResponseEvents(chat, model) {
    const body = toResponseBody(chat, model);
    const out = [];
    let seq = 0;
    out.push(sseFrame('response.created', {
        type: 'response',
        sequence_number: seq++,
        response: { ...body, status: 'in_progress', output: [] },
    }));
    out.push(sseFrame('response.in_progress', {
        type: 'response',
        sequence_number: seq++,
        response: { ...body, status: 'in_progress' },
    }));

    const text = body.output_text || '';
    if (text) {
        const item = body.output[body.output.length - 1];
        out.push(sseFrame('response.output_item.added', {
            type: 'response.output_item.added',
            sequence_number: seq++,
            output_index: 0,
            item: { type: 'message', id: item.id, role: 'assistant', status: 'in_progress', content: [] },
        }));
        out.push(sseFrame('response.content_part.added', {
            type: 'response.content_part.added',
            sequence_number: seq++,
            item_id: item.id,
            output_index: 0,
            content_index: 0,
            part: { type: 'output_text', text: '', annotations: [] },
        }));
        out.push(sseFrame('response.output_text.delta', {
            type: 'response.output_text.delta',
            sequence_number: seq++,
            item_id: item.id,
            output_index: 0,
            content_index: 0,
            delta: text,
        }));
        out.push(sseFrame('response.output_text.done', {
            type: 'response.output_text.done',
            sequence_number: seq++,
            item_id: item.id,
            output_index: 0,
            content_index: 0,
            text,
        }));
        out.push(sseFrame('response.content_part.done', {
            type: 'response.content_part.done',
            sequence_number: seq++,
            item_id: item.id,
            output_index: 0,
            content_index: 0,
            part: { type: 'output_text', text, annotations: [] },
        }));
        out.push(sseFrame('response.output_item.done', {
            type: 'response.output_item.done',
            sequence_number: seq++,
            output_index: 0,
            item: item,
        }));
    }
    out.push(sseFrame('response.completed', {
        type: 'response',
        sequence_number: seq++,
        response: body,
    }));
    return out.join('');
}

/**
 * One chat STREAM frame -> the Responses SSE frames it becomes.
 */
function chatFrameToResponses(rawFrame, state) {
    const line = String(rawFrame || '').trim();
    if (!line) return '';
    if (line === '[DONE]') return closeResponsesStream(state);
    if (!line.startsWith('data:')) return '';
    let payload;
    try {
        payload = JSON.parse(line.slice(5).trim());
    } catch (e) {
        return '';
    }
    const choice = (payload.choices && payload.choices[0]) || {};
    const delta = choice.delta || {};

    // THE TOOL CALLS COME FIRST in the Responses shape (R2), so they are
    // handled before the text. The chat stream sends a tool call as
    // delta.tool_calls, and its ARGUMENTS ARRIVE IN PIECES - so they must
    // be accumulated, or the model hands the client half a command.
    const tcDeltas = Array.isArray(delta.tool_calls) ? delta.tool_calls : [];
    if (tcDeltas.length) {
        const out = [];
        for (const tc of tcDeltas) {
            const fn = tc.function || {};
            const idx = Number.isFinite(tc.index) ? tc.index : 0;
            if (!state.toolCalls) state.toolCalls = [];
            if (!state.toolCalls[idx]) {
                state.toolCalls[idx] = {
                    id: tc.id || ('call_' + idx),
                    name: fn.name || '',
                    args: '',
                };
            }
            const rec = state.toolCalls[idx];
            if (tc.id) rec.id = tc.id;
            if (fn.name) rec.name = fn.name;
            if (typeof fn.arguments === 'string') rec.args += fn.arguments;
            if (!state.started) {
                state.started = true;
                state.seq = 0;
                state.respId = state.respId || ('resp_' + Date.now());
                out.push(sseFrame('response.created', {
                    type: 'response.created',
                    sequence_number: state.seq++,
                    response: {
                        id: state.respId,
                        object: 'response',
                        status: 'in_progress',
                        model: payload.model || state.model || 'auto',
                        output: [],
                    },
                }));
            }
            out.push(sseFrame('response.output_item.added', {
                type: 'response.output_item.added',
                sequence_number: state.seq++,
                output_index: idx,
                item: {
                    type: 'function_call',
                    id: 'fc_' + rec.id,
                    call_id: rec.id,
                    name: rec.name,
                    arguments: '',
                    status: 'in_progress',
                },
            }));
            out.push(sseFrame('response.function_call_arguments.delta', {
                type: 'response.function_call_arguments.delta',
                sequence_number: state.seq++,
                item_id: 'fc_' + rec.id,
                output_index: idx,
                delta: typeof fn.arguments === 'string' ? fn.arguments : '',
            }));
        }
        return out.join('');
    }

    const text = typeof delta.content === 'string' ? delta.content : '';
    if (!text) return '';

    const out = [];
    if (!state.started) {
        state.started = true;
        state.seq = 0;
        state.itemId = 'msg_' + (payload.id || 'resp');
        state.respId = state.respId || ('resp_' + Date.now());
        out.push(sseFrame('response.created', {
            type: 'response',
            sequence_number: state.seq++,
            response: {
                id: state.respId,
                object: 'response',
                status: 'in_progress',
                model: payload.model || state.model || 'auto',
                output: [],
            },
        }));
        out.push(sseFrame('response.output_item.added', {
            type: 'response.output_item.added',
            sequence_number: state.seq++,
            output_index: 0,
            item: { type: 'message', id: state.itemId, role: 'assistant', status: 'in_progress', content: [] },
        }));
        out.push(sseFrame('response.content_part.added', {
            type: 'response.content_part.added',
            sequence_number: state.seq++,
            item_id: state.itemId,
            output_index: 0,
            content_index: 0,
            part: { type: 'output_text', text: '', annotations: [] },
        }));
    }
    out.push(sseFrame('response.output_text.delta', {
        type: 'response.output_text.delta',
        sequence_number: state.seq++,
        item_id: state.itemId,
        output_index: 0,
        content_index: 0,
        delta: text,
    }));
    state.text = (state.text || '') + text;
    return out.join('');
}

/**
 * The closing frames for a streamed response.
 */
function closeResponsesStream(state) {
    if (state.closed) return '';
    state.closed = true;
    const out = [];
    const text = state.text || '';
    if (state.started) {
        out.push(sseFrame('response.output_text.done', {
            type: 'response.output_text.done',
            sequence_number: state.seq++,
            item_id: state.itemId,
            output_index: 0,
            content_index: 0,
            text,
        }));
        out.push(sseFrame('response.content_part.done', {
            type: 'response.content_part.done',
            sequence_number: state.seq++,
            item_id: state.itemId,
            output_index: 0,
            content_index: 0,
            part: { type: 'output_text', text, annotations: [] },
        }));
        // THE TOOL CALLS COME FIRST in the Responses shape (R2), and they
        // are CLOSED before the text - so a client reads the command
        // before the sentence around it.
        const tcs = state.toolCalls || [];
        for (let i = 0; i < tcs.length; i++) {
            const rec = tcs[i];
            const itemId = 'fc_' + rec.id;
            out.push(sseFrame('response.function_call_arguments.done', {
                type: 'response.function_call_arguments.done',
                sequence_number: state.seq++,
                item_id: itemId,
                output_index: i,
                arguments: rec.args,
            }));
            out.push(sseFrame('response.output_item.done', {
                type: 'response.output_item.done',
                sequence_number: state.seq++,
                output_index: i,
                item: {
                    type: 'function_call',
                    id: itemId,
                    call_id: rec.id,
                    name: rec.name,
                    arguments: rec.args,
                    status: 'completed',
                },
            }));
        }
        out.push(sseFrame('response.output_item.done', {
            type: 'response.output_item.done',
            sequence_number: state.seq++,
            output_index: 0,
            item: { type: 'message', id: state.itemId, role: 'assistant', status: 'completed',
                    content: [{ type: 'output_text', text, annotations: [] }] },
        }));
    }
    out.push(sseFrame('response.completed', {
        type: 'response',
        sequence_number: state.seq++,
        response: {
            id: state.respId || ('resp_' + Date.now()),
            object: 'response',
            status: 'completed',
            model: state.model || 'auto',
            output: [
                ...(state.toolCalls || []).map((rec, i) => ({
                    type: 'function_call',
                    id: 'fc_' + rec.id,
                    call_id: rec.id,
                    name: rec.name,
                    arguments: rec.args,
                    status: 'completed',
                })),
                ...(text ? [{
                    type: 'message', id: state.itemId || 'msg_resp', role: 'assistant',
                    status: 'completed',
                    content: [{ type: 'output_text', text, annotations: [] }],
                }] : []),
            ],
            output_text: text,
            usage: { input_tokens: 0, output_tokens: 0, total_tokens: 0 },
        },
    }));
    return out.join('');
}

module.exports = {
    toChatTool,
    toChatBody,
    reasoningToThinking,
    toResponseBody,
    toResponseEvents,
    chatFrameToResponses,
    closeResponsesStream,
    sseFrame,
    contentToText,
};
