/**
 * HIVV Stream — the ONE client for GET /api/live/stream (SSE).
 * ---------------------------------------------------------------------------
 * Incoming requests, routing decisions and results, as they happen — with
 * the connection manners a always-on feed needs:
 *
 *   · ONE EventSource per page, shared by every listener
 *   · exponential backoff when the hub is unreachable (1s → 30s cap)
 *   · the feed PAUSES when the tab is hidden and resumes when you return
 *     (a background tab must not hold a socket open forever)
 *   · events are public-safe fields only (server-side law, live-bus.js)
 *
 * Usage:
 *   <script src="/js/hivv-live-stream.js"></script>
 *   HIVVStream.on('routing', function (ev) { ... });   // 'request' | 'routing' | 'result' | 'thinking' | 'refresh' | 'security' | '*'
 *   HIVVStream.start();
 *
 * Without start(), on() still works — the first listener opens the feed.
 */
(function (global) {
  'use strict';

  // 'thinking' rides the same feed: a bee reasoning is an event like any
  // other, carrying metrics only (live-bus.js never ships the text).
  // 'security' is a REFUSAL as it happens — a frame nobody registered a
  // listener for is a frame the browser drops on the floor, so the wire would
  // have looked silent while the hub was refusing things all day.
  var KINDS = ['request', 'routing', 'result', 'thinking', 'refresh', 'security'];
  var listeners = {};        // kind -> [fn]   ('*' listens to everything)
  var es = null;
  var reconnectTimer = null;
  var backoffMs = 1000;
  var started = false;
  var seen = 0;              // total events delivered (introspection)

  function fire(kind, ev) {
    seen += 1;
    var list = listeners[kind];
    if (list) for (var i = 0; i < list.length; i++) safe(list[i], ev);
    var all = listeners['*'];
    if (all) for (var j = 0; j < all.length; j++) safe(all[j], ev);
  }
  function safe(fn, ev) {
    try { fn(ev); } catch (_e) { /* one bad listener must not kill the feed */ }
  }

  function open() {
    if (es || !started || typeof EventSource === 'undefined') return;
    if (typeof document !== 'undefined' && document.hidden) return; // paused
    try {
      es = new EventSource('/api/live/stream');
    } catch (_e) {
      schedule();
      return;
    }
    es.onopen = function () { backoffMs = 1000; };
    for (var k = 0; k < KINDS.length; k++) {
      (function (kind) {
        es.addEventListener(kind, function (e) {
          try { fire(kind, JSON.parse(e.data)); } catch (_e) { /* frame noise */ }
        });
      })(KINDS[k]);
    }
    es.onerror = function () {
      // Take control of reconnects instead of trusting the browser's
      // fixed retry — a dead hub must not hammer at a constant rate.
      try { es.close(); } catch (_e) {}
      es = null;
      schedule();
    };
  }

  function schedule() {
    if (!started || reconnectTimer) return;
    reconnectTimer = setTimeout(function () {
      reconnectTimer = null;
      open();
    }, backoffMs);
    backoffMs = Math.min(backoffMs * 2, 30000);
  }

  function close() {
    if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
    if (es) { try { es.close(); } catch (_e) {} es = null; }
  }

  global.HIVVStream = {
    KINDS: KINDS,

    on: function (kind, fn) {
      if (typeof kind === 'function') { fn = kind; kind = '*'; }
      if (typeof fn !== 'function') return this;
      (listeners[kind] = listeners[kind] || []).push(fn);
      if (!started) this.start();
      return this;
    },

    off: function (kind, fn) {
      var list = listeners[kind];
      if (!list) return this;
      if (!fn) { listeners[kind] = []; return this; }
      var i = list.indexOf(fn);
      if (i !== -1) list.splice(i, 1);
      return this;
    },

    start: function () {
      if (started) return this;
      started = true;
      backoffMs = 1000;
      open();
      if (typeof document !== 'undefined') {
        document.addEventListener('visibilitychange', function () {
          if (document.hidden) {
            close();                       // pause: no socket in a hidden tab
          } else {
            backoffMs = 1000;
            open();                        // resume fresh and fast
          }
        });
      }
      return this;
    },

    stop: function () {
      started = false;
      close();
      return this;
    },

    // Introspection for tests and the console.
    status: function () {
      return { started: started, connected: !!es, backoffMs: backoffMs, seen: seen };
    },
  };
})(typeof window !== 'undefined' ? window : this);
