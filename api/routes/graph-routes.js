// api/routes/graph-routes.js — the knowledge graph's read surface (K5.3).
//
//   GET  /api/graph/stats          edge counts by kind and relation
//   GET  /api/graph/why?kind=&id=&depth=      outbound walk — "what did this touch"
//   GET  /api/graph/impact?kind=&id=&depth=   inbound walk  — "what touches this"
//   POST /api/graph/project        operator: run the projector now
//
// PUBLIC READS, by construction: edges carry ids and relations only — no
// principal, no body, no prompt ever enters this graph (graph.js law 4), so
// there is nothing here a public door could leak that the live feed
// (/api/live/recent publishes node + model + via already) does not. The
// walks are depth-capped server-side (graph.js law 5): a caller cannot ask
// for the whole graph.
//
// Refusals answer {ok:false, error} with 200 — an unknown id is a state,
// not a server fault (the observatory refusal pattern).

'use strict';

const express = require('express');
const graph = require('../lib/graph');
const router = express.Router();

// Per-IP limiter — a walk is bounded but not free (depth × indexed
// queries). Same shape as mind-routes: a flooder can rotate a header,
// never an IP.
const WINDOW_MS = 60 * 1000;
const MAX_REQ = 60;
const hits = new Map();
function _limited(ip) {
  const now = Date.now();
  const e = hits.get(ip) || { n: 0, at: now };
  if (now - e.at > WINDOW_MS) { e.n = 0; e.at = now; }
  e.n += 1;
  hits.set(ip, e);
  return e.n > MAX_REQ;
}
function _guard(req, res) {
  if (_limited(req.ip || 'anon')) {
    res.set('Retry-After', '60');
    res.status(429).json({ error: 'graph read rate limit — 60/min' });
    return false;
  }
  return true;
}

function _controlToken() {
  if (process.env.HIVV_CONTROL_TOKEN) return process.env.HIVV_CONTROL_TOKEN;
  try {
    const fs = require('fs');
    const path = require('path');
    const t = fs.readFileSync(path.join(__dirname, '..', '.control-token'), 'utf8').trim();
    return t || '';
  } catch (_e) { return ''; }
}
function _isOperator(req) {
  const ip = req.ip || req.connection?.remoteAddress || '';
  if (ip.includes('127.0.0.1') || ip.includes('::1') || ip.includes('localhost')) return true;
  const tok = _controlToken();
  const given = req.headers['x-control-token'] || req.query?.token;
  if (tok && given) {
    try {
      const a = Buffer.from(tok); const b = Buffer.from(String(given));
      return a.length === b.length && require('crypto').timingSafeEqual(a, b);
    } catch (_e) { return false; }
  }
  return false;
}

router.get('/stats', async (req, res) => {
  if (!_guard(req, res)) return;
  try {
    res.set('Cache-Control', 'public, max-age=15');
    res.json(await graph.stats());
  } catch (e) {
    res.json({ ok: false, error: e.message });
  }
});

function _walkDoor(fn) {
  return async (req, res) => {
    if (!_guard(req, res)) return;
    const kind = String(req.query.kind || '').trim();
    const id = String(req.query.id || '').trim();
    if (!kind || !id) {
      return res.json({ ok: false, error: 'kind and id are required',
                        kinds: [...graph.KINDS].sort() });
    }
    try {
      const out = await fn(kind, id, { depth: req.query.depth });
      res.json(out);
    } catch (e) {
      res.json({ ok: false, error: e.message });
    }
  };
}

router.get('/why', _walkDoor(graph.why));
router.get('/impact', _walkDoor(graph.impact));

// Operator: run the projector now instead of waiting for the 60s tick.
// A projection pass is a writer — it never runs from a GET.
router.post('/project', async (req, res) => {
  if (!_isOperator(req)) {
    return res.status(401).json({ error: 'operator required (localhost or X-Control-Token)' });
  }
  try {
    res.json(await graph.projectOnce());
  } catch (e) {
    res.json({ ok: false, error: e.message });
  }
});

module.exports = router;
