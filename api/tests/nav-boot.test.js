// Boot smoke: actually EXECUTE hivv-nav.js under a minimal DOM shim and
// assert what it renders. The other nav tests read the source as text —
// a syntax or runtime error in mount() would sail past them.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');

function makeEl(tag) {
  const el = {
    tagName: tag, className: '', id: '', hidden: false, textContent: '',
    value: '', _innerHTML: '', children: [], firstChild: null,
    style: { setProperty() {} },
    set innerHTML(v) { el._innerHTML = v; },
    get innerHTML() { return el._innerHTML; },
    querySelector() { return makeEl('div'); },   // bar/panel internals never null
    querySelectorAll() { return []; },
    appendChild(c) { el.children.push(c); return c; },
    insertBefore(c) { el.children.push(c); return c; },
    addEventListener() {},
    setAttribute() {},
    getAttribute() { return null; },
    replaceWith() {},
    getBoundingClientRect() { return { height: 52 }; },
    focus() {},
  };
  return el;
}

test('the COMMAND shell actually boots and renders', () => {
  const body = makeEl('body');
  const doc = {
    readyState: 'complete',
    body,
    head: makeEl('head'),
    documentElement: makeEl('html'),
    createElement: (t) => makeEl(t),
    getElementById: () => null,
    querySelector: (sel) => (sel === '.hivv-nav' || sel === '[data-hivv-nav]') ? null : makeEl('div'),
    addEventListener() {},
  };
  globalThis.document = doc;
  globalThis.window = { addEventListener() {} };
  globalThis.location = { pathname: '/map/' };

  // Fresh require every run.
  const NAV = require.resolve('../../public_html/js/hivv-nav.js');
  delete require.cache[NAV];
  require(NAV);

  const bar = body.children[0];     // insertBefore(firstChild)
  const panel = body.children[1];   // appendChild
  assert.ok(bar && panel, 'bar and panel must mount');
  assert.ok(bar.innerHTML.includes('HIVV<i>//</i><b>COMMAND</b>'), 'the brand mark');
  assert.match(bar.innerHTML, /data-hivv-pill/, 'the live bee pill');
  assert.match(bar.innerHTML, /hivv-nav-toggle/, 'the All-pages button');
  assert.match(bar.innerHTML, /class="[^"]*is-current[^"]*"[^>]*title="global HIVV network/,
    'the WORLD section is current on /map/');

  const sectionLinks = (bar.innerHTML.match(/hivv-sec-label/g) || []).length;
  assert.equal(sectionLinks, 10, 'nine sections + pinned Chat');
  assert.match(bar.innerHTML, /hivv-nav-sep/, 'the separator before Chat');

  const groups = (panel.innerHTML.match(/data-group=/g) || []).length;
  assert.equal(groups, 11, 'nine section groups + Build & Docs + The Project');
  assert.ok(panel.innerHTML.includes('HIVV // COMMAND'), 'the identity line');
  assert.match(panel.innerHTML, /the living interface to distributed intelligence/, 'the tagline');
  assert.match(panel.innerHTML, /47 pages|Filter pages/, 'the filter head rendered');
});
