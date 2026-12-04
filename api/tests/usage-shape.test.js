'use strict';

// api/tests/usage-shape.test.js — ONE shape for a provider's usage.
//
// A provider's raw usage is SNAKE (prompt_tokens / completion_tokens /
// total_tokens); the hub's own accounting objects are CAMEL (inputTokens /
// outputTokens / totalTokens). Reading one with the other's field names is
// how a reply's SIZE became zero — and the share's base (2% of YOUR daily
// tokens) was therefore always zero, so the hive's share could never open.

const { test } = require('node:test');
const assert = require('node:assert/strict');

const { normalizeUsage } = require('../lib/usage-shape');

test('the provider shape (snake) is understood', () => {
    assert.deepStrictEqual(
        normalizeUsage({ total_tokens: 229, prompt_tokens: 212, completion_tokens: 17 }),
        { inputTokens: 212, outputTokens: 17, totalTokens: 229 });
});

test('the hub shape (camel) is understood', () => {
    assert.deepStrictEqual(
        normalizeUsage({ totalTokens: 229, inputTokens: 212, outputTokens: 17 }),
        { inputTokens: 212, outputTokens: 17, totalTokens: 229 });
});

test('a missing total is the sum, never NaN', () => {
    const u = normalizeUsage({ prompt_tokens: 10, completion_tokens: 5 });
    assert.strictEqual(u.totalTokens, 15);
    assert.ok(Number.isFinite(u.totalTokens), 'a NaN total is a silent zero');
});

test('nothing at all is zero, not a crash', () => {
    assert.deepStrictEqual(normalizeUsage(null),
        { inputTokens: 0, outputTokens: 0, totalTokens: 0 });
    assert.deepStrictEqual(normalizeUsage(undefined),
        { inputTokens: 0, outputTokens: 0, totalTokens: 0 });
    assert.deepStrictEqual(normalizeUsage({}),
        { inputTokens: 0, outputTokens: 0, totalTokens: 0 });
});

test('a nonsense number is zero, not a NaN', () => {
    const u = normalizeUsage({ total_tokens: 'not a number', prompt_tokens: -5 });
    assert.strictEqual(u.totalTokens, 0);
    assert.ok(Number.isFinite(u.totalTokens));
});
