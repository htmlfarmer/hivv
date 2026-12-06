// api/tests/cmd-chip.test.js — the "same data, in your terminal" chip.
// ---------------------------------------------------------------------------
// The component is on every page now, so what is pinned here is what would
// hurt if it broke:
//
//   1. DRIFT — every command the chip can suggest must exist in the CLI's
//      own COMMANDS table. A suggested command that is not a command is
//      worse than no chip: the reader types it, it fails, and every other
//      chip on the site is now suspect. This is a cross-file detector.
//   2. HONESTY — a door with no CLI equivalent resolves to null, and a chip
//      with nothing to say HIDES ITSELF rather than opening an empty box.
//   3. SILENCE — the component makes no network request, so it can never 401
//      and can never be the reason a page is slow (the console law).
//   4. IT ACTUALLY RUNS — a DOM shim executes scan() and a click, because a
//      runtime error in a component loaded by59 pages would ship silently.
//
// Run: cd api && node --test tests/cmd-chip.test.js

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const REPO = path.resolve(__dirname, '..', '..');
const SRC = fs.readFileSync(path.join(REPO, 'public_html', 'js', 'hivv-cmd.js'), 'utf8');
const CLI = fs.readFileSync(path.join(REPO, 'public_html', 'hivv-cli.py'), 'utf8');

// ── the CLI's own vocabulary ──────────────────────────────────────────────
function cliCommands() {
  const m = CLI.match(/COMMANDS = _resolve_cmds\(\{([\s\S]*?)\n\}\)/);
  assert.ok(m, 'hivv-cli.py must expose a COMMANDS table');
  return new Set([...m[1].matchAll(/"([A-Za-z0-9 _-]+)"\s*:/g)].map((x) => x[1]));
}

test('every command the chip can suggest exists in the CLI', () => {
  const have = cliCommands();
  const bad = [];
  // pull the literal commands out of ENDPOINTS: ['<door>', '<cmd>', 'why']
  const block = SRC.match(/var ENDPOINTS = \[([\s\S]*?)\n  \];/);
  assert.ok(block, 'ENDPOINTS must be readable');
  for (const row of block[1].matchAll(/\['([^']*)',\s*'([^']*)',/g)) {
    const cmd = row[2];
    const head = cmd.split(/\s+/)[0];       // `hivv` + verb: the verb is cmd[1]
    const verb = head === 'hivv' ? cmd.split(/\s+/)[1] : head;
    if (!have.has(verb)) bad.push(cmd);
  }
  assert.deepEqual(bad, [], 'ENDPOINTS suggests commands the CLI does not have: ' + bad.join(', '));
});

test('no chip suggests a command for a door that has no command', () => {
  // The bridge and the relay have no CLI verb today. If someone adds an
  // entry later they must also add the verb — this pins the honest gap.
  assert.equal(SRC.includes("['/api/bridge'"), false,
    'there is no `hivv` verb for the bridge peer list — do not pretend there is');
});

// ── resolution ────────────────────────────────────────────────────────────
function loadCmd() {
  const g = globalThis;
  const saved = { document: g.document, window: g.window, iw: g.innerWidth, ih: g.innerHeight };
  g.innerWidth = 1200;   // place() clamps against the viewport
  g.innerHeight = 800;
  g.document = fakeDoc();
  g.window = g;
  const p = require.resolve('../../public_html/js/hivv-cmd.js');
  delete require.cache[p];
  require(p);
  const C = g.HIVVcmd;
  return {
    C,
    restore() {
      delete g.HIVVcmd;
      delete require.cache[p];
      g.document = saved.document;
      g.window = saved.window;
      g.innerWidth = saved.iw;
      g.innerHeight = saved.ih;
    },
  };
}

test('longest prefix wins, and an unknown door resolves to nothing', () => {
  const { C, restore } = loadCmd();
  try {
    assert.equal(C.commandFor('/api/control/nodes/masjid'), 'hivv node {arg}');
    assert.equal(C.commandFor('/api/control/nodes'), 'hivv nodes');
    assert.equal(C.commandFor('/api/control/nodesx'), 'hivv nodes');
    assert.equal(C.commandFor('/api/telemetry/tasks'), 'hivv tasks');
    assert.equal(C.commandFor('/api/bridge/peers'), null, 'no honest command → no chip');
    assert.equal(C.commandFor('/api/this-does-not-exist'), null);
    // a door that only PREFIX-matches must not be claimed by a shorter entry
    assert.notEqual(C.commandFor('/api/control/nodes/masjid'), 'hivv nodes');
  } finally {
    restore();
  }
});

test('an argument is shell-quoted, never pasted in raw', () => {
  const { C, restore } = loadCmd();
  try {
    const chip = fakeEl('button');
    chip.setAttribute('data-hivv-cmd', 'hivv node {arg}');
    chip.setAttribute('data-hivv-cmd-arg', "my bee's name");
    assert.equal(C.resolve(chip), "hivv node 'my bee'\\''s name'");
    chip.setAttribute('data-hivv-cmd-arg', 'masjid');
    assert.equal(C.resolve(chip), 'hivv node masjid');
  } finally {
    restore();
  }
});

test('the component makes no network request', () => {
  assert.ok(!/\bfetch\s*\(/.test(SRC), 'hivv-cmd.js must not fetch');
  assert.ok(!/XMLHttpRequest/.test(SRC), 'hivv-cmd.js must not XHR');
});

// ── it actually runs ──────────────────────────────────────────────────────
function fakeEl(tag, doc) {
  const attrs = Object.create(null);
  const el = {
    tagName: String(tag).toUpperCase(),
    className: '',
    textContent: '',
    hidden: false,
    type: '',
    disabled: false,
    style: {},
    children: [],
    parentNode: null,
    offsetWidth: 240,
    offsetHeight: 90,
    _l: Object.create(null),
    attributes: null,
    getAttribute(k) { return Object.prototype.hasOwnProperty.call(attrs, k) ? attrs[k] : null; },
    setAttribute(k, v) { attrs[k] = String(v); },
    removeAttribute(k) { delete attrs[k]; },
    addEventListener(k, fn) { (el._l[k] = el._l[k] || []).push(fn); },
    removeEventListener() {},
    appendChild(c) { c.parentNode = el; el.children.push(c); return c; },
    insertBefore(c) { c.parentNode = el; el.children.push(c); return c; },
    replaceChild(n, o) {
      const i = el.children.indexOf(o);
      if (i >= 0) el.children[i] = n;
      n.parentNode = el; o.parentNode = null;
      return o;
    },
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
    querySelector() { return null; },
    querySelectorAll() { return []; },
    focus() { doc.activeElement = el; },
    getBoundingClientRect() { return { left: 40, top: 10, bottom: 30, right: 140, width: 100, height: 20 }; },
    dispatch(type, ev) { (el._l[type] || []).forEach((fn) => fn(ev)); },
  };
  Object.defineProperty(el, 'attributes', {
    get() { return Object.keys(attrs).map((k) => ({ name: k, value: attrs[k] })); },
  });
  return el;
}

function fakeDoc() {
  const listeners = Object.create(null);
  const body = fakeEl('body');
  const doc = {
    readyState: 'loading',
    body,
    head: fakeEl('head'),
    documentElement: fakeEl('html'),
    activeElement: null,
    _chips: [],
    createElement: (t) => fakeEl(t, doc),
    getElementById: () => null,
    createRange: () => ({ selectNodeContents() {} }),
    addEventListener(k, fn) { (listeners[k] = listeners[k] || []).push(fn); },
    dispatch(k, ev) { (listeners[k] || []).forEach((fn) => fn(ev || {})); },
    querySelector: () => null,
    querySelectorAll: (sel) => (String(sel).indexOf('data-hivv-cmd') >= 0 ? doc._chips : []),
  };
  return doc;
}

test('scan upgrades a chip and a click reveals the command', () => {
  const { C, restore } = loadCmd();
  try {
    const doc = globalThis.document;
    const holder = fakeEl('div', doc);
    const chip = fakeEl('button', doc);
    holder.appendChild(chip);
    chip.setAttribute('data-hivv-cmd', 'hivv nodes');
    doc._chips = [chip];

    C.scan();
    assert.equal(chip.getAttribute('data-hivv-cmd-ready'), '1', 'the chip is upgraded');
    assert.equal(chip.hidden, false, 'a resolvable chip stays visible');
    assert.equal(chip.getAttribute('aria-expanded'), 'false');
    assert.equal(chip.className, 'hivv-cmd-chip');

    chip.dispatch('click', { preventDefault() {}, stopPropagation() {} });
    const pop = doc.body.children.find((c) => /hivv-cmd-pop/.test(c.className));
    assert.ok(pop, 'the popover opens');
    assert.equal(pop.children[1].textContent, 'hivv nodes', 'it shows the command');
    assert.equal(chip.getAttribute('aria-expanded'), 'true');
    // the copy button is a real button with a listener, not an inline handler
    const row = pop.children[2];
    const copy = row.children[0];
    assert.equal(copy.tagName, 'BUTTON');
    assert.ok(copy._l.click && copy._l.click.length, 'copy has a listener attached here');
  } finally {
    restore();
  }
});

test('a bare <span data-hivv-cmd> is upgraded into a real button', () => {
  const { C, restore } = loadCmd();
  try {
    const doc = globalThis.document;
    const holder = fakeEl('div', doc);
    const span = fakeEl('span', doc);
    holder.appendChild(span);
    span.setAttribute('data-hivv-cmd', 'hivv feed');
    doc._chips = [span];

    C.scan();
    const btn = holder.children[0];
    assert.notEqual(btn, span, 'the span was replaced');
    assert.equal(btn.tagName, 'BUTTON');
    assert.equal(btn.getAttribute('data-hivv-cmd'), 'hivv feed');
    assert.equal(btn.getAttribute('data-hivv-cmd-ready'), '1');
    assert.equal(btn.hidden, false);
  } finally {
    restore();
  }
});

test('a chip with nothing to say hides itself instead of lying', () => {
  const { C, restore } = loadCmd();
  try {
    const chip = fakeEl('button', globalThis.document);
    chip.setAttribute('data-hivv-cmd-for', '/api/bridge/peers');
    globalThis.document._chips = [chip];
    C.scan();
    assert.equal(chip.hidden, true, 'no command → no affordance');
    assert.equal(chip.getAttribute('data-hivv-cmd-empty'), '1');
    // …and it comes back the moment a real command arrives
    C.set(chip, 'hivv feed');
    assert.equal(chip.hidden, false);
    assert.equal(C.resolve(chip), 'hivv feed');
  } finally {
    restore();
  }
});

test('escape closes the open popover', () => {
  const { C, restore } = loadCmd();
  try {
    const doc = globalThis.document;
    const chip = fakeEl('button', doc);
    chip.setAttribute('data-hivv-cmd', 'hivv now');
    doc._chips = [chip];
    C.scan();
    chip.dispatch('click', { preventDefault() {}, stopPropagation() {} });
    const open = () => doc.body.children.find((c) => /hivv-cmd-pop/.test(c.className));
    assert.ok(open(), 'the popover is open');
    doc.dispatch('keydown', { key: 'Escape' });
    assert.equal(open(), undefined, 'Escape closes it');
    assert.equal(chip.getAttribute('aria-expanded'), 'false');
  } finally {
    restore();
  }
});
