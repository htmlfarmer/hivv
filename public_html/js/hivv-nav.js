/**
 * HIVV // COMMAND — the ONE navigation bar for the whole site.
 * ---------------------------------------------------------------------------
 * WHY THIS FILE EXISTS
 * Every page used to carry its OWN hand-written nav, and every one of them
 * listed a DIFFERENT subset of the site. nodes.html linked to /hivv.html
 * (a page that does not exist). status.html linked to /api.html while every
 * other page linked to /docs. The map had no Home link. The "some pages are
 * missing" feeling was not a feeling: it was forty different navs.
 *
 * THE FIX
 * One component, one inventory, every page. It:
 *   · drives the primary row from NINE SECTIONS (the COMMAND shell):
 *       WORLD · LIVE · MODELS · PROVIDERS · COMPUTE · NETWORK ·
 *       ANALYTICS · OBSERVATORY · CONTROL   (+ Chat, pinned)
 *   · lists EVERY page in the site, grouped under those sections
 *     (plus Build & Docs and The Project, the pages that are about
 *     the project itself rather than operating the network)
 *   · marks the page you are on (the old navs mostly guessed)
 *   · filters the list as you type
 *   · carries the live bee pill (real numbers, from /api/hivv/stats)
 *   · carries the identity: HIVV // COMMAND —
 *     the living interface to distributed intelligence
 *   · works the same on all 50+ pages
 *
 * THE THEME lives here too (scoped to .hivv-nav / .hivv-nav-panel, so it
 * cannot fight a page's own styles): dark laboratory navy, translucent
 * charcoal panels, electric green primary, cyan secondary, violet for the
 * project layer, amber status, silver unknown — plus a reduced-motion guard.
 *
 * USAGE
 *   <script src="/js/hivv-nav.js"></script>
 * or, to render only the link row inside an existing header:
 *   <div data-hivv-nav="links"></div>
 */
(function () {
  'use strict';

  // ── THE NINE SECTIONS ────────────────────────────────────────────────────
  // The COMMAND shell. Each section is a door to the best hub page we have
  // for it TODAY; as real section hubs land (model cards, provider console,
  // compute wall…) the href simply moves there. The primary row renders
  // these, in this order.
  var SECTIONS = [
    { href: '/map/',                icon: '🌍', label: 'WORLD',      desc: 'global HIVV network and participating homes' },
    { href: '/live/',               icon: '⚡', label: 'LIVE',        desc: 'real-time activity, requests, events and routing' },
    { href: '/models/',             icon: '🧠', label: 'MODELS',      desc: 'model discovery, comparison and inspection' },
    { href: '/aihub.html',          icon: '🔌', label: 'PROVIDERS',   desc: 'provider connections, credentials and health' },
    { href: '/system.html',         icon: '🖥️', label: 'COMPUTE',     desc: 'computers, GPUs, memory and available capacity' },
    { href: '/nodes.html',          icon: '🕸', label: 'NETWORK',     desc: 'nodes, connections, topology and communication' },
    { href: '/command-center.html', icon: '📊', label: 'ANALYTICS',   desc: 'performance, usage, cost and historical trends' },
    { href: '/observatory/',        icon: '🔭', label: 'OBSERVATORY', desc: 'system health, predictions, recommendations' },
    { href: '/control.html',        icon: '⚙️', label: 'CONTROL',     desc: 'routing configuration, permissions and administration' },
  ];

  // The one action that earns a permanent place beside the sections:
  // talking to the hive. Everything else lives in the panel.
  var PINNED = [
    { href: '/chat/', icon: '🗣️', label: 'Chat' },
  ];

  // ── THE INVENTORY ────────────────────────────────────────────────────────
  // Every page the site serves, grouped under its section. The redirect
  // stubs (watch.html -> /live/, account.html -> /bee, hivv-page.html ->
  // /hivv-dashboard.html) are NOT listed: their target is listed instead,
  // so the menu never sends you to a page that immediately bounces.
  var GROUPS = [
    {
      title: '🌍 WORLD',
      note: 'global HIVV network and participating homes',
      items: [
        { href: '/map/',        icon: '🗺️', label: 'Map',        desc: 'every bee, every connection, on one map' },
        { href: '/bridge.html', icon: '🌉',      label: 'Bridge',     desc: 'hive-to-hive, the simple explanation' },
        { href: '/connect.html',icon: '🔗',      label: 'Connect',    desc: 'join your hive to the network' },
        { href: '/party/',      icon: '🎉',      label: 'Party',      desc: 'the offline party — for when the network is not' },
        { href: '/yalla/',      icon: '🐾',      label: 'Yalla',      desc: 'the sighting protocol' },
        { href: '/wish/',       icon: '🌟',      label: 'Wish',       desc: 'the hive keeps no money' },
        { href: '/dreams/',     icon: '🌌',      label: 'Dreams',     desc: 'big wild ideas — impossible is welcome' },
      ],
    },
    {
      title: '⚡ LIVE',
      note: 'real-time activity, requests, events and routing',
      items: [
        { href: '/live/',       icon: '📡',      label: 'Live',       desc: 'the hive doing things, this second' },
        { href: '/logs/',       icon: '📜',      label: 'Logs',       desc: 'the traffic, in the open' },
        { href: '/bugs/',       icon: '🐛',      label: 'Bugs',       desc: 'the open issues, and the bridge failures' },
        { href: '/leaderboard/', icon: '🏆',     label: 'Leaderboard', desc: 'the hive\'s best AIs, ranked nine ways — with the evidence' },
        { href: '/wall.html',    icon: '🖼️',     label: 'Wall',        desc: 'every bee\'s share card, one grid — consent, not scraping' },
        { href: '/chat/',       icon: '🗣️', label: 'Chat',        desc: 'talk to the hive' },
        { href: '/music.html',  icon: '🎵',      label: 'Music',      desc: 'the music tests' },
      ],
    },
    {
      title: '🧠 MODELS',
      note: 'model discovery, comparison and inspection',
      items: [
        { href: '/models/', icon: '🧠', label: 'Models', desc: 'every model the hive knows — measured speed, real cost, the fitness score, side-by-side' },
        { href: '/free-pools/', icon: '🆓', label: 'Free pools', desc: 'fourteen free AI providers — what each gives you, and the one command that adds it' },
      ],
    },
    {
      title: '🔌 PROVIDERS',
      note: 'provider connections, credentials and health',
      items: [
        { href: '/aihub.html',         icon: '🧠',      label: 'AI Hub',      desc: 'point the gateway at your own endpoints' },
        { href: '/dashboard.html',     icon: '👤',      label: 'My Account',  desc: 'keys, quota and usage' },
        { href: '/donate.html',        icon: '🎁',      label: 'Donate',       desc: 'a key, if you want to give one' },
      ],
    },
    {
      title: '🖥️ COMPUTE',
      note: 'computers, GPUs, memory and available capacity',
      items: [
        { href: '/system.html', icon: '🖥️', label: 'System', desc: 'the box itself: cpu, gpu, memory' },
        { href: '/account',     icon: '🐝',      label: 'My Bee', desc: 'your machine, registered' },
      ],
    },
    {
      title: '🕸 NETWORK',
      note: 'nodes, connections, topology and communication',
      items: [
        { href: '/nodes.html',  icon: '🐝',      label: 'Nodes',      desc: 'the registered bees and their hardware' },
        { href: '/track/',      icon: '🛰️',      label: 'Track',      desc: 'every bee, what it is doing right now — one click for the whole story' },
      ],
    },
    {
      title: '📊 ANALYTICS',
      note: 'performance, usage, cost and historical trends',
      items: [
        { href: '/command-center.html', icon: '🧭',      label: 'Command Center', desc: 'network intelligence, live' },
        { href: '/viz/',                icon: '📈',      label: 'Gallery',        desc: 'fifteen live charts — every number measured, every source named' },
        { href: '/database.html',       icon: '🗂️', label: 'Database',       desc: 'the public tables, in the open' },
      ],
    },
    {
      title: '🔭 OBSERVATORY',
      note: 'system health, predictions, recommendations',
      items: [
        { href: '/observatory/', icon: '🔭', label: 'Observatory', desc: 'see · understand · predict · improve · control — the whole hive, measured' },
        { href: '/status',       icon: '🩺', label: 'Status',      desc: 'the gateway, live' },
      ],
    },
    {
      title: '⚙️ CONTROL',
      note: 'routing configuration, permissions and administration',
      items: [
        { href: '/control.html',        icon: '🎛️', label: 'Control Panel', desc: 'the older control surface' },
        { href: '/panel.html',          icon: '📱',      label: 'Panel',         desc: 'the pocket-sized view' },
        { href: '/admin.html',          icon: '🔐',      label: 'Admin',         desc: 'the operator door' },
        { href: '/hivv-dashboard.html', icon: '⚖️', label: 'Control Center', desc: 'the agent mesh and its provenance' },
        { href: '/security/',           icon: '🛡️',      label: 'Security',      desc: 'living trust, logical AND spiritual' },
        { href: '/veil/',               icon: '🕶️', label: 'The Veil',      desc: 'the open hand and the closed door' },
        { href: '/proposals/',          icon: '📝',      label: 'Proposals',     desc: 'what the hive is asked to change, and the verdict on each' },
        { href: '/feedback/',           icon: '📥',      label: 'Feedback queue', desc: 'every report filed by a person or an AI — and whether the hive has read it' },
      ],
    },
    {
      title: '🔧 Build & Docs',
      note: 'use it, extend it',
      accent: 'cyan',
      items: [
        { href: '/companies/',          icon: '🔒',  label: 'Private Company', desc: '100% local, 100% private — run HIVV on your own hardware' },
        { href: '/cli.html',            icon: '🐝',  label: 'Install CLI', desc: 'one command, and your machine joins' },
        { href: '/docs',                icon: '📖', label: 'API Docs',    desc: 'the OpenAI-compatible surface' },
        { href: '/docs.html',           icon: '📑', label: 'Swagger',     desc: 'the interactive spec' },
        { href: '/hivv-agent-spec.html',icon: '🧐', label: 'Agent Spec',  desc: 'how to write an agent for this hive' },
      ],
    },
    {
      title: '🌱 The Project',
      note: 'who we are and what we promise',
      accent: 'violet',
      items: [
        { href: '/about.html',       icon: '💜',      label: 'About',        desc: 'and how to reach a human' },
        { href: '/team/',            icon: '👥',      label: 'Team',         desc: 'everyone trying to hack the hive' },
        { href: '/origin/',          icon: '🌍',      label: 'Origin',       desc: 'who built HIVV, and why' },
        { href: '/contributors.html',icon: '🙏',      label: 'Contributors', desc: 'the code, counted' },
        { href: '/style/',           icon: '✨',      label: 'Style',        desc: 'the personality court' },
        { href: '/legacy.html',      icon: '🕯️', label: 'Tonight',      desc: 'what we actually use' },
        { href: '/privacy.html',     icon: '🔒',      label: 'Privacy',      desc: 'what is kept, and what is not' },
        { href: '/terms.html',       icon: '📄',      label: 'Terms',        desc: 'the agreement' },
        { href: '/aup.html',         icon: '✍️', label: 'AUP',          desc: 'acceptable use' },
        { href: '/purpose.html',     icon: '🎯',      label: 'Purpose',      desc: 'does this help life on Earth?' },
        { href: '/statement.html',   icon: '🗒️', label: 'Statement',    desc: "the night's discoveries, in public" },
      ],
    },
  ];

  // ── CSS (scoped, so it cannot fight a page's own styles) ────────────────
  // The COMMAND palette: dark scientific laboratory + living network.
  // Tokens sit ON the nav roots (.hivv-nav / .hivv-nav-panel) — not :root —
  // so this file can never leak variables into a page's own cascade.
  var CSS = [
    '.hivv-nav,.hivv-nav-panel{',
    '--cmd-bg:rgba(5,7,14,.96);--cmd-panel:rgba(8,11,19,.97);--cmd-charcoal:rgba(255,255,255,.055);',
    '--cmd-line:rgba(255,255,255,.09);--cmd-txt:#e8ecf4;--cmd-dim:#8b96ab;--cmd-silver:#9aa4b6;',
    '--cmd-green:#00ff88;--cmd-cyan:#00f0ff;--cmd-violet:#a855f7;--cmd-amber:#ffb020;--cmd-red:#ff4d5e;}',
    '.hivv-nav{position:sticky;top:0;z-index:9000;display:flex;align-items:center;gap:12px;',
    'padding:10px 18px;background:var(--cmd-bg);backdrop-filter:blur(18px);',
    'border-bottom:1px solid var(--cmd-line);',
    'box-shadow:0 1px 0 rgba(0,255,136,.08),0 10px 30px rgba(0,0,0,.4);font-family:inherit;}',
    '.hivv-nav *{box-sizing:border-box;}',
    // brand — HIVV // COMMAND
    '.hivv-nav-brand{display:inline-flex;align-items:center;gap:8px;font-weight:800;',
    'color:var(--cmd-txt);text-decoration:none;font-size:.92rem;white-space:nowrap;}',
    '.hivv-nav-brand:hover{color:#fff;}',
    '.hivv-brand-text{letter-spacing:.04em;}',
    '.hivv-brand-text i{font-style:normal;color:var(--cmd-green);padding:0 3px;',
    'text-shadow:0 0 10px rgba(0,255,136,.55);}',
    '.hivv-brand-text b{font-weight:800;letter-spacing:.16em;}',
    // the section row
    '.hivv-nav-links{display:flex;align-items:center;gap:2px;flex:1;min-width:0;overflow-x:auto;',
    'scrollbar-width:none;}',
    '.hivv-nav-links::-webkit-scrollbar{display:none;}',
    '.hivv-nav-links>a{display:inline-flex;align-items:center;gap:6px;padding:7px 10px;',
    'border-radius:8px;font-size:.78rem;font-weight:700;letter-spacing:.05em;color:var(--cmd-dim);',
    'text-decoration:none;white-space:nowrap;',
    'transition:background .18s,color .18s,box-shadow .18s;}',
    '.hivv-nav-links>a:hover{color:#fff;background:var(--cmd-charcoal);}',
    '.hivv-nav-links>a.is-current{color:var(--cmd-green);background:rgba(0,255,136,.10);',
    'box-shadow:inset 0 0 0 1px rgba(0,255,136,.3),0 0 16px rgba(0,255,136,.16);}',
    '.hivv-nav-links>a.hivv-sec-action{color:var(--cmd-cyan);}',
    '.hivv-nav-links>a.hivv-sec-action:hover{background:rgba(0,240,255,.10);}',
    '.hivv-nav-links>a.hivv-sec-action.is-current{color:var(--cmd-cyan);background:rgba(0,240,255,.10);',
    'box-shadow:inset 0 0 0 1px rgba(0,240,255,.3),0 0 16px rgba(0,240,255,.14);}',
    '.hivv-nav-sep{flex:0 0 auto;width:1px;height:18px;margin:0 7px;background:var(--cmd-line);}',
    // tail — the live pill (a subtle global activity indicator) + the menu
    '.hivv-nav-tail{display:flex;align-items:center;gap:6px;flex:0 0 auto;}',
    '.hivv-nav-pill{display:inline-flex;align-items:center;gap:6px;color:#ffe9a8;font-weight:600;',
    'border:1px solid rgba(255,176,32,.35);border-radius:999px;padding:4px 12px;font-size:.8rem;',
    'background:rgba(255,176,32,.07);text-decoration:none;white-space:nowrap;}',
    '.hivv-nav-dot{display:inline-block;width:8px;height:8px;border-radius:50%;background:#9aa4b6;',
    'animation:hivvDotPulse 2.6s ease-in-out infinite;}',
    '@keyframes hivvDotPulse{0%,100%{opacity:1;transform:scale(1);}',
    '50%{opacity:.4;transform:scale(.78);}}',
    '.hivv-nav-toggle{display:inline-flex;align-items:center;gap:6px;padding:7px 12px;border-radius:8px;',
    'font-size:.8rem;font-weight:700;color:var(--cmd-cyan);background:rgba(0,240,255,.10);',
    'border:1px solid rgba(0,240,255,.28);cursor:pointer;white-space:nowrap;font-family:inherit;',
    'transition:background .18s,box-shadow .18s;}',
    '.hivv-nav-toggle:hover,.hivv-nav-toggle[aria-expanded="true"]{background:rgba(0,240,255,.20);',
    'box-shadow:0 0 14px rgba(0,240,255,.22);}',
    '.hivv-nav-toggle:focus-visible{outline:2px solid var(--cmd-cyan);outline-offset:2px;}',
    // the panel — translucent charcoal over the page
    '.hivv-nav-panel{position:fixed;inset:0;z-index:8999;background:var(--cmd-panel);',
    'backdrop-filter:blur(14px);overflow-y:auto;padding:0 18px 60px;',
    'animation:hivvPanelIn .22s cubic-bezier(.2,.7,.3,1);}',
    '@keyframes hivvPanelIn{from{opacity:0;transform:translateY(-8px);}',
    'to{opacity:1;transform:none;}}',
    '.hivv-nav-panel[hidden]{display:none;}',
    '.hivv-nav-panel-head{position:sticky;top:0;z-index:2;display:flex;gap:12px;align-items:center;',
    'padding:16px 0 14px;background:linear-gradient(rgba(8,11,19,.98) 78%,rgba(8,11,19,0));}',
    '.hivv-nav-search{flex:1;max-width:520px;padding:11px 14px;border-radius:10px;font-size:.9rem;',
    'background:var(--cmd-charcoal);border:1px solid rgba(255,255,255,.14);color:var(--cmd-txt);',
    'font-family:inherit;transition:border-color .18s,box-shadow .18s;}',
    '.hivv-nav-search:focus{outline:none;border-color:var(--cmd-green);',
    'box-shadow:0 0 0 3px rgba(0,255,136,.14);}',
    '.hivv-nav-count{color:var(--cmd-silver);font-size:.8rem;white-space:nowrap;}',
    '.hivv-nav-close{padding:9px 14px;border-radius:10px;font-size:.85rem;font-weight:700;cursor:pointer;',
    'background:rgba(255,255,255,.06);border:1px solid rgba(255,255,255,.14);color:var(--cmd-txt);',
    'font-family:inherit;}',
    '.hivv-nav-close:hover{background:rgba(255,255,255,.12);}',
    // the identity line
    '.hivv-nav-tagline{max-width:1400px;margin:20px auto 0;font-size:.8rem;color:var(--cmd-dim);',
    'letter-spacing:.02em;}',
    '.hivv-nav-tagline .cmd-mark{font-weight:800;letter-spacing:.1em;color:var(--cmd-txt);}',
    // the groups
    '.hivv-nav-groups{display:grid;grid-template-columns:repeat(auto-fit,minmax(270px,1fr));',
    'gap:26px;max-width:1400px;margin:14px auto 0;}',
    '.hivv-nav-group h3{margin:0 0 4px;font-size:.78rem;letter-spacing:.1em;text-transform:uppercase;',
    'color:var(--cmd-green);}',
    '.hivv-nav-group.is-cyan h3{color:var(--cmd-cyan);}',
    '.hivv-nav-group.is-violet h3{color:var(--cmd-violet);}',
    '.hivv-nav-group .hivv-nav-note{margin:0 0 12px;font-size:.74rem;color:#6b7688;}',
    '.hivv-nav-group ul{list-style:none;margin:0;padding:0;display:flex;flex-direction:column;gap:2px;}',
    '.hivv-nav-group a{display:flex;gap:10px;align-items:baseline;padding:8px 10px;border-radius:9px;',
    'text-decoration:none;color:#c9d1de;border:1px solid transparent;',
    'transition:background .18s,border-color .18s,color .18s,box-shadow .18s;}',
    '.hivv-nav-group a:hover{background:var(--cmd-charcoal);border-color:rgba(255,255,255,.12);color:#fff;}',
    '.hivv-nav-group a.is-current{background:rgba(0,255,136,.12);border-color:rgba(0,255,136,.3);color:#fff;',
    'box-shadow:0 0 14px rgba(0,255,136,.12);}',
    '.hivv-nav-group .n{font-weight:700;font-size:.88rem;white-space:nowrap;}',
    '.hivv-nav-group .d{font-size:.74rem;color:#6b7688;}',
    '.hivv-nav-group a:hover .d{color:var(--cmd-dim);}',
    '.hivv-nav-empty{color:#6b7688;font-size:.86rem;padding:18px 4px;}',
    '@media (max-width:720px){',
    '.hivv-nav-pill .hivv-nav-word{display:none;}',
    '.hivv-nav-toggle-text{display:none;}',
    '.hivv-nav-toggle{padding:7px 10px;}',
    '.hivv-nav{padding:9px 12px;gap:9px;}',
    '.hivv-nav-brand .hivv-brand-text{display:none;}',   // keep the bee, drop the word
    '.hivv-nav-groups{grid-template-columns:1fr;gap:20px;}',
    '}',
    // The interface may be alive, but nobody is obliged to watch it move.
    '@media (prefers-reduced-motion: reduce){',
    '.hivv-nav,.hivv-nav-panel,.hivv-nav *{animation:none!important;transition:none!important;}',
    '}',
  ].join('');

  function esc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  // The page we are on, normalised so /nodes.html and /nodes both match.
  function currentPath() {
    var p = location.pathname.replace(/\/+$/, '');
    if (!p) p = '/';
    return p;
  }

  function isCurrent(href) {
    var here = currentPath();
    var target = String(href).split('#')[0].split('?')[0].replace(/\/+$/, '') || '/';
    if (target === here) return true;
    // /nodes and /nodes.html are the same page.
    var bare = here.replace(/\.html$/, '') || '/';
    var tBare = target.replace(/\.html$/, '') || '/';
    return bare === tBare;
  }

  function renderPrimaryLinks() {
    function link(l, extra) {
      var cls = [];
      if (isCurrent(l.href)) cls.push('is-current');
      if (extra) cls.push(extra);
      return '<a href="' + esc(l.href) + '"' + (cls.length ? ' class="' + cls.join(' ') + '"' : '')
        + ' title="' + esc(l.desc || l.label) + '">'
        + '<span aria-hidden="true">' + l.icon + '</span>'
        + '<span class="hivv-sec-label">' + esc(l.label) + '</span></a>';
    }
    return SECTIONS.map(function (l) { return link(l, ''); }).join('')
      + '<span class="hivv-nav-sep" aria-hidden="true"></span>'
      + PINNED.map(function (l) { return link(l, 'hivv-sec-action'); }).join('');
  }

  // The tail is PINNED: on a narrow screen the section row scrolls
  // sideways, but the live count and the "All pages" button must never
  // scroll out of reach. (They used to: on a phone the whole menu was
  // unreachable.)
  function renderTail() {
    var pill = '<a href="/nodes.html" class="hivv-nav-pill" data-hivv-pill title="bee status loading">'
      + '<span class="hivv-nav-dot" data-hivv-pill-dot></span>'
      + '<span class="hivv-nav-pill-text">🐝 <span data-hivv-pill-count>…</span><span class="hivv-nav-word"> online</span></span></a>';
    var toggle = '<button class="hivv-nav-toggle" type="button" aria-expanded="false" aria-controls="hivv-nav-panel">'
      + '<span aria-hidden="true">☰</span><span class="hivv-nav-toggle-text"> All pages</span></button>';
    return pill + toggle;
  }

  function renderPanel() {
    var groups = GROUPS.map(function (g) {
      var items = g.items.map(function (it) {
        return '<li><a href="' + esc(it.href) + '"' + (isCurrent(it.href) ? ' class="is-current"' : '') + '>'
          + '<span aria-hidden="true">' + it.icon + '</span>'
          + '<span><span class="n">' + esc(it.label) + '</span>'
          + '<br><span class="d">' + esc(it.desc) + '</span></span></a></li>';
      }).join('');
      return '<div class="hivv-nav-group' + (g.accent ? ' is-' + esc(g.accent) : '') + '" data-group="' + esc(g.title) + '">'
        + '<h3>' + esc(g.title) + '</h3>'
        + '<p class="hivv-nav-note">' + esc(g.note) + '</p>'
        + '<ul>' + items + '</ul></div>';
    }).join('');
    return '<div class="hivv-nav-panel-head">'
      + '<input class="hivv-nav-search" type="search" placeholder="Filter pages… (map, privacy, yalla, api…)" aria-label="Filter pages">'
      + '<span class="hivv-nav-count" aria-live="polite"></span>'
      + '<button class="hivv-nav-close" type="button">Close ×</button>'
      + '</div>'
      + '<p class="hivv-nav-tagline"><span class="cmd-mark">HIVV // COMMAND</span>'
      + ' · the living interface to distributed intelligence</p>'
      + '<div class="hivv-nav-groups">' + groups + '</div>';
  }

  function mount() {
    if (document.querySelector('.hivv-nav')) return;   // already there

    var host = document.querySelector('[data-hivv-nav]');
    var compact = host && host.getAttribute('data-hivv-nav') === 'links';

    if (!document.getElementById('hivv-nav-style')) {
      var st = document.createElement('style');
      st.id = 'hivv-nav-style';
      st.textContent = CSS;
      document.head.appendChild(st);
    }

    // The shared design system rides the same injection: one <link>, every
    // page on the same palette (css/command.css — additive tokens only).
    if (!document.querySelector('link[data-hivv-command]')) {
      var theme = document.createElement('link');
      theme.rel = 'stylesheet';
      theme.href = '/css/command.css';
      theme.setAttribute('data-hivv-command', '');
      document.head.appendChild(theme);
    }

    var bar = document.createElement('header');
    bar.className = 'hivv-nav';
    bar.innerHTML = (compact ? '' : '<a class="hivv-nav-brand" href="/"><span aria-hidden="true">🐝</span> '
      + '<span class="hivv-brand-text">HIVV<i>//</i><b>COMMAND</b></span></a>')
      + '<nav class="hivv-nav-links" aria-label="Primary">' + renderPrimaryLinks() + '</nav>'
      + '<div class="hivv-nav-tail">' + renderTail() + '</div>';

    var panel = document.createElement('div');
    panel.className = 'hivv-nav-panel';
    panel.id = 'hivv-nav-panel';
    panel.hidden = true;
    panel.innerHTML = renderPanel();

    if (host) {
      host.replaceWith(bar);
    } else if (document.body) {
      document.body.insertBefore(bar, document.body.firstChild);
    } else {
      document.addEventListener('DOMContentLoaded', mount);
      return;
    }
    document.body.appendChild(panel);

    // ── publish our height so full-height app pages can subtract it ──────
    // The nav sits in normal flow: any page that says `height: 100vh` with
    // `overflow: hidden` (chat, command-center, …) silently lost the bottom
    // ~52px of its layout — the chat input row hung half off-screen.
    // Pages opt in with `calc(100dvh - var(--hivv-nav-h, 0px))`; with no
    // nav (or if this script never runs) the var stays 0px and nothing changes.
    function publishNavHeight() {
      try {
        document.documentElement.style.setProperty(
          '--hivv-nav-h', Math.round(bar.getBoundingClientRect().height) + 'px');
      } catch (_e) { /* no layout yet — resize/observer will retry */ }
    }
    publishNavHeight();
    window.addEventListener('resize', publishNavHeight);
    if (window.ResizeObserver) {
      try { new ResizeObserver(publishNavHeight).observe(bar); } catch (_e) {}
    }

    // ── the toggle ────────────────────────────────────────────────────────
    var toggle = bar.querySelector('.hivv-nav-toggle');
    var close = panel.querySelector('.hivv-nav-close');
    var search = panel.querySelector('.hivv-nav-search');
    var count = panel.querySelector('.hivv-nav-count');

    function openPanel() {
      panel.hidden = false;
      toggle.setAttribute('aria-expanded', 'true');
      document.body.style.overflow = 'hidden';
      if (search) setTimeout(function () { search.focus(); }, 30);
    }
    function closePanel() {
      panel.hidden = true;
      toggle.setAttribute('aria-expanded', 'false');
      document.body.style.overflow = '';
    }
    toggle.addEventListener('click', function () {
      if (panel.hidden) openPanel(); else closePanel();
    });
    close.addEventListener('click', closePanel);
    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape' && !panel.hidden) { closePanel(); toggle.focus(); }
    });
    // A click on the backdrop closes it.
    panel.addEventListener('click', function (e) {
      if (e.target === panel) closePanel();
    });

    // ── the filter ────────────────────────────────────────────────────────
    if (search) {
      var total = GROUPS.reduce(function (n, g) { return n + g.items.length; }, 0);
      function applyFilter() {
        var q = search.value.trim().toLowerCase();
        var shown = 0;
        GROUPS.forEach(function (g) {
          var groupEl = panel.querySelector('[data-group="' + g.title.replace(/"/g, '\\"') + '"]');
          if (!groupEl) return;
          var hits = 0;
          g.items.forEach(function (it) {
            var a = groupEl.querySelector('a[href="' + it.href + '"]');
            if (!a) return;
            var hit = !q || (it.label + ' ' + it.desc + ' ' + it.href).toLowerCase().indexOf(q) !== -1;
            a.style.display = hit ? '' : 'none';
            if (hit) hits++;
          });
          shown += hits;
          groupEl.style.display = hits ? '' : 'none';
        });
        var empty = panel.querySelector('.hivv-nav-empty');
        if (shown === 0) {
          if (!empty) {
            empty = document.createElement('p');
            empty.className = 'hivv-nav-empty';
            empty.textContent = 'No page matches that.';
            panel.querySelector('.hivv-nav-groups').appendChild(empty);
          }
          empty.style.display = '';
        } else if (empty) {
          empty.style.display = 'none';
        }
        if (count) {
          count.textContent = q
            ? (shown + ' of ' + total + ' pages')
            : (total + ' pages');
        }
      }
      search.addEventListener('input', applyFilter);
      applyFilter();
    }

    // ── the live pill ─────────────────────────────────────────────────────
    // The pill carries REAL numbers from /api/hivv/stats. If the shared
    // binding is not on this page, load it.
    var pill = bar.querySelector('[data-hivv-pill]');
    if (pill && !window.HIVVLive) {
      var s = document.createElement('script');
      s.src = '/js/hivv-live.js';
      s.onload = function () { if (window.HIVVLive) window.HIVVLive.start({ intervalMs: 30000 }); };
      document.head.appendChild(s);
    } else if (pill && window.HIVVLive) {
      window.HIVVLive.start({ intervalMs: 30000 });
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', mount);
  } else {
    mount();
  }
})();
