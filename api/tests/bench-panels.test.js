// api/tests/bench-panels.test.js — EXECUTE the two new command-center panels.
//
// Why this exists: serving a panel proves nothing about running it. The
// repo learned this the hard way (nav-boot.test.js): a runtime error in
// mount() used to ship silently — the file loads, the syntax is valid,
// the script tag is present, and the view is inert the moment a human
// clicks it. Both panels wire listeners at load and fetch on refresh, so
// a throw in either would only surface in a browser.
//
// A minimal DOM shim is enough: they touch getElementById,
// addEventListener, textContent/innerHTML and fetch — nothing layout-y.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const REPO = path.resolve(__dirname, '..', '..');
const PANELS = [
  { file: 'public_html/js/hivv-bench-panel.js', expose: 'refreshBench', ns: 'HIVVBench' },
  { file: 'public_html/js/hivv-tools-panel.js', expose: 'refreshTools', ns: 'HIVVTools' },
];

// Every id the panels reach for, pre-created. getElementById returning
// null is legitimate in production (a view is display:none until opened),
// so known ids give a real element and unknown ones give null — the same
// contract the browser gives.
const IDS = [
  'bn-suite', 'bn-model', 'bn-limit', 'bn-record', 'bn-go', 'bn-refresh',
  'bn-hint', 'bn-summary', 'bn-results', 'bn-board', 'bn-recent',
  'bn-suites', 'bn-runs', 'bn-models', 'bn-best', 'bn-best-sub',
  'tl-total', 'tl-advertised', 'tl-calls', 'tl-calls-sub', 'tl-allow',
  'tl-refresh', 'tl-list',
];

function makeElement(id) {
  return {
    id, style: {}, value: '', checked: false, disabled: false,
    textContent: '', innerHTML: '', children: [],
    setAttribute() {}, getAttribute() { return null; },
    addEventListener() {}, removeEventListener() {}, appendChild() {},
    querySelector() { return null; }, querySelectorAll() { return []; },
  };
}

function loadPanel(rel) {
  const src = fs.readFileSync(path.join(REPO, rel), 'utf8');
  const elements = new Map(IDS.map(id => [id, makeElement(id)]));
  const listeners = [];
  const fetched = [];

  const document = {
    readyState: 'complete',
    getElementById(id) { return elements.get(id) || null; },
    createElement() { return makeElement('created'); },
    addEventListener(type, fn) { listeners.push({ type, fn }); },
    querySelector() { return null; },
    querySelectorAll() { return []; },
    body: makeElement('body'),
  };

  // A fetch stub answering every door the panels ask for with a shape
  // they can render — so refresh() exercises its REAL code paths instead
  // of falling into a catch on the first call.
  async function fetch(url, opts) {
    fetched.push({ url: String(url), opts });
    const u = String(url);
    let payload = {};
    if (u.includes('/api/eval/suites')) {
      payload = {
        available: [{ name: 'math', category: 'math', cases: 9, vision: 0,
                      suite_hash: 'a'.repeat(64), description: 'x' }],
        suites: [{ suite: 'math', runs: 1 }],
      };
    } else if (u.includes('/api/hive/ai-leaderboard')) {
      payload = {
        categories: [{ key: 'fastest', icon: 'x', title: 'T', question: 'q',
                       method: 'm'.repeat(50), source: 's', rows: [], note: 'n' }],
        model_categories: [
          { key: 'm_overall', icon: 'x', title: 'Best overall', question: 'q',
            method: 'm'.repeat(50), source: 's', rows: [], note: 'no data yet' },
          { key: 'm_reasoning', icon: 'x', title: 'Reasoning', question: 'q',
            method: 'm'.repeat(50), source: 's',
            rows: [{ rank: 1, subject: 'm1', detail: 'd', display: '90% pass',
                     why: '40/45 cases' }], note: null },
        ],
      };
    } else if (u.includes('/api/eval/runs')) {
      payload = { runs: [{ suite: 'math', model: 'm', pass_count: 8,
                           total_count: 9, skipped_count: 0,
                           created_at: '2026-12-02T00:00:00Z' }] };
    } else if (u.includes('/api/tools/usage')) {
      payload = {
        total: 2,
        window: { calls: 'since gateway start', requests: '30 days',
                  requests_note: null },
        sources: { catalog: 'c', calls: 'k', requests: 'r' },
        tools: [{ name: 'calculator', description: 'd',
                  capability: 'local.computation', tier: 'x',
                  default_verdict: 'allow', advertised: true,
                  runs_on: ['hub'], aliases: [],
                  calls: { ok: 3, error: 0 },
                  requests: { requests: 10, ok: 10 } }],
      };
    } else if (u.includes('/api/models')) {
      payload = { models: [{ id: 'gemma-4', name: 'Gemma', vision: false }] };
    } else if (u.includes('/api/eval/run')) {
      payload = { ok: true, suite: 'math', suite_hash: 'a'.repeat(64),
                  summary: { pass: 1, total: 1, skipped: 0, pass_rate: 1, avg_ms: 10 },
                  results: [{ id: 'c1', pass: true, ms: 10, detail: 'ok',
                              answered_by: 'bee/m (direct)' }] };
    }
    return { ok: true, status: 200,
             json: async () => payload,
             text: async () => JSON.stringify(payload) };
  }

  const window = { fetch, addEventListener() {} };
  const sandbox = {
    window, document, fetch, console,
    setTimeout, clearTimeout, setInterval, clearInterval,
    JSON, Math, Date, Promise, Map, Set, Array, Object, String, Number,
    isFinite, parseInt, parseFloat, Error, RegExp,
  };
  sandbox.globalThis = sandbox;
  sandbox.global = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(src, sandbox, { filename: rel });
  return { sandbox, window, elements, listeners, fetched };
}

for (const p of PANELS) {
  test(p.file + ' loads and exposes its refresh on window', () => {
    const { window } = loadPanel(p.file);
    assert.equal(typeof window[p.expose], 'function',
      p.expose + ' must be on window — the switcher calls it by name');
    assert.ok(window[p.ns], p.ns + ' namespace must be exported');
    assert.equal(typeof window[p.ns].refresh, 'function');
  });

  test(p.file + ' refresh() runs its real render path without throwing', async () => {
    const { sandbox, window, fetched } = loadPanel(p.file);
    await window[p.expose]();          // the code a click triggers
    assert.ok(fetched.length >= 1, 'refresh must actually fetch');
    for (const f of fetched) {
      assert.match(f.url, /^\/api\//, 'panel must only ask same-origin /api doors');
    }
    const wrote = IDS.some(id => {
      const el = sandbox.document.getElementById(id);
      return el && (el.innerHTML || el.textContent);
    });
    assert.ok(wrote, 'refresh must render into the DOM, not just fetch');
  });
}

test('the panels only ever ask /api doors (console law)', () => {
  for (const p of PANELS) {
    const { fetched } = loadPanel(p.file);
    for (const f of fetched) {
      assert.match(f.url, /^\/api\//, p.file + ' fetched ' + f.url);
    }
  }
});
