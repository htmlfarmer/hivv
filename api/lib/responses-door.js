'use strict';

// api/lib/responses-door.js - the /v1/responses surface.
//
// The OpenAI RESPONSES API, which is what the Codex CLI speaks. HIVV has
// always served the CHAT surface (/v1/chat/completions), and a Codex
// pointed at hivv.org answered 404 "no such endpoint".
//
// This door is a TRANSLATOR, not a second brain: it rewrites the Responses
// body into the chat body, hands it to the SAME handler (the same auth,
// the same quota, the same policy gate, the same router), and rewrites the
// answer back into the Responses shape.
//
// THE LAWS (api/lib/responses-adapter.js)
//   R1  the routing is not reimplemented - the chat handler does it
//   R2  a code-model client gets a code-model answer (the tool calls
//       cross in the Responses shape, or Codex cannot use its tools)
//   R3  the SSE sequence is a contract: created -> output_item ->
//       content_part -> output_text -> ... -> completed
//   R4  a refusal crosses as a refusal - the same status, not a 200 with
//       an apology inside

/**
 * Register the /v1/responses door.
 *
 * @param {object} app           the express app
 * @param {function} chatHandler  the named /v1/chat/completions handler
 */
function register(app, chatHandler) {
    const responses = require('./responses-adapter');

    app.post('/v1/responses', async (req, res) => {
        const wantStream = req.body?.stream === true || req.body?.stream === 'true'
            || (req.headers.accept && req.headers.accept.includes('text/event-stream'));

        // THE REQUEST: Responses -> chat.
        const chatBody = responses.toChatBody(req.body || {});
        if (!chatBody.messages || !chatBody.messages.length) {
            return res.status(400).json({
                error: { message: 'input is required', type: 'invalid_request_error' },
            });
        }

        // The client asked for the Responses surface, so the chat handler
        // must answer in it - the accept header is how the chat handler
        // decides to stream.
        const originalBody = req.body;
        req.body = { ...chatBody, stream: wantStream };
        if (wantStream) {
            req.headers = req.headers || {};
            req.headers.accept = 'text/event-stream';
        }

        // THE ANSWER: chat -> Responses.
        const state = {
            seq: 0, text: '', started: false, closed: false,
            model: chatBody.model || 'auto',
        };
        const realJson = res.json.bind(res);
        const realWrite = res.write.bind(res);
        const realEnd = res.end.bind(res);
        const realSetHeader = res.setHeader.bind(res);

        let hijacked = false;

        // EXPRESS 5: res.json() -> res.send() -> res.end(chunk). So the
        // JSON body of a NON-stream answer arrives at res.write AND at
        // res.end - and a naive interceptor eats it as if it were a chat
        // STREAM frame, so the answer comes back EMPTY (or twice).
        //
        // The rule is ORDER: only a chunk that really IS a stream frame
        // (it starts with data:) is claimed by the stream path. The JSON
        // path is claimed by res.json, and everything else passes through.
        res.json = (payload) => {
            hijacked = true;
            // R4 - a refusal is a refusal. If the chat handler refused
            // (policy, quota, privacy, cost), the SAME body crosses - not a
            // 200 with an apology inside.
            if (payload && payload.error) {
                return realJson(payload);
            }
            if (wantStream) {
                realSetHeader('Content-Type', 'text/event-stream');
                realWrite(responses.toResponseEvents(payload, chatBody.model));
                return realEnd();
            }
            return realJson(responses.toResponseBody(payload, chatBody.model));
        };

        res.write = (chunk, ...rest) => {
            const text = String(chunk == null ? '' : chunk);
            // NOT a stream frame: pass it through untouched. (express routes
            // the JSON body of res.json through here.)
            if (!/^data:/.test(text.trimStart())) {
                return realWrite(chunk, ...rest);
            }
            if (!hijacked) {
                hijacked = true;
                realSetHeader('Content-Type', 'text/event-stream');
                realSetHeader('Cache-Control', 'no-cache');
                realSetHeader('Connection', 'keep-alive');
                // The created frame belongs to the ADAPTER (it knows the
                // response id and the model the answer will name). The door
                // only opens the stream - writing it here too would send
                // TWO response.created frames, and a client that trusts the
                // first would see a different id in the second.
            }
            // The chat stream frames are data: {...} separated by a blank
            // line - split them and translate each.
            for (const frame of text.split('\n\n')) {
                const out = responses.chatFrameToResponses(frame, state);
                if (out) realWrite(out);
            }
            return true;
        };

        res.end = (...args) => {
            // The stream is done: close the Responses sequence (R3).
            if (wantStream && !state.closed) {
                const out = responses.closeResponsesStream(state);
                if (out) realWrite(out);
                state.closed = true;
                return realEnd();
            }
            return realEnd(...args);
        };

        try {
            await chatHandler(req, res);
        } catch (err) {
            console.error('Responses completion error:', err);
            if (!res.headersSent) {
                return res.status(500).json({
                    error: { message: err.message, type: 'server_error' },
                });
            }
            try { return realEnd(); } catch (_e) { return; }
        } finally {
            req.body = originalBody;
        }
    });
}

module.exports = { register };
