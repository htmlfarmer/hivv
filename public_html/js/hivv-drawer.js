/**
 * HIVVdrawer — the slide-in detail panel — ONE component, every page.
 * ---------------------------------------------------------------------------
 * WHY: a list answers "what is there"; a person almost always wants the next
 * question — "tell me about THAT one". Clicking a row should open the whole
 * story of that row without leaving the list behind it, so the drawer slides
 * in OVER the page and the list stays exactly where it was.
 *
 * THE CONTRACT
 *   * It makes NO network request. The page fetches, then hands the drawer
 *     finished sections — so the drawer can never 401, never be the reason a
 *     detail view is empty, and never races the page that owns the data.
 *   * EVERY value is written with textContent. A section is data, never
 *     markup: whatever a page (or an API) hands in, it can never become HTML.
 *     There is no `html` option on purpose.
 *   * `null`/`undefined` renders as an em dash — "no data" is a different
 *     truth from "measured zero", and a detail view that prints `0` for a
 *     fact it does not have is lying.
 *   * It never writes an inline handler. One close button, attached here.
 *   * Escape closes · backdrop closes · focus returns to whatever opened it ·
 *     the page behind does not scroll while it is open.
 *
 * Usage:
 *
 *   HIVVdrawer.open({
 *     kicker: 'BEE',
 *     title: 'masjid',
 *     sub: 'online · heartbeat 63s ago',
 *     command: 'hivv node masjid',        // optional — rendered as a chip
 *     sections: [
 *       { h: 'Status', rows: [['State', 'online'], ['Uptime', '21d 12h']] },
 *       { h: 'Models', rows: [{ k: 'gemma', v: '8080 · 32k ctx' }] },
 *     ],
 *     note: 'no prompts, no IPs — counts and model names only',
 *   });
 *
 *   HIVVdrawer.loading({ title: 'masjid', sub: 'fetching…' });  // then .set(…)
 *   HIVVdrawer.set({ sections: [...] });
 *   HIVVdrawer.close();
 */
(function (global) {
  'use strict';

  var STYLE_ID = 'hivv-drawer-style';
  var TITLE_ID = 'hivv-drawer-title';
  var back = null;
  var panel = null;
  var body = null;
  var head = null;
  var lastFocus = null;
  var scrollY = 0;

  function el(tag, cls, text) {
    var n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text != null) n.textContent = text;
    return n;
  }

  function dash(v) {
    if (v === null || v === undefined || v === '') return '\u2014';
    if (v === true) return 'yes';
    if (v === false) return 'no';
    return String(v);
  }

  var CSS = [
    '.hivv-drawer-backdrop{position:fixed;inset:0;z-index:9990;background:rgba(3,5,10,.66);',
    'opacity:0;pointer-events:none;transition:opacity .18s ease}',
    '.hivv-drawer-backdrop.hivv-drawer-on{opacity:1;pointer-events:auto}',
    '.hivv-drawer{position:fixed;top:0;right:0;height:100dvh;width:min(560px,100vw);',
    'z-index:9991;background:#0b0e16;border-left:1px solid #1e2637;',
    'box-shadow:-24px 0 60px rgba(0,0,0,.5);display:flex;flex-direction:column;',
    'transform:translateX(102%);transition:transform .22s cubic-bezier(.22,.8,.3,1);',
    'visibility:hidden}',
    '.hivv-drawer.hivv-drawer-on{transform:none;visibility:visible}',
    '.hivv-drawer-head{display:flex;gap:12px;align-items:flex-start;',
    'padding:18px 20px 14px;border-bottom:1px solid #1e2637;background:#0d1120;flex:0 0 auto}',
    '.hivv-drawer-head .hivv-drawer-titles{min-width:0;flex:1 1 auto}',
    '.hivv-drawer-kicker{font-size:10.5px;font-weight:700;letter-spacing:.14em;',
    'text-transform:uppercase;color:#00f0ff}',
    '.hivv-drawer-title{margin:3px 0 0;font-size:20px;font-weight:750;color:#e8ecf4;',
    'word-break:break-word;line-height:1.25}',
    '.hivv-drawer-sub{margin-top:5px;font-size:12.5px;color:#7d8798;word-break:break-word}',
    '.hivv-drawer-x{flex:0 0 auto;width:32px;height:32px;border-radius:8px;',
    'border:1px solid #1e2637;background:#10141f;color:#aeb9cd;font-size:15px;',
    'cursor:pointer;line-height:1}',
    '.hivv-drawer-x:hover{border-color:#ff6b6b;color:#ff6b6b}',
    '.hivv-drawer-x:focus-visible{outline:2px solid #00f0ff;outline-offset:2px}',
    '.hivv-drawer-body{flex:1 1 auto;overflow-y:auto;padding:16px 20px 28px;',
    'font:13.5px/1.55 ui-sans-serif,system-ui,-apple-system,Segoe UI,Roboto,sans-serif;color:#e8ecf4}',
    '.hivv-drawer-sec{margin-bottom:20px}',
    '.hivv-drawer-sec h3{margin:0 0 8px;font-size:11.5px;font-weight:700;',
    'letter-spacing:.1em;text-transform:uppercase;color:#7d8798;',
    'border-bottom:1px solid #1e2637;padding-bottom:6px}',
    '.hivv-drawer-sec table{width:100%;border-collapse:collapse}',
    '.hivv-drawer-sec th,.hivv-drawer-sec td{text-align:left;padding:6px 8px;',
    'border-bottom:1px solid #161b2a;vertical-align:top}',
    '.hivv-drawer-sec th{width:38%;font-weight:500;color:#7d8798;font-size:12.5px}',
    '.hivv-drawer-sec td{color:#e8ecf4;word-break:break-word}',
    '.hivv-drawer-sec td.mono,.hivv-drawer-sec td .mono{font-family:ui-monospace,Menlo,monospace;',
    'font-size:12.5px}',
    '.hivv-drawer-sec td.ok{color:#22c55e}.hivv-drawer-sec td.warn{color:#f5c542}',
    '.hivv-drawer-sec td.bad{color:#ff6b6b}.hivv-drawer-sec td.dim{color:#7d8798}',
    '.hivv-drawer-note{margin-top:4px;padding:9px 11px;border:1px dashed #1e2637;',
    'border-radius:8px;color:#7d8798;font-size:12px}',
    '.hivv-drawer-loading{color:#7d8798;font-size:13px;padding:6px 0}',
    '@media (prefers-reduced-motion:reduce){.hivv-drawer,.hivv-drawer-backdrop{transition:none}}',
    '@media (max-width:600px){.hivv-drawer{width:100vw;border-left:none}}',
  ].join('');

  function ensureStyle() {
    if (document.getElementById(STYLE_ID)) return;
    var s = document.createElement('style');
    s.id = STYLE_ID;
    s.textContent = CSS;
    (document.head || document.documentElement).appendChild(s);
  }

  function ensureDom() {
    if (panel && panel.parentNode) return;
    ensureStyle();

    back = el('div', 'hivv-drawer-backdrop');
    back.addEventListener('click', function () { HIVVdrawer.close(); });

    panel = el('aside', 'hivv-drawer');
    panel.setAttribute('role', 'dialog');
    panel.setAttribute('aria-modal', 'true');
    panel.setAttribute('aria-labelledby', TITLE_ID);

    head = el('div', 'hivv-drawer-head');
    var titles = el('div', 'hivv-drawer-titles');
    var kicker = el('div', 'hivv-drawer-kicker', '');
    kicker.setAttribute('data-dr-kicker', '1');
    var title = el('h2', 'hivv-drawer-title', '');
    title.id = TITLE_ID;
    title.setAttribute('data-dr-title', '1');
    var sub = el('div', 'hivv-drawer-sub', '');
    sub.setAttribute('data-dr-sub', '1');
    var cmdSlot = el('div', '');
    cmdSlot.setAttribute('data-dr-cmd', '1');
    cmdSlot.style.marginTop = '8px';
    titles.appendChild(kicker);
    titles.appendChild(title);
    titles.appendChild(sub);
    titles.appendChild(cmdSlot);
    head.appendChild(titles);

    var x = el('button', 'hivv-drawer-x', '\u2715');
    x.type = 'button';
    x.setAttribute('aria-label', 'Close details');
    x.addEventListener('click', function () { HIVVdrawer.close(); });
    head.appendChild(x);
    panel.appendChild(head);

    body = el('div', 'hivv-drawer-body');
    panel.appendChild(body);

    document.body.appendChild(back);
    document.body.appendChild(panel);
  }

  function q(attr) { return panel.querySelector('[data-dr-' + attr + ']'); }

  function renderCommand(cmd, why) {
    var slot = q('cmd');
    if (!slot) return;
    slot.textContent = '';
    if (!cmd) return;
    if (global.HIVVcmd) {
      // reuse the site's one chip component so the drawer and the page agree
      var chip = document.createElement('button');
      chip.type = 'button';
      chip.className = 'hivv-cmd-chip';
      chip.setAttribute('data-hivv-cmd', cmd);
      if (why) chip.setAttribute('data-hivv-cmd-why', why);
      slot.appendChild(chip);
      try { global.HIVVcmd.scan(slot); } catch (_e) { /* degrade to no chip */ }
      if (!chip.getAttribute('data-hivv-cmd-ready')) {
        chip.textContent = '⌘ cli unavailable';
        chip.disabled = true;
      }
      return;
    }
    var code = el('code', 'hivv-drawer-cmdcode', cmd);
    code.style.cssText = 'display:block;background:#10141f;border:1px solid #1e2637;'
      + 'border-radius:7px;padding:7px 10px;color:#00ff88;font:12.5px/1.6 '
      + 'ui-monospace,Menlo,monospace;word-break:break-word';
    slot.appendChild(code);
  }

  function rowNode(r) {
    var tr = document.createElement('tr');
    var k, v, cls = '', mono = false;
    if (Array.isArray(r)) { k = r[0]; v = r[1]; cls = r[2] || ''; mono = !!r[3]; }
    else if (r && typeof r === 'object') {
      k = r.k; v = r.v; cls = r.cls || ''; mono = !!r.mono;
    } else { k = r; v = undefined; }
    var th = document.createElement('th');
    th.textContent = k == null ? '' : String(k);
    var td = document.createElement('td');
    td.textContent = dash(v);
    if (mono) td.className = 'mono';
    if (cls) td.className = (td.className ? td.className + ' ' : '') + cls;
    if (v === null || v === undefined || v === '') td.className =
      (td.className ? td.className + ' ' : '') + 'dim';
    tr.appendChild(th);
    tr.appendChild(td);
    return tr;
  }

  function renderSections(sections) {
    body.textContent = '';
    if (!sections || !sections.length) {
      body.appendChild(el('div', 'hivv-drawer-loading', 'nothing to show here.'));
      return;
    }
    for (var i = 0; i < sections.length; i++) {
      var s = sections[i];
      if (!s) continue;
      var wrap = el('section', 'hivv-drawer-sec');
      if (s.h) wrap.appendChild(el('h3', null, String(s.h)));
      if (s.text) {
        wrap.appendChild(el('p', null, String(s.text)));
      } else if (s.rows && s.rows.length) {
        var t = document.createElement('table');
        var tb = document.createElement('tbody');
        for (var j = 0; j < s.rows.length; j++) tb.appendChild(rowNode(s.rows[j]));
        t.appendChild(tb);
        wrap.appendChild(t);
      }
      body.appendChild(wrap);
    }
  }

  function isOpen() { return !!(panel && panel.classList.contains('hivv-drawer-on')); }

  function lockScroll(on) {
    if (on) {
      scrollY = global.scrollY || 0;
      document.body.style.overflow = 'hidden';
    } else {
      document.body.style.overflow = '';
    }
  }

  var HIVVdrawer = {
    isOpen: isOpen,
    /** Build (or reuse) the panel and slide it in. */
    open: function (spec) {
      spec = spec || {};
      ensureDom();
      var opening = !isOpen();
      if (opening) lastFocus = document.activeElement;

      q('kicker').textContent = spec.kicker ? String(spec.kicker) : '';
      q('title').textContent = spec.title == null ? '' : String(spec.title);
      q('sub').textContent = spec.sub == null ? '' : String(spec.sub);
      renderCommand(spec.command, spec.commandWhy);

      if (spec.loading) {
        body.textContent = '';
        body.appendChild(el('div', 'hivv-drawer-loading', 'loading…'));
      } else {
        renderSections(spec.sections);
      }
      if (spec.note) body.appendChild(el('div', 'hivv-drawer-note', String(spec.note)));

      // one reflow, then the transition — the panel must be in the DOM first
      back.classList.add('hivv-drawer-on');
      panel.classList.add('hivv-drawer-on');
      if (opening) {
        lockScroll(true);
        var x = panel.querySelector('.hivv-drawer-x');
        if (x) { try { x.focus(); } catch (_e) {} }
      }
      return HIVVdrawer;
    },
    /** Fill an OPEN drawer in place (a second fetch landing). */
    set: function (spec) {
      if (!isOpen()) return HIVVdrawer.open(spec);
      spec = spec || {};
      if (spec.kicker !== undefined) q('kicker').textContent = spec.kicker || '';
      if (spec.title !== undefined) q('title').textContent = String(spec.title);
      if (spec.sub !== undefined) q('sub').textContent = spec.sub == null ? '' : String(spec.sub);
      if (spec.command !== undefined) renderCommand(spec.command, spec.commandWhy);
      if (spec.sections !== undefined) renderSections(spec.sections);
      var old = body.querySelector('.hivv-drawer-note');
      if (old) old.parentNode.removeChild(old);
      if (spec.note) body.appendChild(el('div', 'hivv-drawer-note', String(spec.note)));
      return HIVVdrawer;
    },
    /** The shorthand for "I am still fetching". */
    loading: function (spec) {
      spec = spec || {};
      spec.loading = true;
      return HIVVdrawer.open(spec);
    },
    close: function () {
      if (!panel) return;
      panel.classList.remove('hivv-drawer-on');
      back.classList.remove('hivv-drawer-on');
      lockScroll(false);
      if (lastFocus && lastFocus.focus) {
        try { lastFocus.focus(); } catch (_e) { /* it may be gone */ }
      }
      lastFocus = null;
    },
    /** Tests + pages: the panel element once built. */
    _dom: function () { return { back: back, panel: panel, body: body }; },
  };

  if (typeof document !== 'undefined') {
    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape' && isOpen()) HIVVdrawer.close();
    });
    // Tab never escapes into the list behind the drawer (aria-modal says so;
    // this is what makes it true).
    document.addEventListener('keydown', function (e) {
      if (e.key !== 'Tab' || !isOpen() || !panel) return;
      var f = panel.querySelectorAll(
        'button:not([disabled]),a[href],input,select,textarea,[tabindex]:not([tabindex="-1"])'
      );
      if (!f.length) return;
      var first = f[0], last = f[f.length - 1];
      if (e.shiftKey && document.activeElement === first) {
        e.preventDefault(); last.focus();
      } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault(); first.focus();
      } else if (!panel.contains(document.activeElement)) {
        e.preventDefault(); first.focus();
      }
    });
  }

  global.HIVVdrawer = HIVVdrawer;
})(typeof window !== 'undefined' ? window : this);
