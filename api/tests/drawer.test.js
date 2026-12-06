// api/tests/drawer.test.js — the slide-in detail panel.
// ---------------------------------------------------------------------------
// What is pinned:
//
//   1. SILENCE — it fetches nothing. The page fetches, then hands the drawer
//      finished sections; a drawer that fetched could 401, race the page that
//      owns the data, or become the reason a detail view is empty.
//   2. TEXT ONLY — every value is written with textContent. There is no html
//      option on purpose: a detail view is the place where an API's string
//      most needs to NOT become markup.
//   3. NO DATA IS NOT ZERO — null/undefined/'' render as an em dash. A
//      drawer that prints `0` for a fact it does not have is lying, and this
//      is the surface where that lie would be believed.
//   4. IT ACTUALLY RUNS — a DOM shim opens, fills and closes it, because a
//      runtime error in a component loaded by every detail view would ship
//      silently (the nav-boot lesson).
//
// Run: cd api && node --test tests/drawer.test.js

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const REPO = path.resolve(__dirname, '..', '..');
const SRC = fs.readFileSync(path.join(REPO, 'public_html', 'js', 'hivv-drawer.js'), 'utf8');

test('the drawer makes no network request and never assigns innerHTML', () => {
  assert.ok(!/\bfetch\s*\(/.test(SRC), 'hivv-drawer.js must not fetch');
  assert.ok(!/XMLHttpRequest/.test(SRC), 'hivv-drawer.js must not XHR');
  assert.ok(!/\.innerHTML\s*=/.test(SRC), 'every value goes through textContent');
});

// ── a small but honest DOM ────────────────────────────────────────────────
function fakeEl(tag, doc) {
  const attrs = Object.create(null);
  const el = {
    tagName: String(tag).toUpperCase(),
    className: '',
    textContent: '',
    id: '',
    hidden: false,
    type: '',
    disabled: false,
    style: {},
    children: [],
    parentNode: null,
    _l: Object.create(null),
    getAttribute(k) { return Object.prototype.hasOwnProperty.call(attrs, k) ? attrs[k] : null; },
    setAttribute(k, v) { attrs[k] = String(v); },
    removeAttribute(k) { delete attrs[k]; },
    addEventListener(k, fn) { (el._l[k] = el._l[k] || []).push(fn); },
    removeEventListener() {},
    appendChild(c) { c.parentNode = el; el.children.push(c); return c; },
    insertBefore(c) { c.parentNode = el; el.children.push(c); return c; },
    removeChild(c) {
      const i = el.children.indexOf(c);
      if (i >= 0) el.children.splice(i, 1);
      c.parentNode = null;
      return c;
    },
    contains(x) {
      if (x === el) return true;
      return el.children.some((c) => c && typeof c.contains === 'function' && c.contains(x));
    },
    focus() { if (doc) doc.activeElement = el; },
    getBoundingClientRect() { return { left: 0, top: 0, bottom: 0, right: 0, width: 0, height: 0 }; },
    dispatch(type, ev) { (el._l[type] || []).forEach((fn) => fn(ev)); },
    querySelector(sel) { return find(el, sel); },
    querySelectorAll(sel) { const out = []; collect(el, sel, out); return out; },
  };
  Object.defineProperty(el, 'classList', {
    get() {
      return {
        add(c) { const s = new Set(el.className.split(/\s+/).filter(Boolean)); s.add(c); el.className = [...s].join(' '); },
        remove(c) { el.className = el.className.split(/\s+/).filter((x) => x && x !== c).join(' '); },
        contains(c) { return el.className.split(/\s+/).includes(c); },
      };
    },
  });
  Object.defineProperty(el, 'attributes', {
    get() { return Object.keys(attrs).map((k) => ({ name: k, value: attrs[k] })); },
  });
  // Real DOM semantics: assigning textContent DESTROYS the children. Without
  // this the shim would happily accumulate rows across re-renders and every
  // assertion about "what is on screen right now" would be about a ghost.
  let _text = '';
  Object.defineProperty(el, 'textContent', {
    get() { return _text; },
    set(v) { _text = String(v); el.children.length = 0; },
    configurable: true,
  });
  return el;
}

function matches(el, sel) {
  sel = String(sel).trim();
  const attr = sel.match(/^\[([A-Za-z0-9_-]+)\]$/);
  if (attr) return el.getAttribute(attr[1]) !== null;
  if (sel.startsWith('.')) return el.className.split(/\s+/).includes(sel.slice(1));
  if (sel.startsWith('#')) return el.id === sel.slice(1);
  return el.tagName === sel.toUpperCase();
}

function find(root, sel) {
  for (const c of root.children) {
    if (!c) continue;
    if (matches(c, sel)) return c;
    const deep = find(c, sel);
    if (deep) return deep;
  }
  return null;
}

function collect(root, sel, out) {
  for (const c of root.children) {
    if (!c) continue;
    if (matches(c, sel)) out.push(c);
    collect(c, sel, out);
  }
}

function fakeDoc() {
  const listeners = Object.create(null);
  const doc = {
    readyState: 'complete',
    body: fakeEl('body'),
    head: fakeEl('head'),
    documentElement: fakeEl('html'),
    activeElement: null,
    scrollY: 0,
    createElement: (t) => fakeEl(t, doc),
    getElementById: () => null,
    addEventListener(k, fn) { (listeners[k] = listeners[k] || []).push(fn); },
    dispatch(k, ev) { (listeners[k] || []).forEach((fn) => fn(ev || {})); },
    querySelector: (s) => find(doc.body, s),
    querySelectorAll: (s) => { const o = []; collect(doc.body, s, o); return o; },
  };
  return doc;
}

function loadDrawer() {
  const g = globalThis;
  const saved = { document: g.document, window: g.window, scrollY: g.scrollY };
  g.document = fakeDoc();
  g.window = g;
  g.scrollY = 0;
  const p = require.resolve('../../public_html/js/hivv-drawer.js');
  delete require.cache[p];
  require(p);
  return {
    D: g.HIVVdrawer,
    restore() {
      delete g.HIVVdrawer;
      delete require.cache[p];
      g.document = saved.document;
      g.window = saved.window;
      g.scrollY = saved.scrollY;
    },
  };
}

// pull the <td> texts out of a rendered section, in order
function rowTexts(D) {
  const body = D._dom().body;
  const out = [];
  for (const sec of body.children) {
    const table = sec.children.find((c) => c.tagName === 'TABLE');
    if (!table) continue;
    const rows = [];
    for (const tr of table.children[0].children) {
      rows.push(tr.children.map((c) => c.textContent));
    }
    out.push({ heading: sec.children[0] && sec.children[0].tagName === 'H3' ? sec.children[0].textContent : null, rows });
  }
  return out;
}

test('null, undefined and empty are an em dash — never 0, never blank', () => {
  const { D, restore } = loadDrawer();
  try {
    D.open({
      title: 'masjid',
      sections: [{ h: 'Status', rows: [['Missing', null], ['Zero', 0], ['Empty', ''], ['Present', 'online']] }],
    });
    const [sec] = rowTexts(D);
    assert.deepEqual(sec.rows, [
      ['Missing', '\u2014'],
      ['Zero', '0'],          // a measured zero is still zero
      ['Empty', '\u2014'],
      ['Present', 'online'],
    ]);
  } finally {
    restore();
  }
});

test('an object row and a boolean row are both understood', () => {
  const { D, restore } = loadDrawer();
  try {
    D.open({
      title: 'x',
      sections: [{ h: 'S', rows: [{ k: 'Volunteering', v: true }, { k: 'Quarantined', v: false }] }],
    });
    const [sec] = rowTexts(D);
    assert.deepEqual(sec.rows, [['Volunteering', 'yes'], ['Quarantined', 'no']]);
  } finally {
    restore();
  }
});

test('opening locks the page, Escape closes it, focus goes back', () => {
  const { D, restore } = loadDrawer();
  try {
    const doc = globalThis.document;
    const opener = fakeEl('button', doc);
    doc.body.appendChild(opener);
    opener.focus();
    doc.activeElement = opener;

    D.open({ title: 'masjid', sections: [{ h: 'S', rows: [['a', 'b']] }] });
    assert.equal(D.isOpen(), true);
    assert.equal(doc.body.style.overflow, 'hidden', 'the page behind does not scroll');
    assert.equal(doc.activeElement.tagName, 'BUTTON', 'focus moves into the drawer');

    doc.dispatch('keydown', { key: 'Escape' });
    assert.equal(D.isOpen(), false, 'Escape closes it');
    assert.equal(doc.body.style.overflow, '', 'the scroll lock is released');
    assert.equal(doc.activeElement, opener, 'focus returns to what opened it');
  } finally {
    restore();
  }
});

test('the backdrop click closes it too', () => {
  const { D, restore } = loadDrawer();
  try {
    D.open({ title: 'x', sections: [] });
    assert.equal(D.isOpen(), true);
    const dom = D._dom();          // built on the first open, not before
    assert.ok(dom.back, 'the backdrop exists');
    dom.back.dispatch('click');
    assert.equal(D.isOpen(), false);
  } finally {
    restore();
  }
});

test('a command rides along as a real chip when the chip component is present', () => {
  const { D, restore } = loadDrawer();
  const savedWin = globalThis.window;
  try {
    // pretend hivv-cmd.js is loaded: it just needs scan() and an attribute
    globalThis.window = globalThis;
    globalThis.HIVVcmd = {
      scan() {
        const chip = globalThis.document.querySelector('.hivv-cmd-chip');
        if (chip) chip.setAttribute('data-hivv-cmd-ready', '1');
      },
    };
    D.open({ title: 'masjid', command: 'hivv node masjid', sections: [] });
    const chip = globalThis.document.querySelector('.hivv-drawer').querySelector('[data-dr-cmd]')
      .querySelector('.hivv-cmd-chip');
    assert.ok(chip, 'the chip rendered inside the drawer');
    assert.equal(chip.getAttribute('data-hivv-cmd'), 'hivv node masjid');
    assert.equal(chip.getAttribute('data-hivv-cmd-ready'), '1');
  } finally {
    delete globalThis.HIVVcmd;
    globalThis.window = savedWin;
    restore();
  }
});

test('set() fills an open drawer in place', () => {
  const { D, restore } = loadDrawer();
  try {
    D.loading({ title: 'masjid', sub: 'fetching…' });
    assert.equal(D.isOpen(), true);
    assert.ok(D._dom().body.children.length === 1, 'the loading line');
    D.set({ sub: 'online', sections: [{ h: 'Status', rows: [['State', 'online']] }] });
    assert.equal(D._dom().panel.querySelector('[data-dr-sub]').textContent, 'online');
    const [sec] = rowTexts(D);
    assert.deepEqual(sec.rows, [['State', 'online']]);
  } finally {
    restore();
  }
});

test('a heading-less page still renders something — never a blank drawer', () => {
  const { D, restore } = loadDrawer();
  try {
    D.open({ title: 'nothing', sections: [] });
    assert.match(D._dom().body.children[0].textContent, /nothing to show/i);
  } finally {
    restore();
  }
});
