// api/lib/redis-sessions.js — the REDIS SESSION LAYER (D2 follow-through).
//
// Layer order, both directions:
//   create: memory -> redis -> PostgreSQL (the DB row stays the durable truth)
//   read:   memory -> redis -> PostgreSQL
//
// FAIL-OPEN LAW: every export swallows Redis errors and falls through. A
// session store that can take logins down is worse than a slow one — if
// Redis flaps, the next layer answers, and the gateway never notices.
//
// LOCAL-FIRST: with REDIS_URL unset every function is a no-op and the flow
// is byte-identical to before this file existed. Opt in = set REDIS_URL and
// run a Redis; nothing else changes. (The connectivity probe that shipped
// with D2 stays separate in lib/redis-test.js — that one only answers
// /api/health/redis.)
const { createClient } = require('redis');

const KEY = 'hivv:session:';        // token -> session JSON
const USER_KEY = 'hivv:sessions:';  // userId -> SET of tokens (purge on reset)

let client = null;
let state = 'not_configured';       // not_configured | connecting | active | error

async function init() {
  if (state === 'active') return true;
  if (state === 'connecting' || state === 'error') return false;
  const url = process.env.REDIS_URL;
  if (!url) return false;           // local-first: nothing to do, nothing to break
  state = 'connecting';
  try {
    client = createClient({ url, socket: { connectTimeout: 1500 } });
    client.on('error', (e) => {
      console.error('[REDIS-SESSIONS] ' + e.message);
      state = 'error';              // subsequent calls fall through to the DB
    });
    await client.connect();
    await client.ping();
    state = 'active';
    const shown = String(url).replace(/:\/\/[^@/]*@/, '://***@');
    console.log('[REDIS-SESSIONS] active — session layer on ' + shown);
    return true;
  } catch (e) {
    console.error('[REDIS-SESSIONS] disabled (fail-open to DB): ' + e.message);
    try { if (client) await client.quit(); } catch (_e) { /* already gone */ }
    client = null;
    state = 'error';
    return false;
  }
}

function _ok() { return state === 'active' && !!client; }

async function setSession(token, session, ttlMs) {
  if (!_ok()) return;
  try {
    const ttl = Math.max(60, Math.ceil(Number(ttlMs) / 1000));
    await client.set(KEY + token, JSON.stringify(session), { EX: ttl });
    if (session && session.userId != null) {
      await client.sAdd(USER_KEY + session.userId, String(token));
      await client.expire(USER_KEY + session.userId, ttl);
    }
  } catch (e) { console.error('[REDIS-SESSIONS] set failed: ' + e.message); }
}

async function getSession(token) {
  if (!_ok()) return null;
  try {
    const raw = await client.get(KEY + token);
    if (!raw) return null;
    const s = JSON.parse(raw);
    if (!s || typeof s.createdAt !== 'number' || s.userId == null) return null;
    return s;
  } catch (e) {
    console.error('[REDIS-SESSIONS] get failed: ' + e.message);
    return null;                     // fail-open: the DB layer answers next
  }
}

async function delSession(token, userId) {
  if (!_ok()) return;
  try {
    await client.del(KEY + token);
    if (userId != null) await client.sRem(USER_KEY + userId, String(token));
  } catch (e) { console.error('[REDIS-SESSIONS] del failed: ' + e.message); }
}

// Every session this user holds — used by the password reset, which must
// kill ALL of them (the same law as the DB DELETE beside it).
async function purgeUser(userId) {
  if (!_ok()) return;
  try {
    const tokens = await client.sMembers(USER_KEY + userId);
    if (Array.isArray(tokens) && tokens.length) {
      await client.del(tokens.map((t) => KEY + t));
    }
    await client.del(USER_KEY + userId);
  } catch (e) { console.error('[REDIS-SESSIONS] purge failed: ' + e.message); }
}

function status() {
  return { state, configured: !!process.env.REDIS_URL };
}

module.exports = { init, setSession, getSession, delSession, purgeUser, status };
