/**
 * HIVV Particles — live network connections with moving particles.
 * ---------------------------------------------------------------------------
 * A drifting field of nodes, faint links between near neighbours, and
 * PACKETS that travel the links (requests flowing through the hive — the
 * link brightens while a packet rides it, then settles back).
 *
 * ADDITIVE by law: this is atmosphere, never information. It measures
 * nothing, claims nothing, and must never be the only place anything is
 * shown. pointer-events:none, so it can never eat a click.
 *
 * OPT IN (any container with position:relative + overflow:hidden):
 *   <section data-hivv-particles> … </section>
 *   <script src="/js/hivv-particles.js"></script>
 *
 * LAWS
 *   · prefers-reduced-motion → ONE static frame, no loop, no packets.
 *   · the loop pauses when the tab hides and when the canvas scrolls off.
 *   · density scales with area (capped) — a small box gets a small sky.
 */
(function () {
  'use strict';

  var EDGE_DIST = 130;        // px — neighbours link below this
  var MAX_NODES = 60;
  var MIN_NODES = 16;
  var PER_AREA = 16000;       // px² per node

  function reducedMotion() {
    try {
      return !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
    } catch (_e) { return false; }
  }

  function mount(host) {
    if (!host || host._hivvParticles) return;
    host._hivvParticles = true;

    var canvas = document.createElement('canvas');
    canvas.setAttribute('aria-hidden', 'true');
    canvas.style.cssText = 'position:absolute;inset:0;width:100%;height:100%;'
      + 'pointer-events:none;opacity:.5;';
    host.appendChild(canvas);
    var ctx = canvas.getContext('2d');
    if (!ctx) return;

    var w = 0, h = 0, nodes = [], packets = [], raf = null, alive = true;
    var spawnTimer = null;

    function build() {
      var rect = host.getBoundingClientRect();
      w = Math.max(1, Math.round(rect.width));
      h = Math.max(1, Math.round(rect.height));
      canvas.width = w;
      canvas.height = h;
      var count = Math.max(MIN_NODES, Math.min(MAX_NODES, Math.round((w * h) / PER_AREA)));
      nodes = [];
      for (var i = 0; i < count; i++) {
        nodes.push({
          x: Math.random() * w,
          y: Math.random() * h,
          vx: (Math.random() - 0.5) * 0.36,
          vy: (Math.random() - 0.5) * 0.36,
        });
      }
      packets = [];
    }

    function draw(glowIndex) {
      ctx.clearRect(0, 0, w, h);
      // links
      for (var i = 0; i < nodes.length; i++) {
        for (var j = i + 1; j < nodes.length; j++) {
          var dx = nodes[i].x - nodes[j].x;
          var dy = nodes[i].y - nodes[j].y;
          var d = Math.sqrt(dx * dx + dy * dy);
          if (d > EDGE_DIST) continue;
          var a = (1 - d / EDGE_DIST) * 0.16;
          ctx.strokeStyle = 'rgba(0,240,255,' + a.toFixed(3) + ')';
          ctx.lineWidth = 1;
          ctx.beginPath();
          ctx.moveTo(nodes[i].x, nodes[i].y);
          ctx.lineTo(nodes[j].x, nodes[j].y);
          ctx.stroke();
        }
      }
      // nodes
      for (var k = 0; k < nodes.length; k++) {
        ctx.fillStyle = 'rgba(139,150,171,.85)';
        ctx.beginPath();
        ctx.arc(nodes[k].x, nodes[k].y, 1.7, 0, Math.PI * 2);
        ctx.fill();
      }
      // packets — the requests in flight
      for (var p = 0; p < packets.length; p++) {
        var pk = packets[p];
        var ax = nodes[pk.a], bx = nodes[pk.b];
        if (!ax || !bx) continue;
        var x = ax.x + (bx.x - ax.x) * pk.t;
        var y = ax.y + (bx.y - ax.y) * pk.t;
        ctx.strokeStyle = 'rgba(0,255,136,.55)';
        ctx.lineWidth = 1.4;
        ctx.beginPath();
        ctx.moveTo(ax.x, ax.y);
        ctx.lineTo(x, y);
        ctx.stroke();
        ctx.fillStyle = '#00ff88';
        ctx.beginPath();
        ctx.arc(x, y, 2.2, 0, Math.PI * 2);
        ctx.fill();
      }
      void glowIndex;
    }

    function step() {
      if (!alive) return;
      for (var i = 0; i < nodes.length; i++) {
        var n = nodes[i];
        n.x += n.vx;
        n.y += n.vy;
        if (n.x < 0 || n.x > w) n.vx *= -1;
        if (n.y < 0 || n.y > h) n.vy *= -1;
      }
      for (var p = packets.length - 1; p >= 0; p--) {
        packets[p].t += 0.012;
        if (packets[p].t >= 1) packets.splice(p, 1);
      }
      draw();
      raf = window.requestAnimationFrame(step);
    }

    function spawn() {
      if (nodes.length < 2) return;
      var a = Math.floor(Math.random() * nodes.length);
      var b = Math.floor(Math.random() * nodes.length);
      if (a === b) b = (b + 1) % nodes.length;
      packets.push({ a: a, b: b, t: 0 });
      if (packets.length > 8) packets.shift();
    }

    function start() {
      if (raf || !alive) return;
      if (reducedMotion()) { draw(); return; }   // one static frame, forever
      raf = window.requestAnimationFrame(step);
      spawnTimer = window.setInterval(spawn, 750);
      spawn();
    }
    function stop() {
      if (raf) { window.cancelAnimationFrame(raf); raf = null; }
      if (spawnTimer) { window.clearInterval(spawnTimer); spawnTimer = null; }
    }

    build();
    draw();
    start();

    document.addEventListener('visibilitychange', function () {
      if (document.hidden) stop(); else start();
    });
    if (window.ResizeObserver) {
      try {
        new ResizeObserver(function () { build(); draw(); }).observe(host);
      } catch (_e) { /* older browser: one size is fine */ }
    }
    if (window.IntersectionObserver) {
      try {
        new IntersectionObserver(function (entries) {
          var vis = entries[0] && entries[0].isIntersecting;
          if (vis) start(); else stop();
        }).observe(host);
      } catch (_e) { /* keep running */ }
    }
  }

  function boot() {
    var hosts = document.querySelectorAll('[data-hivv-particles]');
    for (var i = 0; i < hosts.length; i++) mount(hosts[i]);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot);
  } else {
    boot();
  }
})();
