// api/tests/provider-endpoint.test.js — a BASE url is not a CHAT url.
//
//   cd api && node --test tests/provider-endpoint.test.js
//
// THE BUG THIS PINS
// Found live 2026-12-04: a personal MiniMax key answered with HTTP 404
// ("404 page not found"), and the hive quietly fell through to another
// provider — so the caller never learned that their own key was never even
// asked. The cause: the provider rows carry the BASE
// ('https://api.minimax.io/v1'), a key's own api_endpoint carries whatever
// the operator typed (also usually a base), and only the free-pool registry
// carries the FULL url. Posting to a base as-is 404s.
//
// The fix appends the dialect's chat path when the url is a base, and knows
// that the Anthropic dialect must not get '/v1/v1/messages'.

'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');

const { resolveChatEndpoint } = require('../lib/providers');

const base = (over = {}) => Object.assign({
    providerName: 'minimax',
    keyEndpoint: null,
    providerDefault: null,
    pool: null,
    model: 'some-model',
    format: 'openai',
}, over);

test('a base url gets the openai chat path', () => {
    assert.equal(
        resolveChatEndpoint(base({ keyEndpoint: 'https://api.minimax.io/v1' })),
        'https://api.minimax.io/v1/chat/completions');
});

test('a provider row base gets the openai chat path', () => {
    assert.equal(
        resolveChatEndpoint(base({ providerDefault: 'https://token-plan-sgp.xiaomimimo.com/v1' })),
        'https://token-plan-sgp.xiaomimimo.com/v1/chat/completions');
});

test('a FULL url is left exactly as it is', () => {
    assert.equal(
        resolveChatEndpoint(base({ keyEndpoint: 'https://api.minimax.io/v1/chat/completions' })),
        'https://api.minimax.io/v1/chat/completions');
});

test('a trailing slash does not double up', () => {
    assert.equal(
        resolveChatEndpoint(base({ keyEndpoint: 'https://api.minimax.io/v1/' })),
        'https://api.minimax.io/v1/chat/completions');
});

test('the anthropic dialect gets /v1/messages — never /v1/v1/messages', () => {
    assert.equal(
        resolveChatEndpoint(base({ providerName: 'anthropic', providerDefault: 'https://api.anthropic.com', format: 'anthropic' })),
        'https://api.anthropic.com/v1/messages');
    assert.equal(
        resolveChatEndpoint(base({ providerName: 'anthropic', keyEndpoint: 'https://api.anthropic.com/v1', format: 'anthropic' })),
        'https://api.anthropic.com/v1/messages');
});

test('the google dialect keeps its {model} slot', () => {
    assert.equal(
        resolveChatEndpoint(base({
            providerName: 'google', format: 'google', model: 'gemini-flash-lite-latest',
            pool: { baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
                    chatPath: '/models/{model}:generateContent' },
        })),
        'https://generativelanguage.googleapis.com/v1beta/models/gemini-flash-lite-latest:generateContent');
});

test('a free pool url is never rewritten', () => {
    assert.equal(
        resolveChatEndpoint(base({
            providerName: 'minimax',
            pool: { baseUrl: 'https://api.minimax.io/v1', chatPath: '/chat/completions' },
        })),
        'https://api.minimax.io/v1/chat/completions');
});

test('no url at all is still no url (never a guess)', () => {
    assert.equal(resolveChatEndpoint(base({})), null);
});
