// api/routes/live-routes.js — the instant half of the LIVE section.
// ---------------------------------------------------------------------------
//   GET /api/live/stream   SSE: incoming requests · routing decisions ·
//                          results, as they happen (replays the ring first,
//                          so a fresh page opens onto the last few seconds)
//   GET /api/live/recent   JSON: the same events for pages/tests that do
//                          not hold a stream open
//
// PUBLIC BY CONSTRUCTION — the events are public-safe fields only (see
// lib/live-bus.js: allowlisted primitives, error_class never error text),
// so this door needs no auth and can never 401 in a browser.
//
// SSE law (learned the hard way, 2026-11-14): every frame separated by a
// blank line (\n\n). The heartbeat comment keeps chatty proxies from
// idling the connection out.

const express = require('express');
const bus = require('../lib/live-bus');

const router = express.Router();
const MAX_STREAMS = 64;
let openStreams = 0;

function sseHead(res) {
  res.status(200).set({
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',   // nginx-style proxies must not buffer us
  });
  if (typeof res.flushHeaders === 'function') res.flushHeaders();
}

router.get('/stream', (req, res) => {
  if (openStreams >= MAX_STREAMS) {
    return res.status(429).json({
      ok: false,
      error: 'live stream capacity reached — use GET /api/live/recent',
    });
  }
  openStreams += 1;
  sseHead(res);

  const write = (ev) => {
    try {
      res.write('event: ' + ev.kind + '\ndata: ' + JSON.stringify(ev) + '\n\n');
    } catch (_e) { /* the socket died mid-write — close handler cleans up */ }
  };

  // Replay first: late joiners see recent life, not an empty feed.
  for (const ev of bus.recent(20)) write(ev);

  const off = bus.subscribe(write);
  const hb = setInterval(() => {
    try { res.write(': hb\n\n'); } catch (_e) {}
  }, 15000);

  let closed = false;
  const done = () => {
    if (closed) return;
    closed = true;
    clearInterval(hb);
    off();
    openStreams = Math.max(0, openStreams - 1);
  };
  req.on('close', done);
  res.on('error', done);
});

router.get('/recent', (req, res) => {
  const n = Math.max(0, Math.min(200, parseInt(req.query.n, 10) || 50));
  res.json(Object.assign({ ok: true, events: bus.recent(n) }, bus.stats()));
});

module.exports = router;
