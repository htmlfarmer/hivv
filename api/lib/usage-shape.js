'use strict';

// api/lib/usage-shape.js — ONE shape for a provider's usage.
//
// A provider's raw usage is SNAKE (prompt_tokens / completion_tokens /
// total_tokens — that is the OpenAI wire shape). The hub's own accounting
// objects are CAMEL (inputTokens / outputTokens / totalTokens — that is what
// the free-quota book reads).
//
// Reading one with the other's field names is how a reply's SIZE became
// zero: the stream branch reports CAMEL, the accounting read SNAKE, and
// `undefined + undefined` is NaN — which the spend window correctly
// refused to count, so the owner's tokens stayed at zero and the share's
// base (2% of YOUR daily tokens) was always zero.
//
// ONE normaliser, both shapes, one answer.

/**
 * @param {any} usage  a provider usage block (snake) OR a hub usage object (camel)
 * @returns {{inputTokens: number, outputTokens: number, totalTokens: number}}
 */
function normalizeUsage(usage) {
    if (!usage || typeof usage !== 'object') {
        return { inputTokens: 0, outputTokens: 0, totalTokens: 0 };
    }
    const input = num(usage.inputTokens != null ? usage.inputTokens : usage.prompt_tokens);
    const output = num(usage.outputTokens != null ? usage.outputTokens : usage.completion_tokens);
    let total = num(usage.totalTokens != null ? usage.totalTokens : usage.total_tokens);
    if (!total) { total = input + output; }
    return { inputTokens: input, outputTokens: output, totalTokens: total };
}

function num(v) {
    const n = Number(v);
    return Number.isFinite(n) && n > 0 ? n : 0;
}

module.exports = { normalizeUsage };
