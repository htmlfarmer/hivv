// api/tests/route-bucket.test.js — the zero-call classifier.
//
// bucket(q) has to answer BEFORE any model is consulted (HIVV_ROUTING_PLAN
// §2), so it must be pure, synchronous and free of I/O. The laws worth
// pinning are the ORDER (first match wins — the order IS the spec) and
// the two honesty rules: content shape beats keywords, and the default is
// 'chat', never 'unknown'.
//
// Run: node --test api/tests/route-bucket.test.js

const test = require('node:test');
const assert = require('node:assert/strict');

const b = require('../lib/route-bucket');

const U = (t) => [{ role: 'user', content: t }];

// One fixture per bucket, plus the cases where ORDER decides the answer.
const FIXTURES = [
  // explicit mechanism beats topic (checked first, after vision)
  ['use the calculator tool to compute 144*12', 'agent', 'agent-toolphrase'],
  ['use the web_search tool to find bee facts', 'agent', 'agent-toolphrase'],
  ['restart the gateway on my machine', 'agent', 'agent-onbox'],
  ['install python on my machine', 'agent', 'agent-onbox'],
  // code before write — 'write me a function' is not prose
  ['write me a function that sorts a list', 'code', 'code-write-thing'],
  ['why is my python script throwing a traceback', 'code', 'code-debug'],
  ['run a python script that prints hello', 'code', 'code-language'],
  ['```js\nconsole.log(1)\n```', 'code', 'code-fence'],
  ['SELECT id FROM users WHERE active = true', 'code', 'code-snippets'],
  // math
  ['calculate 17*23', 'math', 'math-command'],
  ['what is 8% of 125', 'math', 'math-percent-sign'],
  ['solve the integral of x^2 dx', 'math', 'math-symbolic'],
  ['convert 10 km to metres', 'math', 'math-words'],
  // translate
  ['translate good morning into french', 'translate', 'translate-verb'],
  ['how do you say thank you in urdu', 'translate', 'translate-howdoyou'],
  ['say hello in spanish', 'translate', 'translate-inlang'],
  // search
  ['search the web for the latest news about bees', 'search', 'search-verb'],
  ['look up the current price of gold', 'search', 'search-verb'],
  ['what are todays headlines', 'search', 'search-freshness'],
  // write (creative prose)
  ['write me a short story about a beekeeper', 'write', 'write-creative'],
  ['tell me a joke about programming', 'write', 'write-tell'],
  // chat — the honest default
  ['what is the capital of France', 'chat', 'default'],
  ['hello there', 'chat', 'default'],
  ['explain how photosynthesis works', 'chat', 'default'],
];

for (const [text, wantBucket, wantRule] of FIXTURES) {
  test('bucket: ' + JSON.stringify(text.slice(0, 48)), () => {
    const r = b.bucketOf(U(text));
    assert.strictEqual(r.bucket, wantBucket,
      'expected ' + wantBucket + ' got ' + r.bucket + ' via ' + r.rule);
    assert.strictEqual(r.rule, wantRule,
      'wrong rule fired — the ORDER is the spec');
  });
}

test('law 2: an image PART beats the words, whatever they say', () => {
  const withImage = [{ role: 'user', content: [
    { type: 'text', text: 'write me a story about this' },
    { type: 'image_url', image_url: { url: 'data:image/png;base64,AAA' } },
  ] }];
  assert.strictEqual(b.bucketOf(withImage).bucket, 'vision');
  assert.strictEqual(b.bucketOf(withImage).rule, 'image-part');
  // the WORD 'image' with no attachment is still just chat
  assert.strictEqual(b.bucketOf(U('describe this image of a bee')).bucket, 'chat');
});

test('law 3: USER text only — an assistant/system turn never classifies', () => {
  const messages = [
    { role: 'system', content: 'You are a code assistant. Write functions.' },
    { role: 'assistant', content: 'Sure — here is a function that sorts.' },
    { role: 'user', content: 'thanks, that is helpful' },
  ];
  const r = b.bucketOf(messages);
  assert.strictEqual(r.bucket, 'chat',
    'the system prompt said write functions; the HUMAN said thanks');
});

test('law 4: the default is chat, never unknown', () => {
  assert.ok(b.BUCKETS.includes('chat'));
  assert.ok(!b.BUCKETS.includes('unknown'),
    "'unknown' would silently become a second default nobody reasoned about");
  assert.strictEqual(b.bucketOf([]).bucket, 'chat');
  assert.strictEqual(b.bucketOf(undefined).bucket, 'chat');
  assert.strictEqual(b.bucketOf([{ role: 'user', content: '' }]).rule, 'empty');
});

test('law 5: pure and synchronous — no timers, no promises, no I/O', () => {
  const src = require('fs').readFileSync(
    require('path').join(__dirname, '..', 'lib', 'route-bucket.js'), 'utf8');
  const body = src.split("'use strict';")[1] || src;
  for (const banned of ['require(', 'await ', 'setTimeout', 'setInterval',
                         'fetch(', 'Promise.']) {
    assert.ok(!body.includes(banned),
      'route-bucket must be pure — found: ' + banned);
  }
  // and it must not mutate its input
  const msgs = U('write me a function');
  const snapshot = JSON.stringify(msgs);
  b.bucketOf(msgs);
  assert.strictEqual(JSON.stringify(msgs), snapshot, 'input was mutated');
});

test('every rule declares a known bucket and a unique id', () => {
  const ids = new Set();
  for (const r of b.RULES) {
    assert.ok(b.BUCKETS.includes(r.bucket), 'unknown bucket: ' + r.bucket);
    assert.ok(r.id, 'every rule needs an id — X-Hivv-Bucket reports it');
    assert.ok(!ids.has(r.id), 'duplicate rule id: ' + r.id);
    ids.add(r.id);
    assert.ok(r.re instanceof RegExp, r.id + ' needs a RegExp');
  }
  assert.ok(b.RULES.length >= 30,
    'the plan promises ~40 patterns; found ' + b.RULES.length);
});

test('the order puts explicit mechanism above every topic rule', () => {
  // This is the decision that made 'use the calculator to compute 144*12'
  // bucket as agent rather than math: the human named the MECHANISM, and
  // a model that cannot call tools fails before arithmetic matters.
  const ids = b.RULES.map(r => r.id);
  const firstTopic = Math.min(ids.indexOf('code-fence'), ids.indexOf('math-command'));
  assert.ok(ids.indexOf('agent-toolphrase') < firstTopic,
    'agent-toolphrase must precede the topic rules');
  assert.ok(ids.indexOf('agent-onbox') < firstTopic,
    'agent-onbox must precede the topic rules');
  // ...but the general imperative stays LAST, so 'run a python script'
  // is still code
  assert.ok(ids.indexOf('agent-imperative') > ids.indexOf('code-language'));
});
