// api/routes/code-routes.js — /api/code: the shared-memory door (Stage 1).
//
// Mounted at /api/code (see HIVV_CODE_PLAN.md, "Integration — API surface"):
//
//   POST /api/code/memory    one learned insight   (`hivv learn`)
//   GET  /api/code/memory    ranked recall         (`hivv recall`)
//   POST /api/code/events    one collaboration event (`hivv event`)
//   GET  /api/code/events    the hive's recent/shared history
//   GET  /api/code/memory/stats · /api/code/events/stats
//
// WHY THESE EXIST AT ALL: the CLI has always POSTed to both paths and the
// hub answered 404, so the "shared" memory and the collaboration dataset
// were single-machine files — bee B redid every discovery bee A already
// made, and `hivv board` could only ever show this box's work.
//
// THREE LAWS THIS ROUTE KEEPS:
//   1. Attribution is COMPUTED, never believed. `principal` is a digest of
//      the signed visitor identity the request already proved — a body that
//      claimed someone else's identity would otherwise write forged
//      "learned by" lines into the hive's memory (the same lesson as the
//      tool route's ip:<req.ip> fallback, in the write direction).
//   2. Reads are hive-wide on purpose. This is engineering knowledge about
//      the shared source, not a user's private data — one agent learns,
//      every agent asks. No per-user filtering exists HERE by design; user
//      scoping belongs to user-scoped tables, not to the swarm's notebook.
//   3. No policy gate, deliberately — same risk class as chat (risk-1 fast
//      path): explicit `hivv learn`/`hivv event` intent, text-only, capped,
//      closed vocabularies, /api/ rate limiting in front. Gating it would
//      make the CLI print "sent" on a 202 that stored nothing.

const crypto = require('crypto');
const express = require('express');
const router = express.Router();
const store = require('../lib/code-store');

function visitorDigest(req) {
  const v = req.headers['x-visitor-id'];
  if (typeof v !== 'string' || !v) return null;
  return crypto.createHash('sha256').update(v).digest('hex').slice(0, 16);
}

function refuse(res, e) {
  if (e && e.status === 400) return res.status(400).json({ error: e.error });
  console.error('[code-store] failed:', e);
  return res.status(500).json({ error: 'unavailable' });
}

// ── memory ────────────────────────────────────────────────────────────────

router.post('/memory', (req, res) => {
  try {
    const body = (req.body && typeof req.body === 'object')
      ? { ...req.body } : req.body;
    if (body && typeof body === 'object') delete body.principal; // law 1
    const rec = store.memoryStore().sanitize(body);
    rec.principal = visitorDigest(req);                          // law 1
    const stored = store.memoryStore().add(rec);
    res.status(201).json({
      ok: true,
      stored: store.memoryStore().stats().total,
      memory: stored,
    });
  } catch (e) { refuse(res, e); }
});

router.get('/memory', (req, res) => {
  try {
    const q = typeof req.query.q === 'string' ? req.query.q : '';
    const limit = parseInt(req.query.limit, 10) || 8;
    const memories = store.memoryStore().search(q, limit);
    res.json({
      query: q,
      count: memories.length,
      memories,
      hub: 'code-memory-v0',
    });
  } catch (e) { refuse(res, e); }
});

router.get('/memory/stats', (req, res) => {
  try { res.json(store.memoryStore().stats()); }
  catch (e) { refuse(res, e); }
});

// ── events ────────────────────────────────────────────────────────────────

router.post('/events', (req, res) => {
  try {
    const body = (req.body && typeof req.body === 'object')
      ? { ...req.body } : req.body;
    if (body && typeof body === 'object') delete body.principal; // law 1
    const rec = store.eventStore().sanitize(body);
    rec.principal = visitorDigest(req);                          // law 1
    const stored = store.eventStore().add(rec);
    res.status(201).json({
      ok: true,
      stored: store.eventStore().stats().total,
      event: stored,
    });
  } catch (e) { refuse(res, e); }
});

router.get('/events', (req, res) => {
  try {
    const q = typeof req.query.q === 'string' ? req.query.q : '';
    const limit = parseInt(req.query.limit, 10) || 8;
    const filters = {};
    for (const k of ['kind', 'node', 'branch']) {
      if (typeof req.query[k] === 'string' && req.query[k]) {
        filters[k] = req.query[k];
      }
    }
    const events = store.eventStore().search(q, limit, filters);
    res.json({
      query: q,
      count: events.length,
      events,
      hub: 'code-events-v0',
    });
  } catch (e) { refuse(res, e); }
});

router.get('/events/stats', (req, res) => {
  try { res.json(store.eventStore().stats()); }
  catch (e) { refuse(res, e); }
});

module.exports = router;
