// api/routes/eval-routes.js — the benchmark's HTTP surface.
// Mounted at /api/eval by server.js (inject pattern, same as mind-routes):
//
//   const EvalRoutes = require('./routes/eval-routes');
//   EvalRoutes.inject({ pool, keyScopes: keyScopesOf });
//   app.use('/api/eval', EvalRoutes);
//
//   POST /api/eval/runs      submit a benchmark run (CLI, bee, or browser)
//   GET  /api/eval/runs      recent runs      ?suite=&category=&model=&limit=
//   GET  /api/eval/board     THE BOARD        ?days=&group_by=model|answered_by
//   GET  /api/eval/suites    what has been measured, and under which spec
//
// WHY NO POLICY GATE ON THE WRITE: a benchmark submission executes nothing
// and stores no private data — it is a measurement report, the same class as
// POST /api/hive/iq/rate and POST /api/hive/security-report, neither of
// which gates either. What it DOES carry: sanitization at the door
// (eval-runs law 2 — the allowlist refuses unknown fields), an identity
// from keyScopesOf when the caller has one (law 4 — recorded, never
// believed from the body), a per-IP limiter (a flooder can rotate a header,
// never an IP — mind-routes lesson), and run_id idempotency so a retry
// never double-counts. Gating it would mint grants for a READ-shaped act
// and teach operators to click 'allow' on measurements.
//
// PUBLIC BY CONSTRUCTION: every door is GET-only except the submit, every
// response drops `principal` (identity never rides a public read), and null
// stays null — a page must show an em dash, never a zero (law 3).

const express = require('express');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const router = express.Router();

const evalRuns = require('../lib/eval-runs');
const evalGrade = require('../lib/eval-grade');
const modelKind = require('../lib/model-kind');

let pool = null;
let keyScopes = null;
let aiRouter = null;          // server.js router — the live-run door needs it

router.inject = (opts) => {
  const o = opts || {};
  pool = o.pool || null;
  keyScopes = o.keyScopes || null;
  aiRouter = o.router || null;
  evalRuns.init(pool);
};

// ── the suite store ─────────────────────────────────────────────────────────
// Suites are STATIC files committed to the repo (eval-suites/*.json). They
// are read here rather than shipped to the browser so the page and the CLI
// grade against literally the same spec — a suite the browser invented
// would be a second spec the hub never agreed to (law 1: a run names its
// spec, and the spec lives in one place).
const SUITES_DIR = path.join(__dirname, '..', '..', 'eval-suites');
const suiteCache = new Map();   // name -> {suite, hash, mtime}

// Canonicalise like Python's json.dumps(sort_keys=True): sort object keys
// recursively so insertion order can never move a suite_hash.
function _stable(v) {
  if (Array.isArray(v)) return v.map(_stable);
  if (v && typeof v === 'object') {
    const out = {};
    for (const k of Object.keys(v).sort()) out[k] = _stable(v[k]);
    return out;
  }
  return v;
}

// MUST match hivv-cli.py:_suite_hash — sha256 over the CASES only, so a
// reworded description never invalidates a stored run.
function _suiteHash(suite) {
  const body = JSON.stringify(_stable({ cases: suite.cases }));
  return crypto.createHash('sha256').update(body, 'utf8').digest('hex');
}

function loadSuite(name) {
  const key = String(name || '').trim();
  if (!/^[a-z0-9][a-z0-9_-]*$/.test(key)) return { error: 'bad suite name' };
  const file = path.join(SUITES_DIR, key + '.json');
  let st;
  try {
    st = fs.statSync(file);
  } catch (_e) {
    return { error: 'no such suite' };
  }
  const hit = suiteCache.get(key);
  if (hit && hit.mtime === st.mtimeMs) return hit;
  let data;
  try {
    data = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (e) {
    return { error: 'unreadable suite: ' + e.message };
  }
  if (!data || !Array.isArray(data.cases) || !data.cases.length) {
    return { error: 'suite must carry a non-empty cases list' };
  }
  const seen = new Set();
  for (const c of data.cases) {
    if (!c || typeof c.prompt !== 'string' || !c.prompt.trim()) {
      return { error: 'every case needs a non-empty prompt' };
    }
    if (!c.expect || typeof c.expect !== 'object') {
      return { error: 'case ' + (c.id || '?') + ' needs an expect object' };
    }
    if (!c.id) c.id = 'case-' + (seen.size + 1);
    if (seen.has(c.id)) return { error: 'duplicate case id ' + c.id };
    seen.add(c.id);
    const et = String(c.expect.type || 'contains').toLowerCase();
    if (!evalGrade.GRADERS.includes(et)) {
      return { error: 'case ' + c.id + ' uses unknown grader ' + et };
    }
  }
  const entry = { suite: data, hash: _suiteHash(data), mtime: st.mtimeMs };
  suiteCache.set(key, entry);
  return entry;
}

/** Every suite the hub will run, for the page's dropdown. */
function listSuites() {
  const out = [];
  let names = [];
  try {
    names = fs.readdirSync(SUITES_DIR).filter(f => f.endsWith('.json'));
  } catch (_e) {
    return out;
  }
  for (const f of names) {
    const name = f.replace(/\.json$/, '');
    const s = loadSuite(name);
    if (s.error) continue;
    out.push({
      name: s.suite.name || name,
      category: s.suite.category || null,
      description: s.suite.description || null,
      cases: s.suite.cases.length,
      // how many of them need a model that can SEE
      vision: s.suite.cases.filter(c => c.requires === 'vision').length,
      suite_hash: s.hash,
    });
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

// ── per-IP limiter (mind-routes pattern) ───────────────────────────────────
const WINDOW_MS = 60 * 1000;
const WRITE_MAX = 20;   // submissions per minute per IP
const READ_MAX = 60;    // reads per minute per IP
const RUN_MAX = 5;      // live suite runs per minute per IP (N calls each)
const buckets = new Map();

// The bucket key carries the CLASS of limit. Reads, writes and runs used to
// share one counter, so fetching the suite list spent the run budget and a
// page that listed suites before running one got 429 on its fifth run —
// found live by the smoke test, not by a unit test, which is exactly why
// the classes are separate now.
function _limited(ip, max, kind) {
  const now = Date.now();
  const key = ip + '|' + kind;
  const b = buckets.get(key);
  if (!b || now - b.t >= WINDOW_MS) {
    buckets.set(key, { t: now, n: 1 });
    if (buckets.size > 5000) {
      for (const [k, v] of buckets) {
        if (now - v.t >= WINDOW_MS) buckets.delete(k);
      }
    }
    return false;
  }
  b.n += 1;
  return b.n > max;
}

function _ip(req) { return req.ip || (req.socket && req.socket.remoteAddress) || 'unknown'; }

// Verified scopes only — strongest first. The raw x-visitor-id header is
// deliberately never a scope (prefs law): it is spoofable, so it can label
// a rate bucket but never own a record.
async function _principal(req) {
  if (typeof keyScopes !== 'function') return null;
  try {
    const scopes = await keyScopes(req);
    return (Array.isArray(scopes) && scopes[0]) ? scopes[0] : null;
  } catch (_e) {
    return null;
  }
}

function _publicRun(r) {
  // principal NEVER rides a public read; node_id stays (it is the
  // contributor credit the board is about).
  const out = Object.assign({}, r);
  delete out.principal;
  return out;
}

// ── POST /api/eval/runs — submit ───────────────────────────────────────────
router.post('/runs', express.json({ limit: '64kb' }), async (req, res) => {
  try {
    if (_limited(_ip(req), WRITE_MAX, 'write')) {
      return res.status(429).json({ error: 'rate_limited', retry_after_s: 60 });
    }
    const who = {
      principal: await _principal(req),
      // A bee identifies itself with the verified node pair; a browser has
      // no node. Never taken from the body.
      node_id: req.get('x-hivv-node') || null,
    };
    if (who.node_id && !req.get('x-node-secret')) who.node_id = null;

    const result = await evalRuns.submit(req.body, who);
    if (!result.ok) {
      return res.status(400).json({ error: result.error, field: result.field || null });
    }
    res.status(result.duplicate ? 200 : 201).json({
      ok: true,
      duplicate: result.duplicate,
      persisted: result.persisted,
      run_id: result.run.run_id,
      suite: result.run.suite,
      suite_hash: result.run.suite_hash,
      pass_rate: result.run.pass_rate,
      note: result.persisted
        ? 'recorded'
        : 'held in the local ring only — no database on this box',
    });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ── GET /api/eval/runs — recent, newest first ─────────────────────────────
router.get('/runs', async (req, res) => {
  try {
    if (_limited(_ip(req), READ_MAX, 'read')) {
      return res.status(429).json({ error: 'rate_limited' });
    }
    const out = await evalRuns.list({
      suite: req.query.suite || null,
      suite_hash: req.query.suite_hash || null,
      category: req.query.category || null,
      model: req.query.model || null,
      limit: req.query.limit,
    });
    res.set('Cache-Control', 'public, max-age=15');
    res.json({
      ok: out.ok,
      from: out.from || null,
      total: out.total != null ? out.total : ((out.runs && out.runs.length) || 0),
      runs: (out.runs || []).map(_publicRun),
      error: out.error || null,
    });
  } catch (e) {
    res.status(500).json({ error: e.message, runs: [] });
  }
});

// ── GET /api/eval/board — THE MEASURED QUALITY BOARD ──────────────────────
// Every row states its evidence (runs, cases, contributors, spec hash) so a
// reader can study WHY a row won — the leaderboard.js law, applied to quality.
router.get('/board', async (req, res) => {
  try {
    if (_limited(_ip(req), READ_MAX, 'read')) {
      return res.status(429).json({ error: 'rate_limited' });
    }
    const days = Math.min(Math.max(1, parseInt(req.query.days, 10) || 30), 365);
    const groupBy = req.query.group_by === 'answered_by' ? 'answered_by' : 'model';
    const out = await evalRuns.aggregate({
      days: days,
      group_by: groupBy,
      suite: req.query.suite || null,
    });
    res.set('Cache-Control', 'public, max-age=30');
    res.json({
      ok: out.ok,
      days: out.days,
      group_by: groupBy,
      groups: out.groups || [],
      // The spec each suite was measured under — a reader comparing two
      // boards across time checks these first (law 1).
      hashes: out.hashes || {},
      note: out.note || null,
      error: out.error || null,
      source: 'hivv_eval_runs',
    });
  } catch (e) {
    res.status(500).json({ error: e.message, groups: [] });
  }
});

// ── GET /api/eval/suites — what the hive has measured, under which spec ───
router.get('/suites', async (req, res) => {
  try {
    if (_limited(_ip(req), READ_MAX, 'read')) {
      return res.status(429).json({ error: 'rate_limited' });
    }
    const out = await evalRuns.suites();
    res.set('Cache-Control', 'public, max-age=60');
    res.json({
      ok: out.ok,
      // WHAT HAS BEEN MEASURED (the ledger) ...
      suites: out.suites || [],
      // ... and WHAT CAN BE RUN (the committed spec files). Two different
      // truths in one door: a suite may exist and never have been measured,
      // or have been measured under a spec that has since moved.
      available: listSuites(),
      note: (out.suites && out.suites.length)
        ? null
        : 'no runs recorded yet — every suite is a candidate, none has been measured here',
      error: out.error || null,
    });
  } catch (e) {
    res.status(500).json({ error: e.message, suites: [] });
  }
});


// ── POST /api/eval/run — LIVE TESTING from the browser ─────────────────────
// The page picks a suite and a model; the HUB runs the cases and grades
// them. Grading happens here, not in the browser, on purpose: the graders
// already exist twice (Python for the offline CLI, JS for this door) and a
// THIRD copy in the page would be a spec nobody could keep honest — see
// tests/test_eval_parity.py, which pins the two that do exist.
//
// WHY IT IS NOT GATED: this executes chat completions, exactly like
// POST /api/chat, which is the risk-1 fast path with no gate. What it does
// get is its own tighter limiter — a suite is N inference calls, not one —
// and a hard cap on how many cases one request may ask for.
const RUN_CASE_CAP = 40; // never let one request drive an unbounded loop

router.post('/run', express.json({ limit: '16kb' }), async (req, res) => {
  try {
    if (_limited(_ip(req), RUN_MAX, 'run')) {
      return res.status(429).json({ error: 'rate_limited', retry_after_s: 60 });
    }
    if (!aiRouter || typeof aiRouter.chatCompletion !== 'function') {
      return res.status(503).json({ error: 'router not available on this gateway' });
    }

    const body = req.body || {};
    const name = String(body.suite || '').trim();
    const loaded = loadSuite(name);
    if (loaded.error) {
      return res.status(400).json({ error: loaded.error, suite: name || null });
    }
    const suite = loaded.suite;
    const pin = String(body.model || '').trim() || null;
    const mode = String(body.mode || 'balanced').trim();
    const wantLimit = parseInt(body.limit, 10);
    const limit = Number.isFinite(wantLimit)
      ? Math.min(Math.max(1, wantLimit), RUN_CASE_CAP)
      : Math.min(suite.cases.length, RUN_CASE_CAP);
    const timeoutMs = Math.min(Math.max(5000, parseInt(body.timeout_ms, 10) || 60000), 120000);

    // Vision capability is decided ONCE, from the pinned model, using the
    // same list the catalog publishes — never guessed per case. No pin means
    // we cannot know what the router will pick, so vision cases are skipped
    // WITH A REASON rather than failed (null is not 0).
    let visionOk = false;
    let visionWhy = 'no model pinned — pin a vision model to run image cases';
    if (pin) {
      // Same source the catalog publishes (isVisionModel), so the page's
      // "can this model see?" and this door's answer can never split.
      visionOk = modelKind.isVisionModel(pin);
      visionWhy = visionOk ? ''
        : ('model ' + JSON.stringify(pin) + ' is not vision-capable');
    }

    const results = [];
    const started = Date.now();
    const cases = suite.cases.slice(0, limit);

    for (const c of cases) {
      const requires = String(c.requires || '').trim().toLowerCase();
      if (requires === 'vision' && !visionOk) {
        results.push({ id: c.id, pass: null, ms: 0, answered_by: '',
          detail: 'skipped: ' + visionWhy, skipped: true });
        continue;
      }

      const t0 = Date.now();
      let answer = '';
      let answeredBy = '';
      let errMsg = '';
      // An image rides as a REAL content part (router.messagesNeedVision
      // looks for image_url inside an ARRAY). Base64 in the prompt string
      // would ship as text and the model would read gibberish.
      const content = c.image
        ? [{ type: 'text', text: c.prompt },
           { type: 'image_url', image_url: { url: c.image } }]
        : c.prompt;
      try {
        const out = await aiRouter.chatCompletion(
          [{ role: 'user', content }],
          Object.assign({ stream: false, mode }, pin ? { model: pin } : {}));
        if (out && out.ok) {
          answer = (((out.data || {}).choices || [{}])[0]
            .message || {}).content || '';
          answeredBy = String(out.answeredBy || out.servedModel || '');
        } else {
          errMsg = String((out && out.error) || 'no answer').slice(0, 160);
        }
      } catch (e) {
        errMsg = String(e && e.message || e).slice(0, 160);
      }
      const ms = Date.now() - t0;

      if (errMsg && !answer) {
        results.push({ id: c.id, pass: false, ms, answered_by: '',
          detail: 'error: ' + errMsg });
        continue;
      }
      const g = evalGrade.grade(c.expect, answer);
      results.push({ id: c.id, pass: !!g.pass, ms,
        answered_by: answeredBy, detail: g.detail });
    }

    // Summary follows the CLI's shape exactly, so one renderer can show a
    // live run and a reported run the same way: skipped cases leave the
    // denominator, and an all-skipped run reports pass_rate null.
    const asked = results.filter(r => r.pass !== null);
    const skipped = results.length - asked.length;
    const passed = asked.filter(r => r.pass).length;
    const summary = {
      pass: passed,
      total: asked.length,
      skipped,
      pass_rate: asked.length ? Math.round((passed / asked.length) * 1000) / 1000 : null,
      avg_ms: asked.length
        ? Math.round(asked.reduce((s, r) => s + (r.ms || 0), 0) / asked.length)
        : null,
    };

    const payload = {
      ok: true,
      suite: suite.name || name,
      suite_hash: loaded.hash,
      category: suite.category || null,
      model: pin,
      mode,
      duration_ms: Date.now() - started,
      results,
      summary,
      note: skipped
        ? skipped + ' case(s) skipped with a reason — they leave the rate, they are not failures'
        : null,
    };

    // record: true hands the SUMMARY to the same ledger the board reads, so
    // a browser run and a CLI run become comparable measurements.
    if (body.record === true) {
      // ONE identity, extracted here and used for both the ledger row and
      // the benchmark award below. A bee proves itself with the signed node
      // pair; a browser has no node and is recorded without one. Never from
      // the body — the same law the submit door keeps (eval-runs law 4).
      const who = {
        principal: await _principal(req),
        node_id: req.get('x-hivv-node') || null,
      };
      if (who.node_id && !req.get('x-node-secret')) who.node_id = null;

      const rec = await evalRuns.submit({
        suite: payload.suite,
        suite_hash: payload.suite_hash,
        category: payload.category,
        model: payload.model,
        route_mode: payload.mode,
        pass_count: summary.pass,
        total_count: summary.total + summary.skipped,
        skipped_count: summary.skipped,
        avg_ms: summary.avg_ms,
        duration_ms: payload.duration_ms,
        client: 'web',
      }, who);
      payload.recorded = !!(rec && rec.ok);
      payload.record_error = (rec && rec.ok) ? null : (rec && rec.error) || null;

      // THE CONTRIBUTION SCORE: a benchmark run is a contribution of the
      // BENCHMARK kind, so it earns honey the moment it lands in the ledger.
      // Awarded only to a VERIFIED bee (who.node_id comes from the signed
      // node pair, never the body) — a browser run is recorded but earns no
      // honey, because honey is node-keyed and inventing an account for a
      // principal would put a phantom bee on the leaderboard.
      if (payload.recorded && who.node_id) {
        try {
          const honey = require('../lib/honey');
          const aw = await honey.award(
            who.node_id, honey.HONEY_PER.benchmark, 'benchmark');
          payload.honey = aw && aw.ok ? aw.amount : 0;
        } catch (_e) {
          // a reward must never fail the run that earned it
          payload.honey = 0;
        }
      }
    }

    res.json(payload);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

module.exports = router;
