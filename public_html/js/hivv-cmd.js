/**
 * HIVVcmd — "the same data, in your terminal" — ONE component, every page.
 * ---------------------------------------------------------------------------
 * WHY: the site shows a number; the CLI can show the SAME number. A page that
 * shows the roster and a terminal that shows the roster are two doors onto
 * one truth, and until now nobody could walk between them without already
 * knowing the command.
 *
 * THE CONTRACT
 *   * It makes NO network request. A component that fetches nothing can never
 *     401, never rate-limit, never be the reason a page is slow — so it is
 *     safe to put on every page including the static ones.
 *   * A chip is opt-in and declarative: the page writes the command it means.
 *     The component never guesses a command from a URL and never invents one.
 *     `data-hivv-cmd-for` resolves through ENDPOINTS below — a PREFIX match,
 *     longest first — so `/api/control/nodes/masjid` never resolves to the
 *     roster command while `hivv node masjid` exists.
 *   * It renders with textContent. A command is data; it can never become
 *     markup, whatever a page hands it.
 *   * It never writes an inline handler. One listener per chip, attached here.
 *   * If anything at all fails, the chip simply does not appear. No console
 *     noise, no broken panel (the site's law: a failure may DEGRADE a page,
 *     never BREAK it).
 *
 * Usage (write this in the page, next to the panel it describes):
 *
 *   <h2>🐝 Bees
 *     <button type="button" class="hivv-cmd-chip"
 *             data-hivv-cmd="hivv nodes"
 *             data-hivv-cmd-why="the same roster, per bee"></button>
 *   </h2>
 *
 * …or let the page name the DOOR it is reading instead of the command:
 *
 *   <button type="button" class="hivv-cmd-chip" data-hivv-cmd-for="/api/control/nodes"></button>
 *
 * …and after a dynamic render:
 *
 *   HIVVcmd.scan(document.getElementById('my-panel'));
 *   HIVVcmd.set(chipEl, 'hivv node ' + name);   // command changed with context
 */
(function (global) {
  'use strict';

  var STYLE_ID = 'hivv-cmd-style';
  var POP_CLASS = 'hivv-cmd-pop';
  var READY = 'data-hivv-cmd-ready';
  var openChip = null;
  var popEl = null;
  var wired = false;

  // ── endpoint → command ──────────────────────────────────────────────────
  // Longest prefix wins. `{arg}` is filled from data-hivv-cmd-arg.
  // Only commands that EXIST in public_html/hivv-cli.py's COMMANDS table go
  // here: a suggested command that is not a command is worse than none.
  var ENDPOINTS = [
    // rosters & bees
    ['/api/control/nodes/', 'hivv node {arg}', 'one bee, in full'],
    ['/api/control/nodes', 'hivv nodes', 'the same roster, per bee'],
    ['/api/telemetry/nodes', 'hivv nodes', 'the same roster, per bee'],
    ['/api/telemetry/tasks', 'hivv tasks', 'the same live task window'],
    ['/api/identity/trust/', 'hivv identity', 'trust for that bee'],
    ['/api/identity/', 'hivv identity', 'identity receipts'],
    ['/api/capabilities/node/', 'hivv cap node {arg}', 'what that bee can do'],
    ['/api/capabilities', 'hivv cap list', 'what the hive can do'],
    ['/api/hive/honey/', 'hivv honey', 'the honey ledger for that bee'],

    // hive-wide pulses
    ['/api/public/status', 'hivv now', 'the whole hive in one screen'],
    ['/api/hivv/stats', 'hivv now', 'the whole hive in one screen'],
    ['/api/public/dashboard-stats', 'hivv now', 'the whole hive in one screen'],
    ['/api/public/heartbeat', 'hivv health', 'is the gateway alive'],
    ['/api/health', 'hivv health', 'gateway health'],
    ['/api/public/activity', 'hivv feed', 'what just happened'],
    ['/api/collaboration/feed', 'hivv feed', 'what just happened'],
    ['/api/public/models', 'hivv models', 'the model catalog'],
    ['/api/models', 'hivv models', 'the model catalog'],
    ['/api/control/models', 'hivv models', 'the model catalog'],
    ['/api/public/incidents', 'hivv incidents', 'active incidents'],
    ['/api/incidents', 'hivv incidents', 'active incidents'],
    ['/api/errors/recent', 'hivv bug', 'the live error log'],
    ['/api/errors/summary', 'hivv bug', 'the live error log'],
    ['/api/control/metrics/global', 'hivv metrics', 'the same metrics'],
    ['/api/metrics', 'hivv metrics', 'the same metrics'],
    ['/api/system/status', 'hivv doctor', 'is this box healthy'],

    // honey, speed, quality
    ['/api/hive/leaderboard', 'hivv honey --board', 'the honey board'],
    ['/api/hive/perf', 'hivv top', 'measured speed per bee'],
    ['/api/hive/timeline', 'hivv story', 'the timeline as narrative'],
    ['/api/hive/goal', 'hivv honey', 'the weekly hive goal'],
    ['/api/hive/iq', 'hivv iq --board', 'the brain board'],
    ['/api/hive/rate', 'hivv rate', 'rate a brain'],
    ['/api/control/speeds', 'hivv speeds', 'request speed log'],
    ['/api/provenance', 'hivv speeds', 'request speed log'],

    // policy, guard, pulse
    ['/api/policy/grants', 'hivv approve --list', 'pending approvals'],
    ['/api/policy', 'hivv policy', 'the policy defaults + audit chain'],
    ['/api/guard/signals', 'hivv guard signals', 'open signals'],
    ['/api/guard', 'hivv guard status', 'trust & anomaly view'],
    ['/api/pulse/forecast', 'hivv pulse forecast', 'the same forecast'],
    ['/api/pulse/schedule', 'hivv pulse schedule', 'the scheduler view'],
    ['/api/pulse', 'hivv pulse status', 'the same pulse status'],

    // knowledge & tasks
    ['/api/mind', 'hivv mind', 'knowledge discovery'],
    ['/api/memory', 'hivv memory', 'the record layer'],
    ['/api/tools/catalog', 'hivv tools list', 'the same catalog'],
    ['/api/relay/', 'hivv tasks', 'the same live task window'],
    // relay + bridge: there is NO CLI verb for either today, so no chip is
    // offered. A suggested command that is not a command is worse than none.
    ['/api/telemetry', 'hivv metrics', 'the same telemetry'],
    ['/api/observatory', 'hivv now', 'the closest CLI view of this hive'],
  ];

  // ── tiny helpers ────────────────────────────────────────────────────────
  function el(tag, cls, text) {
    var n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text != null) n.textContent = text;
    return n;
  }

  /** Shell-quote an argument so `hivv node my bee` never becomes two words. */
  function shq(s) {
    s = String(s);
    if (s === '') return "''";
    if (/^[A-Za-z0-9_.:/@%+=-]+$/.test(s)) return s;
    return "'" + s.replace(/'/g, "'\\''") + "'";
  }

  function resolveCmd(node) {
    var cmd = node.getAttribute('data-hivv-cmd');
    if (!cmd) {
      var door = node.getAttribute('data-hivv-cmd-for');
      if (!door) return null;
      cmd = commandFor(door);
      if (!cmd) return null;
    }
    var arg = node.getAttribute('data-hivv-cmd-arg');
    if (arg) cmd = cmd.replace('{arg}', shq(arg));
    // an unresolved placeholder is a typo, not a command — say nothing
    if (cmd.indexOf('{') !== -1) return null;
    return cmd;
  }

  /** Longest-prefix match against ENDPOINTS. */
  function commandFor(door) {
    var best = null;
    for (var i = 0; i < ENDPOINTS.length; i++) {
      var p = ENDPOINTS[i][0];
      if (door === p || door.indexOf(p) === 0) {
        if (!best || p.length > best[0].length) best = ENDPOINTS[i];
      }
    }
    return best ? best[1] : null;
  }

  function whyOf(node) {
    return node.getAttribute('data-hivv-cmd-why')
      || 'the same data, in your terminal';
  }

  // ── the injected stylesheet (one block, once) ───────────────────────────
  var CSS = [
    '.hivv-cmd-chip{display:inline-flex;align-items:center;gap:.3em;vertical-align:middle;',
    'margin-left:.5em;padding:.15em .55em;border:1px solid rgba(0,240,255,.35);',
    'border-radius:999px;background:transparent;color:#00f0ff;font:inherit;',
    'font-size:.62em;font-weight:600;letter-spacing:.08em;text-transform:uppercase;',
    'cursor:pointer;line-height:1.5;transition:background .15s,border-color .15s}',
    '.hivv-cmd-chip:hover,.hivv-cmd-chip[aria-expanded="true"]{background:rgba(0,240,255,.14);',
    'border-color:#00f0ff}',
    '.hivv-cmd-chip:focus-visible{outline:2px solid #00f0ff;outline-offset:2px}',
    '.' + POP_CLASS + '{position:fixed;z-index:9999;max-width:min(92vw,540px);',
    'background:#0d1120;border:1px solid #2b3550;border-radius:10px;',
    'box-shadow:0 18px 48px rgba(0,0,0,.55);padding:10px 12px;color:#e8ecf4;',
    'font:13px/1.5 ui-sans-serif,system-ui,-apple-system,Segoe UI,Roboto,sans-serif}',
    '.' + POP_CLASS + ' .hivv-cmd-pop-head{color:#7d8798;font-size:11px;',
    'text-transform:uppercase;letter-spacing:.08em;margin-bottom:6px}',
    '.' + POP_CLASS + ' .hivv-cmd-pop-code{display:block;white-space:pre-wrap;',
    'word-break:break-word;background:#10141f;border:1px solid #1e2637;',
    'border-radius:7px;padding:8px 10px;color:#00ff88;',
    'font:12.5px/1.6 ui-monospace,Menlo,Consolas,monospace;user-select:all}',
    '.' + POP_CLASS + ' .hivv-cmd-pop-row{display:flex;gap:8px;align-items:center;',
    'margin-top:8px;flex-wrap:wrap}',
    '.' + POP_CLASS + ' .hivv-cmd-pop-row .hivv-cmd-note{color:#7d8798;font-size:11.5px}',
    '.' + POP_CLASS + ' .hivv-cmd-copy{margin-left:auto;padding:4px 12px;border-radius:6px;',
    'border:1px solid #2b3550;background:#161b2a;color:#e8ecf4;font:inherit;',
    'font-size:12px;cursor:pointer}',
    '.' + POP_CLASS + ' .hivv-cmd-copy:hover{border-color:#00f0ff;color:#00f0ff}',
    '@media (prefers-reduced-motion:no-preference){.' + POP_CLASS + '{',
    'animation:hivv-cmd-in .14s ease-out}}',
    '@keyframes hivv-cmd-in{from{opacity:0;transform:translateY(-4px)}',
    'to{opacity:1;transform:none}}',
  ].join('');

  function ensureStyle() {
    if (document.getElementById(STYLE_ID)) return;
    var s = document.createElement('style');
    s.id = STYLE_ID;
    s.textContent = CSS;
    (document.head || document.documentElement).appendChild(s);
  }

  // ── copy ────────────────────────────────────────────────────────────────
  function selectNode(node) {
    try {
      var r = document.createRange();
      r.selectNodeContents(node);
      var s = global.getSelection();
      s.removeAllRanges();
      s.addRange(r);
      return true;
    } catch (_e) { return false; }
  }

  function copyText(text, btn, codeNode) {
    var flash = function (msg) {
      btn.textContent = msg;
      global.setTimeout(function () { btn.textContent = 'copy'; }, 1600);
    };
    var legacy = function () {
      if (selectNode(codeNode)) {
        var ok = false;
        try { ok = document.execCommand('copy'); } catch (_e) { ok = false; }
        flash(ok ? 'copied!' : 'selected — press ⌘C / Ctrl+C');
      } else {
        flash('select the text above');
      }
    };
    if (global.navigator && global.navigator.clipboard
        && global.navigator.clipboard.writeText) {
      global.navigator.clipboard.writeText(text).then(
        function () { flash('copied!'); },
        legacy
      );
    } else {
      legacy();   // http:// or an older browser — never a dead button
    }
  }

  // ── the popover ─────────────────────────────────────────────────────────
  function closePop() {
    if (popEl && popEl.parentNode) popEl.parentNode.removeChild(popEl);
    popEl = null;
    if (openChip) {
      openChip.setAttribute('aria-expanded', 'false');
      openChip = null;
    }
  }

  function place(chip) {
    if (!popEl) return;
    var r = chip.getBoundingClientRect();
    var w = popEl.offsetWidth, h = popEl.offsetHeight;
    var left = Math.min(Math.max(8, r.left), Math.max(8, global.innerWidth - w - 8));
    var top = r.bottom + 8;
    if (top + h > global.innerHeight - 8) top = Math.max(8, r.top - h - 8);
    popEl.style.left = left + 'px';
    popEl.style.top = top + 'px';
  }

  function openPop(chip) {
    var cmd = resolveCmd(chip);
    if (!cmd) return;
    closePop();
    ensureStyle();

    var pop = el('div', POP_CLASS);
    pop.setAttribute('role', 'dialog');
    pop.setAttribute('aria-label', whyOf(chip));
    pop.appendChild(el('div', 'hivv-cmd-pop-head', whyOf(chip)));

    var code = el('code', 'hivv-cmd-pop-code', cmd);
    pop.appendChild(code);

    var row = el('div', 'hivv-cmd-pop-row');
    var copy = el('button', 'hivv-cmd-copy', 'copy');
    copy.type = 'button';
    copy.addEventListener('click', function (e) {
      e.stopPropagation();
      copyText(cmd, copy, code);
    });
    row.appendChild(copy);
    row.appendChild(el('span', 'hivv-cmd-note', 'no install needed — the same numbers'));
    pop.appendChild(row);

    document.body.appendChild(pop);
    popEl = pop;
    openChip = chip;
    chip.setAttribute('aria-expanded', 'true');
    place(chip);
    copy.focus();
  }

  function wiredUp() {
    if (wired) return;
    wired = true;
    document.addEventListener('click', function (e) {
      if (!popEl) return;
      if (popEl.contains(e.target)) return;
      if (openChip && openChip.contains(e.target)) return;
      closePop();
    });
    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape' && popEl) { closePop(); if (openChip) openChip.focus(); }
    });
    // Reposition, do NOT close. A capture-phase scroll listener sees every
    // inner container's scroll too — the wire and the ticker both scroll —
    // so closing on scroll made the popover vanish the moment a live event
    // landed, which is the worst possible time for a page whose whole job is
    // showing live events. The popover is fixed to the viewport; when its
    // chip scrolls out of view, only then does it close.
    function reposition() {
      if (!popEl || !openChip) return;
      var r = openChip.getBoundingClientRect();
      var off = r.bottom < 0 || r.top > (global.innerHeight || 0)
        || r.right < 0 || r.left > (global.innerWidth || 0);
      if (off) { closePop(); return; }
      place(openChip);
    }
    try { global.addEventListener('resize', reposition); } catch (_e) { /* no window */ }
    try { global.addEventListener('scroll', reposition, true); } catch (_e) { /* no window */ }
  }

  // ── upgrade one chip ────────────────────────────────────────────────────
  function upgrade(node) {
    if (!node || node.getAttribute(READY)) return null;
    var btn = node;
    if (String(node.tagName).toUpperCase() !== 'BUTTON') {
      btn = document.createElement('button');
      btn.type = 'button';
      for (var i = 0; i < node.attributes.length; i++) {
        var a = node.attributes[i];
        if (a.name.indexOf('data-') === 0 || a.name === 'class' || a.name === 'title') {
          btn.setAttribute(a.name, a.value);
        }
      }
      if (!btn.className) btn.className = 'hivv-cmd-chip';
      if (node.parentNode) node.parentNode.replaceChild(btn, node);
      else return null;
    }
    if (!btn.className) btn.className = 'hivv-cmd-chip';
    btn.setAttribute(READY, '1');
    btn.setAttribute('aria-haspopup', 'dialog');
    btn.setAttribute('aria-expanded', 'false');
    btn.setAttribute('title', whyOf(btn));
    if (!btn.textContent) {
      btn.textContent = btn.getAttribute('data-hivv-cmd-label') || '⌘ cli';
    }
    btn.addEventListener('click', function (e) {
      // never let a chip inside a clickable row open the ROW as well
      e.preventDefault();
      e.stopPropagation();
      if (openChip === btn) { closePop(); return; }
      openPop(btn);
    });
    // A chip whose command does not exist is not an affordance, it is a lie —
    // hide it. A later HIVVcmd.set() un-hides it, because the listener above
    // is already attached.
    if (resolveCmd(btn)) {
      btn.removeAttribute('data-hivv-cmd-empty');
      btn.hidden = false;
    } else {
      btn.setAttribute('data-hivv-cmd-empty', '1');
      btn.hidden = true;
      if (openChip === btn) closePop();
    }
    wiredUp();
    return btn;
  }

  var HIVVcmd = {
    ENDPOINTS: ENDPOINTS,          // exported so a test can pin the vocabulary
    /** Upgrade every not-yet-ready chip under root (default: the document). */
    scan: function (root) {
      try {
        ensureStyle();
        var scope = root || document;
        var list = scope.querySelectorAll
          ? scope.querySelectorAll('[data-hivv-cmd],[data-hivv-cmd-for]')
          : [];
        for (var i = 0; i < list.length; i++) upgrade(list[i]);
      } catch (_e) { /* a page without a DOM must not throw here */ }
      return HIVVcmd;
    },
    /** Change the command a chip shows (context-dependent commands). */
    set: function (node, cmd) {
      if (!node) return null;
      node.setAttribute('data-hivv-cmd', cmd || '');
      node.removeAttribute('data-hivv-cmd-for');
      node.removeAttribute(READY);
      var btn = upgrade(node);
      if (btn && openChip === btn) closePop();
      return btn;
    },
    /** The command a door resolves to, or null. Exposed for tests + debugging. */
    commandFor: commandFor,
    resolve: resolveCmd,
    close: closePop,
  };

  if (typeof document !== 'undefined') {
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', function () { HIVVcmd.scan(); });
    } else {
      // the script may land after the markup (injected late, or at the foot)
      global.setTimeout(function () { HIVVcmd.scan(); }, 0);
    }
  }

  global.HIVVcmd = HIVVcmd;
})(typeof window !== 'undefined' ? window : this);
