// api/lib/code-store.js — the hub's shared engineering state (CODEMEM v0).
//
// WHY THIS EXISTS (HIVV_CODE_PLAN.md Stage 1)
// -------------------------------------------
// Two verbs in the CLI have ALWAYS POSTed to endpoints that did not exist:
//
//   `hivv learn`  → POST /api/code/memory   (answered 404 — reported
//                    honestly by the CLI as "http 404", never "sent")
//   `hivv event`  → POST /api/code/events   (same story, Stage-1 comment
//                    at public_html/hivv-cli.py:27957)
//
// So `hivv recall` could only ever read THIS box's file: knowledge stayed
// exactly where it was found, and the collaboration dataset every network
// in the plan trains on (CODEMEM, MERGEWISE, CODEMATCH, TEAM) never left
// the bee that generated it. One agent learns, every agent asks — that
// only works if the hub remembers too.
//
// THE HONEST v0 (same law as the CLI side):
//   * file-backed JSONL — local-first: works with pool === null, no
//     PostgreSQL, no migration number to collide with (the 038/039 lesson:
//     two sessions reaching for one migration number)
//   * ranked by TOKEN OVERLAP — the exact algorithm public_html/hivv-cli.py
//     `_mem_score` uses, so a hub hit and a local hit score identically and
//     merge cleanly in `hivv recall`
//   * embeddings/pgvector come with Stage 2; the habit starts now
//
// Files are `code-memory-hub.jsonl` / `code-events-hub.jsonl` — deliberately
// NOT the CLI's `code-memory.jsonl` / `code-events.jsonl`. On the hub host
// the CLI may run as a user too; one shared file would double-append every
// learn (CLI appends locally AND the hub appends the POST).
//
// Abuse shape: these are shared, hive-wide write surfaces. Size caps are
// the contract (insight <= 500 chars like the CLI's own truncation, closed
// kind/tag vocabularies, bounded about/files/node/branch), /api/ rate
// limiting sits in front, and records carry COMPUTED attribution — never a
// client-claimed identity (see code-routes.js law 1).

const fs = require('fs');
const os = require('os');
const path = require('path');

// Strip C0 controls (except tab/newline) and DEL from anything a client
// sent: display text only, and no terminal-escape smuggling through a
// record that later prints in someone's shell. Built by code point so the
// source itself carries no raw control bytes.
function clean(s) {
  const src = String(s == null ? '' : s);
  let out = '';
  for (const ch of src) {
    const c = ch.codePointAt(0);
    if (c === 9 || c === 10) { out += ch; continue; }   // tab, newline
    if (c < 32 || c === 127) continue;                  // C0 + DEL
    out += ch;
  }
  return out;
}

function dataDir() {
  return process.env.HIVV_DATA_DIR ||
    path.join(os.homedir(), '.local', 'share', 'hivv');
}

function defaultFile(name) {
  const custom = process.env.HIVV_CODE_STORE_DIR;
  return (custom || dataDir()) + path.sep + name;
}

function tokens(s) {
  // Mirror of the CLI's _mem_tokens: lowercase alnum runs, length > 1.
  return new Set(clean(s).toLowerCase().split(/[^a-z0-9]+/)
    .filter((t) => t.length > 1));
}

function overlap(query, text) {
  // Mirror of the CLI's _mem_score: how many query tokens the text carries.
  const qt = tokens(query);
  if (!qt.size) return 0;
  const tt = tokens(text);
  let n = 0;
  for (const t of qt) if (tt.has(t)) n += 1;
  return n;
}

/**
 * An append-only JSONL ring: load last N lines, stat-check reload, append.
 * The file is the source of truth; the in-memory array is a cache that
 * re-reads whenever mtime/size move (another process may have appended).
 *
 * Line ids are stable across restarts (persisted in the record). Two
 * processes appending concurrently can mint the same id — id only orders
 * search ties, it is never a primary key, so v0 tolerates it.
 */
class JsonlRing {
  constructor(file, maxLines) {
    this.file = file;
    this.maxLines = maxLines;
    this.records = [];
    this._stamp = null;
    this._nextId = 1;
    this._load();
  }

  _load() {
    this.records = [];
    this._nextId = 1;
    let raw = '';
    try {
      const st = fs.statSync(this.file);
      this._stamp = { mtimeMs: st.mtimeMs, size: st.size };
      raw = fs.readFileSync(this.file, 'utf8');
    } catch (e) {
      if (e.code !== 'ENOENT') {
        // An unreadable store must not take the route down: start empty
        // and say so — the same fail-open as every file store here.
        console.warn('[code-store] cannot read %s: %s', this.file, e.message);
      }
      this._stamp = null;
      return;
    }
    const lines = raw.split('\n').filter((l) => l.trim());
    for (const line of lines.slice(-this.maxLines)) {
      let rec;
      try { rec = JSON.parse(line); } catch { continue; }   // skip garbage
      if (!rec || typeof rec !== 'object') continue;
      rec.id = Number.isFinite(rec.id) ? rec.id : this._nextId;
      this._nextId = Math.max(this._nextId, rec.id + 1);
      this.records.push(rec);
    }
  }

  _reloadIfChanged() {
    try {
      const st = fs.statSync(this.file);
      if (this._stamp && st.mtimeMs === this._stamp.mtimeMs &&
          st.size === this._stamp.size) return;
    } catch { /* deleted under us — fall through to a fresh load */ }
    this._load();
  }

  /** Append one validated record. Returns it with its id. */
  add(rec) {
    this._reloadIfChanged();
    const withId = { id: this._nextId++, ...rec };
    const line = JSON.stringify(withId);
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    // O_APPEND single write: atomic enough for line-sized records, and the
    // only concurrency story a file store gets without a lock.
    fs.appendFileSync(this.file, line + '\n', { mode: 0o600 });
    this.records.push(withId);
    if (this.records.length > this.maxLines) this.records.shift();
    this._stamp = null;          // we just wrote it; next stat will settle
    return withId;
  }

  stats() {
    this._reloadIfChanged();
    return { total: this.records.length, file: this.file };
  }
}

const KINDS = ['gotcha', 'pattern', 'decision', 'discovery', 'fix'];
const MAX_INSIGHT = 500;
const MAX_ABOUT = 20;
const MAX_ABOUT_LEN = 200;
const MAX_STR = 200;
const MAX_MEMORY = 5000;         // memory the hub keeps hot (newest last)
const SEARCH_CAP = 500;          // a search never scores more than this

class CodeMemory extends JsonlRing {
  constructor(file) {
    super(file || defaultFile('code-memory-hub.jsonl'), MAX_MEMORY);
  }

  /** Validate + sanitize a POST body. Throws {status, error} on refusal. */
  sanitize(body) {
    const refuse = (error) => { throw { status: 400, error }; };
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      refuse('body must be a JSON object');
    }
    const insight = clean(body.insight).trim();
    if (!insight) refuse('insight is required');
    if (insight.length > MAX_INSIGHT) {
      refuse(`insight must be <= ${MAX_INSIGHT} characters`);
    }
    const tag = body.tag == null || body.tag === '' ? 'discovery'
      : clean(body.tag);
    if (!KINDS.includes(tag)) {
      refuse(`tag must be one of: ${KINDS.join(', ')}`);
    }
    let about = [];
    if (body.about != null) {
      if (!Array.isArray(body.about)) refuse('about must be an array');
      if (body.about.length > MAX_ABOUT) {
        refuse(`about must have <= ${MAX_ABOUT} entries`);
      }
      about = body.about.map((a) => {
        if (typeof a !== 'string') refuse('about entries must be strings');
        const s = clean(a).trim();
        if (s.length > MAX_ABOUT_LEN) {
          refuse(`about entries must be <= ${MAX_ABOUT_LEN} characters`);
        }
        return s;
      }).filter(Boolean);
    }
    const str = (v, name) => {
      if (v == null || v === '') return null;
      if (typeof v !== 'string') refuse(`${name} must be a string`);
      const s = clean(v).trim().slice(0, MAX_STR);
      return s || null;
    };
    let ts = str(body.ts, 'ts');
    if (!ts) ts = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
    return {
      ts, insight, about, tag,
      node: str(body.node, 'node'),
      branch: str(body.branch, 'branch'),
      principal: str(body.principal, 'principal'),
    };
  }

  /**
   * Ranked token-overlap search. Empty query = most recent first.
   * Ties break newest-first (higher id), mirroring "latest wins" intuition.
   */
  search(query, limit = 8) {
    this._reloadIfChanged();
    const cap = Math.max(1, Math.min(Number(limit) || 8, 50));
    const q = clean(query || '').trim();
    const pool = this.records.slice(-SEARCH_CAP);
    if (!q) {
      return pool.slice(-cap).reverse()
        .map((rec) => ({ ...rec, score: 0 }));
    }
    return pool
      .map((rec) => ({
        rec,
        s: overlap(q, [rec.insight, (rec.about || []).join(' '),
          rec.tag || ''].join(' ')),
      }))
      .filter((x) => x.s > 0)
      .sort((a, b) => (b.s - a.s) || (b.rec.id - a.rec.id))
      .slice(0, cap)
      .map((x) => ({ ...x.rec, score: x.s }));
  }

  stats() {
    const s = super.stats();
    const byTag = {};
    for (const r of this.records) byTag[r.tag] = (byTag[r.tag] || 0) + 1;
    return { ...s, by_tag: byTag };
  }
}

// The collaboration dataset (public_html/hivv-cli.py `_EVENT_KINDS`).
const EVENT_KINDS = [
  'task_started', 'files_claimed', 'tests_run', 'pushed', 'merged',
  'reverted', 'reviewed', 'discovered', 'warning',
];
const MAX_EVENTS = 5000;
const MAX_FILES = 50;
const MAX_FILE_LEN = 300;

class CodeEvents extends JsonlRing {
  constructor(file) {
    super(file || defaultFile('code-events-hub.jsonl'), MAX_EVENTS);
  }

  /** Validate + sanitize an event POST body. Throws {status, error}. */
  sanitize(body) {
    const refuse = (error) => { throw { status: 400, error }; };
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      refuse('body must be a JSON object');
    }
    const kind = clean(body.kind || '').trim();
    if (!EVENT_KINDS.includes(kind)) {
      refuse(`kind must be one of: ${EVENT_KINDS.join(', ')}`);
    }
    const str = (v, name, max) => {
      if (v == null || v === '') return null;
      if (typeof v !== 'string') refuse(`${name} must be a string`);
      const s = clean(v).trim().slice(0, max);
      return s || null;
    };
    let files = [];
    if (body.files != null) {
      if (!Array.isArray(body.files)) refuse('files must be an array');
      if (body.files.length > MAX_FILES) {
        refuse(`files must have <= ${MAX_FILES} entries`);
      }
      files = body.files.map((f) => {
        if (typeof f !== 'string') refuse('files entries must be strings');
        const s = clean(f).trim().slice(0, MAX_FILE_LEN);
        return s;
      }).filter(Boolean);
    }
    let ts = str(body.ts, 'ts', 60);
    if (!ts) ts = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
    return {
      ts, kind,
      task: str(body.task, 'task', 300),
      note: str(body.note, 'note', 500),
      files,
      branch: str(body.branch, 'branch', 100),
      commit: str(body.commit, 'commit', 64),
      node: str(body.node, 'node', 100),
      principal: str(body.principal, 'principal', MAX_STR),
    };
  }

  /**
   * Filter + optional token-overlap search, newest first. Mirrors what
   * `hivv recall` scores client-side (task/note/branch/files), so hub and
   * local events rank the same way when they merge.
   */
  search(query, limit = 8, filters = {}) {
    this._reloadIfChanged();
    const cap = Math.max(1, Math.min(Number(limit) || 8, 100));
    const q = clean(query || '').trim();
    let rows = this.records.slice(-SEARCH_CAP);
    if (filters.kind) rows = rows.filter((r) => r.kind === filters.kind);
    if (filters.node) rows = rows.filter((r) => r.node === filters.node);
    if (filters.branch) {
      rows = rows.filter((r) => r.branch === filters.branch);
    }
    let out;
    if (!q) {
      out = rows.slice(-cap).reverse().map((rec) => ({ ...rec, score: 0 }));
    } else {
      out = rows
        .map((rec) => ({
          rec,
          s: overlap(q, [rec.task, rec.note, rec.branch,
            (rec.files || []).join(' '), rec.kind].join(' ')),
        }))
        .filter((x) => x.s > 0)
        .sort((a, b) => (b.s - a.s) || (b.rec.id - a.rec.id))
        .slice(0, cap)
        .map((x) => ({ ...x.rec, score: x.s }));
    }
    return out;
  }

  stats() {
    const s = super.stats();
    const byKind = {};
    for (const r of this.records) byKind[r.kind] = (byKind[r.kind] || 0) + 1;
    return { ...s, by_kind: byKind };
  }
}

// One store per process per kind (the file is the source of truth; the
// cache is a stat-check away from fresh). Tests point HIVV_CODE_STORE_DIR
// at a temp dir BEFORE the first require — same law as HIVV_DREAMS_FILE.
const _singletons = { memory: null, events: null };
function memoryStore() {
  if (!_singletons.memory) _singletons.memory = new CodeMemory();
  return _singletons.memory;
}
function eventStore() {
  if (!_singletons.events) _singletons.events = new CodeEvents();
  return _singletons.events;
}
function reset() { _singletons.memory = null; _singletons.events = null; }

module.exports = {
  CodeMemory, CodeEvents, JsonlRing,
  memoryStore, eventStore, reset,
  KINDS, EVENT_KINDS, overlap, tokens, clean, defaultFile,
};
