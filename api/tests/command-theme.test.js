// api/tests/command-theme.test.js — the shared design system, and the
// animated counters that ride it.
//
// WHY THIS FILE EXISTS
// The site's palette lived in 35 different :root blocks — thirty-five
// dialects of the same hive. css/command.css is THE dialect, injected by
// hivv-nav.js so no page can forget it. And a statistic that changes should
// draw the change — but only the change, landing on byte-identical text,
// standing down under prefers-reduced-motion.
//
// THE LAWS
//   1. command.css exists, is local, and carries the palette contract.
//   2. The nav injects it on every page (one injection, one palette).
//   3. Reduced motion is honoured globally, in the stylesheet, once.
//   4. Counters animate ONLY on change, land EXACT, and never animate
//      under reduced-motion.
//
// Run with:  cd api && node --test tests/command-theme.test.js

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const REPO = path.resolve(__dirname, '..', '..');
const PUBLIC = path.join(REPO, 'public_html');

function read(rel) {
  return fs.readFileSync(path.join(PUBLIC, rel), 'utf8');
}

// ── the stylesheet ─────────────────────────────────────────────────────────

test('command.css exists and carries the palette contract', () => {
  const css = read('css/command.css');
  // The eight colours, one meaning each.
  const palette = {
    '--bg': '#05070e',        // almost-black navy
    '--card': '#0d1120',      // charcoal
    '--green': '#00ff88',     // primary: live, measured, good
    '--cyan': '#00f0ff',      // secondary: actions
    '--violet': '#a855f7',    // intelligence
    '--amber': '#ffb020',     // warnings
    '--red': '#ff4d5e',       // failures
    '--silver': '#9aa4b6',    // unknown — no data is not zero
  };
  for (const [tok, val] of Object.entries(palette)) {
    assert.ok(css.includes(tok + ': ' + val),
      'command.css must define ' + tok + ' as ' + val + ' (the palette contract)');
  }
  assert.ok(css.includes('color-scheme: dark'), 'the document must declare a dark color-scheme');
});

test('command.css honours reduced motion GLOBALLY, once', () => {
  const css = read('css/command.css');
  const m = css.match(/@media \(prefers-reduced-motion: reduce\)[\s\S]*?\}/);
  assert.ok(m, 'the global reduced-motion guard must live in command.css');
  assert.ok(/animation-duration:\s*\.001ms\s*!important/.test(m[0]),
    'the guard must neutralise animations, not just slow them');
  assert.ok(/transition-duration:\s*\.001ms\s*!important/.test(m[0]),
    'the guard must neutralise transitions too');
});

test('command.css is local — no off-origin fetches in the theme', () => {
  const css = read('css/command.css');
  assert.ok(!/url\(\s*['"]?https?:/i.test(css), 'no remote url() in the theme');
  assert.ok(!/@import\s+['"]?https?:/i.test(css), 'no remote @import in the theme');
});

test('the nav injects the theme on every page', () => {
  const nav = read('js/hivv-nav.js');
  assert.ok(nav.includes("'/css/command.css'"), 'hivv-nav.js must link command.css');
  assert.ok(nav.includes('data-hivv-command'),
    'the injection must be idempotent (marked so it is added once)');
  assert.ok(/querySelector\('link\[data-hivv-command\]'\)/.test(nav),
    'the guard must check before injecting — no duplicate stylesheets');
});

// ── the animated counters ──────────────────────────────────────────────────
// Functional, not a source scan: run the real apply() against a DOM shim
// and watch what the DOM actually reads.

function statEl(attrs) {
  const store = Object.assign({}, attrs);
  return {
    textContent: '',
    _hivvCountFrom: undefined,
    _hivvCountRaf: null,
    getAttribute: (k) => (k in store ? store[k] : null),
    setAttribute: (k, v) => { store[k] = String(v); },
  };
}

async function withDom(els, reduce, fn) {
  const prev = {
    window: global.window, document: global.document,
    matchMedia: null,
  };
  const win = {
    matchMedia: (q) => ({ matches: reduce && /reduced-motion/.test(q) }),
    requestAnimationFrame: (cb) => setTimeout(() => cb(performance.now()), 4),
    cancelAnimationFrame: (id) => clearTimeout(id),
    addEventListener() {},
  };
  global.window = win;
  global.document = {
    readyState: 'complete',
    querySelectorAll: (sel) => (sel === '[data-hivv-stat]' ? els : []),
    querySelector: () => null,      // no bee pill in this shim
    addEventListener() {},
  };
  const NAV = require.resolve('../../public_html/js/hivv-live.js');
  delete require.cache[NAV];
  const HIVVLive = require(NAV);
  try {
    return await fn(HIVVLive, win);   // await BEFORE restoring the shim
  } finally {
    global.window = prev.window;
    global.document = prev.document;
    delete require.cache[NAV];
  }
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

test('counters animate on change, land EXACT, and never animate when unchanged', async () => {
  await withDom([statEl({ 'data-hivv-stat': 'bees.online', 'data-hivv-format': 'int' })], false,
    async (HIVVLive) => {
      const el = global.document.querySelectorAll('[data-hivv-stat]')[0];
      HIVVLive.countDurationMs = 60;   // fast test, same code path

      // First paint: counts up from zero, lands on the exact number.
      HIVVLive.apply({ bees: { online: 42, registered: 60 } });
      await wait(250);
      assert.equal(el.textContent, '42', 'first paint must land on the exact value');

      // Same value again: NO animation is scheduled — nothing to draw.
      HIVVLive.apply({ bees: { online: 42, registered: 60 } });
      assert.equal(el._hivvCountRaf, null, 'unchanged value must not animate');
      assert.equal(el.textContent, '42');

      // A real change: the DOM still reads the OLD value synchronously
      // (the count-up has been scheduled, not jumped), then lands exact.
      HIVVLive.apply({ bees: { online: 100, registered: 100 } });
      assert.equal(el.textContent, '42', 'the change must be drawn, not jumped');
      await wait(250);
      assert.equal(el.textContent, '100', 'the count-up must land on the exact value');

      // Prefix and suffix ride every frame AND the final one.
      const el2 = statEl({
        'data-hivv-stat': 'performance.top_tps',
        'data-hivv-format': 'tps',
        'data-hivv-prefix': 'LIVE — ',
      });
      global.document.querySelectorAll = (sel) => (sel === '[data-hivv-stat]' ? [el2] : []);
      HIVVLive.apply({ performance: { top_tps: 64.2 } });
      await wait(250);
      assert.equal(el2.textContent, 'LIVE — 64.2 tok/s', 'prefix + format must survive the animation');

      // No data: the em dash, and the counter forgets its base.
      HIVVLive.apply({ performance: {} });
      assert.equal(el2.textContent, '—', 'null must render as em dash, never 0');
      assert.equal(el2._hivvCountFrom, undefined, 'nodata must clear the count base');
    });
});

test('under prefers-reduced-motion, counters render the final text at once', async () => {
  await withDom([statEl({ 'data-hivv-stat': 'bees.online', 'data-hivv-format': 'int' })], true,
    async (HIVVLive) => {
      const el = global.document.querySelectorAll('[data-hivv-stat]')[0];
      HIVVLive.countDurationMs = 60;
      HIVVLive.apply({ bees: { online: 42, registered: 60 } });
      assert.equal(el.textContent, '42',
        'reduced motion must skip the count-up entirely — the exact text immediately');
      assert.equal(el._hivvCountRaf, null, 'no animation frame may be scheduled');
    });
});
