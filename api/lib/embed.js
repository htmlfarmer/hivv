// api/lib/embed.js — THE OPTIONAL NEURAL LAYER (HIVV_MATCH_PLAN.md §4).
//
// HIVV-MATCH's deterministic core never needs this file. When a local
// embedding endpoint exists, it fills the SAME slot: the `semantic`
// component becomes a real neural cosine and the receipt says engine:"hybrid"
// (keeping the deterministic value as semantic_fallback).
//
// THREE HARD RULES:
//   1. NEVER BLOCK A MATCH. Every probe/embed call is deadline-bounded
//      (EMBED_TIMEOUT_MS) and any failure returns null — the engine answers
//      deterministically as if this file did not exist.
//   2. NO NETWORK. Probes are loopback only (or HIVV_MATCH_EMBED_URL, which
//      an operator sets deliberately). This never reaches the internet.
//   3. NEGATIVE RESULTS ARE CACHED too — a box with no embedder is re-probed
//      every PROBE_RETRY_MS, not on every match (a failed probe must not
//      cost a round-trip per request).
//
// Probed, in order:
//   HIVV_MATCH_EMBED_URL  (+ optional HIVV_MATCH_EMBED_MODEL) — operator's word
//   ollama      127.0.0.1:11434  GET /api/tags      → POST /api/embed
//   llama.cpp   127.0.0.1:8080   GET /v1/models     → POST /v1/embeddings
//   lmstudio    127.0.0.1:1234   GET /v1/models     → POST /v1/embeddings
//
// A model counts only if its name matches EMBED_MODEL_RE (model-kind.js —
// the SAME predicate that keeps embedders out of chat candidates): embedding
// with a chat model is how a matcher starts returning garbage with a green
// receipt.

'use strict';

const { EMBED_MODEL_RE } = require('./model-kind');
// P5: ask the policy before dialing an embedding endpoint (cycle-safe).
const egressPolicy = require('./egress-policy');

const EMBED_TIMEOUT_MS = 1500;
const PROBE_RETRY_MS = 10 * 60 * 1000;

const PROBES = [
  { kind: 'ollama', base: 'http://127.0.0.1:11434' },
  { kind: 'openai', base: 'http://127.0.0.1:8080' },
  { kind: 'openai', base: 'http://127.0.0.1:1234' },
];

let state = { at: 0, found: null }; // found: {kind, base, model} | null
let disabled = process.env.HIVV_MATCH_EMBED === '0';

// THE PROBE CHECKS PRESENCE, NOT CAPABILITY (found 2026-12-01, building the
// knowledge observatory): on the hub box ollama LISTED nomic-embed-text, so
// the probe cached positive — but every embed call crashed with CUDA OOM,
// so every search paid EMBED_TIMEOUT_MS (1.5s) for a guaranteed failure
// before falling back to deterministic anyway. 11 searches = 16.5s of pure
// tax, and the positive cache kept re-assessing nothing for 10 minutes.
//
// Three consecutive embed failures => COOL THE EMBEDDER DOWN for
// PROBE_RETRY_MS: stop taxing searches, re-probe later (the GPU may have
// freed). A success resets the count, so a flaky-but-usable embedder still
// works — this only fires when embedding has stopped working entirely.
let consecutiveFailures = 0;
const FAIL_COOLDOWN_AFTER = 3;

function _noteEmbedFailure() {
  consecutiveFailures++;
  if (consecutiveFailures >= FAIL_COOLDOWN_AFTER) {
    consecutiveFailures = 0;
    state = { at: Date.now(), found: null };  // negative cache: no probe, no embed
  }
}

async function fetchJson(url, opts = {}, timeoutMs = EMBED_TIMEOUT_MS) {
  // P5: destination-aware — a LOCAL embedding endpoint still works from a
  // private install; a denied one throws the same shape every caller's
  // catch already handles (the failure cooldown absorbs it).
  const pre = await egressPolicy.canAttempt(url, { purpose: 'embed' });
  if (!pre.attempt) {
    throw new Error('EGRESS_BLOCKED: private install — embedding endpoint unreachable from this instance');
  }
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { ...opts, signal: ctl.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

function pickModel(names) {
  const list = (names || []).filter(Boolean);
  const envModel = process.env.HIVV_MATCH_EMBED_MODEL;
  if (envModel && list.includes(envModel)) return envModel;
  return list.find((n) => EMBED_MODEL_RE.test(n)) || null;
}

async function probeOne(p) {
  if (p.kind === 'ollama') {
    const j = await fetchJson(`${p.base}/api/tags`, {}, 800);
    const model = pickModel((j.models || []).map((m) => m.name));
    return model ? { kind: 'ollama', base: p.base, model } : null;
  }
  const j = await fetchJson(`${p.base}/v1/models`, {}, 800);
  const model = pickModel((j.data || []).map((m) => m.id));
  return model ? { kind: 'openai', base: p.base, model } : null;
}

// resolve() → {kind, base, model} | null, cached (positive AND negative)
async function resolveEmbedder(force = false) {
  if (disabled) return null;
  const now = Date.now();
  if (!force && now - state.at < PROBE_RETRY_MS) return state.found;

  // operator's explicit endpoint: it must answer, or it is simply not there
  const envUrl = process.env.HIVV_MATCH_EMBED_URL;
  if (envUrl) {
    try {
      const kind = /11434|\/api\/embed/.test(envUrl) ? 'ollama' : 'openai';
      const base = envUrl.replace(/\/(api\/embed|v1\/embeddings)\/?$/, '');
      const model = process.env.HIVV_MATCH_EMBED_MODEL || '';
      const j = kind === 'ollama'
        ? await fetchJson(`${base}/api/tags`, {}, 800)
        : await fetchJson(`${base}/v1/models`, {}, 800);
      const names = kind === 'ollama'
        ? (j.models || []).map((m) => m.name)
        : (j.data || []).map((m) => m.id);
      const m = model && names.includes(model) ? model : pickModel(names);
      state = { at: now, found: m ? { kind, base, model: m } : null };
      return state.found;
    } catch (_e) {
      state = { at: now, found: null };
      return null;
    }
  }

  // probe every loopback endpoint in PARALLEL — a box with no embedder must
  // pay one round of timeouts (cached for 10 min), not three in sequence
  const attempts = await Promise.allSettled(PROBES.map((p) => probeOne(p)));
  for (const a of attempts) {
    if (a.status === 'fulfilled' && a.value) {
      state = { at: now, found: a.value };
      return a.value;
    }
  }
  state = { at: now, found: null };
  return null;
}

// texts → vectors | null (null = fall back, always)
async function embed(texts) {
  const found = await resolveEmbedder();
  if (!found || !Array.isArray(texts) || !texts.length) return null;
  try {
    let vecs = null;
    if (found.kind === 'ollama') {
      const j = await fetchJson(`${found.base}/api/embed`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: found.model, input: texts }),
      });
      vecs = j.embeddings || (j.embedding ? [j.embedding] : null);
    } else {
      const j = await fetchJson(`${found.base}/v1/embeddings`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: found.model, input: texts }),
      });
      vecs = (j.data || []).map((d) => d.embedding);
    }
    if (Array.isArray(vecs) && vecs.length === texts.length) {
      consecutiveFailures = 0;          // it works — the flaky path is over
      return vecs;
    }
    _noteEmbedFailure();                // answered, but not in shape: broken too
    return null;
  } catch (_e) {
    _noteEmbedFailure();                // timeout / HTTP error / crashed server
    return null; // law 1: silence, not failure
  }
}

// engine reads this: cheap, synchronous, no probe
function enabled() {
  if (disabled) return false;
  return !!state.found && (Date.now() - state.at) < PROBE_RETRY_MS;
}

function status() {
  return {
    enabled: enabled(),
    endpoint: state.found ? `${state.found.base} (${state.found.kind})` : null,
    model: state.found ? state.found.model : null,
    probed_at: state.at ? new Date(state.at).toISOString() : null,
    disabled,
  };
}

// tests
function _reset() {
  state = { at: 0, found: null };
  consecutiveFailures = 0;
  disabled = process.env.HIVV_MATCH_EMBED === '0';
}
function _setFound(f) { state = { at: Date.now(), found: f }; }

module.exports = { embed, resolveEmbedder, enabled, status, _reset, _setFound, EMBED_TIMEOUT_MS };
