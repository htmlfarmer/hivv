/**
 * HIVVtime — WHEN did this happen? One place, every page.
 * ---------------------------------------------------------------------------
 * WHY A COMPONENT: the site had three different answers to the same question.
 * `/live/` sliced an ISO string to `HH:MM:SS` — so an event from yesterday
 * rendered as a bare `03:12:44` that read as "three seconds ago"; the ticker
 * did the same; the node cards printed an epoch number. A user looking at the
 * page could not tell fresh from stale, and "the data looks old" is exactly
 * what that produces.
 *
 * THE LAWS
 *   * A timestamp is ALWAYS accompanied by its AGE. A clock tells you what
 *     the sender thought the time was; the age tells you whether to believe
 *     it. Both, always.
 *   * The date appears whenever the day is not today. Yesterday's work must
 *     never wear today's time.
 *   * `null`/`undefined`/0 is NO DATA — it renders as an em dash, never as
 *     "1970-01-01" and never as "0s ago".
 *   * Local time for humans (that is what a reader is standing in), UTC when
 *     the value is meant to be compared machine-to-machine.
 *
 * No requests, no dependencies, no state — pure functions.
 */
(function (global) {
  'use strict';

  function pad(n) { return n < 10 ? '0' + n : String(n); }

  function valid(ts) {
    var n = Number(ts);
    if (!isFinite(n) || n <= 0) return null;
    var d = new Date(n);
    if (isNaN(d.getTime())) return null;
    return d;
  }

  var HIVVtime = {
    pad: pad,

    /** "18:06:11" — local, seconds. */
    clock: function (ts) {
      var d = valid(ts);
      if (!d) return '\u2014';
      return pad(d.getHours()) + ':' + pad(d.getMinutes()) + ':' + pad(d.getSeconds());
    },

    /** "12/06 18:06:11" when it is not today, else "18:06:11". */
    stamp: function (ts) {
      var d = valid(ts);
      if (!d) return '\u2014';
      var now = new Date();
      var time = pad(d.getHours()) + ':' + pad(d.getMinutes()) + ':' + pad(d.getSeconds());
      if (d.toDateString() === now.toDateString()) return time;
      return pad(d.getMonth() + 1) + '/' + pad(d.getDate()) + ' ' + time;
    },

    /** "Sat 06 Dec 2026 18:06:11" — the full date AND time, local. */
    full: function (ts) {
      var d = valid(ts);
      if (!d) return '\u2014';
      var days = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
      var months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun',
        'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
      return days[d.getDay()] + ' ' + pad(d.getDate()) + ' ' + months[d.getMonth()]
        + ' ' + d.getFullYear() + ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes())
        + ':' + pad(d.getSeconds());
    },

    /** "2026-12-06 18:06:11 UTC" — for values meant to be compared. */
    utc: function (ts) {
      var d = valid(ts);
      if (!d) return '\u2014';
      return d.getUTCFullYear() + '-' + pad(d.getUTCMonth() + 1) + '-' + pad(d.getUTCDate())
        + ' ' + pad(d.getUTCHours()) + ':' + pad(d.getUTCMinutes()) + ':'
        + pad(d.getUTCSeconds()) + ' UTC';
    },

    /**
     * "63s ago" · "12m ago" · "4h ago" · "3d ago".
     * A future timestamp (clock skew) says "just now" — never a negative age.
     */
    ago: function (ts) {
      var d = valid(ts);
      if (!d) return '\u2014';
      var s = Math.round((Date.now() - d.getTime()) / 1000);
      if (s < 0) s = 0;
      if (s < 60) return s + 's ago';
      if (s < 3600) return Math.floor(s / 60) + 'm ago';
      if (s < 86400) return Math.floor(s / 3600) + 'h ago';
      if (s < 2592000) return Math.floor(s / 86400) + 'd ago';
      return Math.floor(s / 2592000) + 'mo ago';
    },

    /** "12/06 18:06:11 (63s ago)" — the pair, never one without the other. */
    stampAgo: function (ts) {
      var s = HIVVtime.stamp(ts);
      if (s === '\u2014') return s;
      return s + ' (' + HIVVtime.ago(ts) + ')';
    },

    /** "21d 12h" from seconds — an uptime, not a moment. */
    duration: function (seconds) {
      var n = Number(seconds);
      if (!isFinite(n) || n < 1) return '\u2014';
      var d = Math.floor(n / 86400);
      var h = Math.floor((n % 86400) / 3600);
      var m = Math.floor((n % 3600) / 60);
      var s = Math.floor(n % 60);
      if (d > 0) return d + 'd ' + h + 'h';
      if (h > 0) return h + 'h ' + m + 'm';
      if (m > 0) return m + 'm ' + s + 's';
      return s + 's';
    },

    /** Epoch ms → "2026-12-06" (a date-only value, no clock attached). */
    day: function (ts) {
      var d = valid(ts);
      if (!d) return '\u2014';
      return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate());
    },
  };

  global.HIVVtime = HIVVtime;
})(typeof window !== 'undefined' ? window : this);
