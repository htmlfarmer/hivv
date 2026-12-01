/**
 * HIVV Cadence — the tiered refresh framework.
 * ---------------------------------------------------------------------------
 * "Not every number needs to refresh every second. Different types of
 * information deserve different refresh rates." Every panel declares WHAT
 * it reads and HOW OFTEN the data can actually change; the framework owns
 * the timers so a page never grows a forest of setInterval calls.
 *
 *   HIVVcadence.register({
 *     name: 'roster',            // unique     mechanism: 'sse',          // 'sse' = instant, rides HIVVStream; no timer
 *     intervalMs: 10000,         // the honest cadence for THIS datum
 *     run: function () { ... },  // poll only (mechanism 'poll')
 *   });
 *
 * THE LAWS
 *   1. ONE timer per cadence bucket — fifty panels at 30s share one tick.
 *   2. Everything pauses on visibilitychange (a hidden tab polls nothing)
 *      and fires once immediately on return.
 *   3. A failing panel backs off (×2 up to 5 minutes) — a dead door must
 *      not be hammered; a succeeding one returns to its declared cadence.
 *   4. 'sse' panels never poll — they are declared here so the REPORT
 *      below can show the whole refresh contract of a page in one place.
 *
 * Report (tests, console): HIVVcadence.report() →
 *   [{ name, mechanism, intervalMs, lastRunAt, lastError, nextDueInMs }]
 */
(function (global) {
  'use strict';

  var panels = Object.create(null);   // name -> panel
  var timers = Object.create(null);   // intervalMs -> interval id
  var visible = typeof document === 'undefined' ? true : !document.hidden;

  function clampInterval(ms) {
    ms = Number(ms) || 30000;
    return Math.max(1000, Math.min(3600000, ms));
  }

  function tick(p) {
    if (!p || !visible) return;
    if (p.mechanism === 'sse') return;            // instant: no timer, ever
    var now = Date.now();
    if (p.nextDueAt && now < p.nextDueAt) return;  // backoff in effect
    p.lastRunAt = now;
    try {
      p.run();
      p.failures = 0;
      p.lastError = null;
      p.nextDueAt = 0;
    } catch (e) {
      p.failures = (p.failures || 0) + 1;
      p.lastError = String((e && e.message) || e);
      // 1×, 2×, 4× … capped at 5 minutes: honest backoff for a dead door.
      var backoff = Math.min(p.intervalMs * Math.pow(2, p.failures), 300000);
      p.nextDueAt = now + backoff;
    }
  }

  function ensureTimer(intervalMs) {
    if (timers[intervalMs]) return;
    timers[intervalMs] = setInterval(function () {
      for (var name in panels) {
        var p = panels[name];
        if (p.mechanism !== 'sse' && p.intervalMs === intervalMs) tick(p);
      }
    }, intervalMs);
  }

  var HIVVcadence = {
    register: function (spec) {
      if (!spec || !spec.name) throw new Error('cadence: a panel needs a name');
      var mechanism = spec.mechanism === 'sse' ? 'sse' : 'poll';
      var p = panels[spec.name] || {};
      p.name = spec.name;
      p.mechanism = mechanism;
      p.intervalMs = clampInterval(spec.intervalMs);
      p.run = typeof spec.run === 'function' ? spec.run : function () {};
      p.failures = 0;
      p.lastError = null;
      p.lastRunAt = 0;
      p.nextDueAt = 0;
      panels[spec.name] = p;
      if (mechanism === 'poll') {
        ensureTimer(p.intervalMs);
        tick(p);   // first run now, then on the declared cadence
      }
      return this;
    },

    unregister: function (name) {
      delete panels[name];
      return this;
    },

    /** Force one panel to run now (a manual Refresh button). */
    poke: function (name) {
      var p = panels[name];
      if (!p) return false;
      p.nextDueAt = 0;
      p.failures = 0;
      tick(p);
      return true;
    },

    report: function () {
      var out = [];
      for (var name in panels) {
        var p = panels[name];
        out.push({
          name: p.name,
          mechanism: p.mechanism,
          intervalMs: p.intervalMs,
          lastRunAt: p.lastRunAt || null,
          lastError: p.lastError,
          nextDueInMs: p.nextDueAt ? Math.max(0, p.nextDueAt - Date.now()) : 0,
        });
      }
      return out;
    },

    status: function () {
      return { panels: Object.keys(panels).length, timers: Object.keys(timers).length, visible: visible };
    },

    /** Tests only: drop every panel and clear every shared timer. */
    _reset: function () {
      for (var id in timers) clearInterval(timers[id]);
      timers = Object.create(null);
      panels = Object.create(null);
      return this;
    },
  };

  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', function () {
      visible = !document.hidden;
      if (visible) {
        // Back from hiding: every poller runs once immediately (a tab that
        // slept for an hour must not show an hour-old number).
        for (var name in panels) {
          var p = panels[name];
          p.nextDueAt = 0;
          tick(p);
        }
      }
    });
  }

  global.HIVVcadence = HIVVcadence;
})(typeof window !== 'undefined' ? window : this);
