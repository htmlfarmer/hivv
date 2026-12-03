// S12 — route verdict features (HIVV_BACKLOG.md §S): the factor vector was
// computed per candidate and then THROWN AWAY — only the order survived —
// so "why THIS bee" was answerable in the dry-run but never after the fact.
// The winner's {score, factors} now rides the request's own options to the
// provenance ledger's existing metadata column (no migration: buildRow
// already JSON-stringifies input.metadata).
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const AIRouter = require('../lib/router');
const prov = require('../lib/request-provenance');
const routeFactors = require('../lib/route-factors');

// Same neutralizer as route-prefs.test.js: the constructor starts a 10s
// monitor that would keep this test process alive forever.
AIRouter.prototype.startSpareTimeMonitor = function () {};

const REPO = path.join(__dirname, '..', '..');
const routerSrc = fs.readFileSync(path.join(REPO, 'api', 'lib', 'router.js'), 'utf8');
const serverSrc = fs.readFileSync(path.join(REPO, 'api', 'server.js'), 'utf8');

// ── _orderByMode keeps the verdict, not just the order ─────────────────────

test('_orderByMode stashes the scored rows on THIS request options', async () => {
    const rt = new AIRouter();
    const t1 = { url: 'http://a', name: 'a' };
    const t2 = { url: 'http://b', name: 'b' };
    const rows = [
        { t: t2, score: 9.1, dbg: { node: 'b', factors: { latency: 0.9, speed: 0.8 } } },
        { t: t1, score: 5.0, dbg: { node: 'a', factors: { latency: 0.4, speed: 0.3 } } },
    ];
    rt._scoreTargets = async () => rows;
    const opts = {};
    const out = await rt._orderByMode([t1, t2], 'balanced', opts);
    assert.deepStrictEqual(out, [t2, t1], 'order still comes from the score');
    assert.strictEqual(opts._scored, rows, 'the verdict itself must survive');
});

test('_orderByMode does NOT leak rows between requests', async () => {
    const rt = new AIRouter();
    const t1 = { url: 'http://a', name: 'a' };
    const t2 = { url: 'http://b', name: 'b' };
    rt._scoreTargets = async (targets) => targets.map((t, i) => ({ t, score: 10 - i, dbg: { factors: {} } }));
    const first = {};
    await rt._orderByMode([t1, t2], 'balanced', first);
    const second = {};
    await rt._orderByMode([t1, t2], 'balanced', second);
    assert.strictEqual(first._scored.length, 2);
    assert.strictEqual(second._scored.length, 2);
    assert.notStrictEqual(first._scored, second._scored, 'options is per-request — never a shared stash');
});

// ── _winnerFactors: the honest null ────────────────────────────────────────

test('_winnerFactors returns {score, factors} for the chosen target', () => {
    const rt = new AIRouter();
    const win = { url: 'http://b', name: 'b' };
    const other = { url: 'http://a', name: 'a' };
    const opts = { _scored: [
        { t: win, score: 87.654321, dbg: { factors: { latency: 0.912, speed: 0.8 } } },
        { t: other, score: 12, dbg: { factors: { latency: 0.2, speed: 0.1 } } },
    ] };
    const v = rt._winnerFactors(opts, win);
    assert.strictEqual(v.score, 87.65, 'score rounded to 2dp (JSON noise, not false precision)');
    assert.strictEqual(v.factors.latency, 0.912, 'factors keep their 3dp rounding from _scoreTargets');
    // the OTHER candidate's vector must never be readable as the winner's
    const w2 = rt._winnerFactors(opts, other);
    assert.strictEqual(w2.factors.latency, 0.2);
});

test('_winnerFactors is null — not zeros — when nothing scored', () => {
    const rt = new AIRouter();
    const t = { url: 'http://x' };
    // relay / custom endpoint / <2 candidates: the vector was never computed.
    // null means "no data"; an all-zero vector would read as a MEASURED worst.
    assert.strictEqual(rt._winnerFactors({}, t), null, 'no _scored at all');
    assert.strictEqual(rt._winnerFactors({ _scored: null }, t), null);
    assert.strictEqual(rt._winnerFactors({ _scored: [{ t: { url: 'http://y' }, score: 1, dbg: {} }] }, t), null, 'target not among the scored');
    assert.strictEqual(rt._winnerFactors({ _scored: [{ t, score: 1 }] }, t), null, 'row without dbg');
    assert.strictEqual(rt._winnerFactors(null, t), null, 'null options must not throw');
});

// ── the ledger side: metadata carries the vector ───────────────────────────

test('buildRow persists route_factors inside the existing metadata column', () => {
    const vf = { score: 87.65, factors: { latency: 0.912, speed: 0.8, cost: 1 } };
    const row = prov.buildRow({ endpoint: '/api/chat', metadata: { route_factors: vf } });
    const md = JSON.parse(row.metadata);
    assert.deepStrictEqual(md.route_factors, vf, 'byte-exact round trip through the JSONB payload');
});

test('buildRow with no verdict still writes an empty object (no schema drift)', () => {
    const row = prov.buildRow({ endpoint: '/api/chat' });
    assert.deepStrictEqual(JSON.parse(row.metadata), {});
});

// ── the plumbing is on every path that can carry a verdict ────────────────

test('source contract: the verdict reaches BOTH chatCompletion tails', () => {
    // one seam, two returns (stream + non-stream) — if either loses the
    // field, half the ledger silently goes back to "unanswerable".
    const hits = routerSrc.match(/routeFactors: res\.routeFactors \|\| null/g) || [];
    assert.ok(hits.length >= 2, `both tails must pass routeFactors (found ${hits.length})`);
    assert.ok(routerSrc.includes('routeFactors: this._winnerFactors(options, local)'),
        'the direct path must attach the winner vector at its return');
    assert.ok(routerSrc.includes('options._scored = scored'),
        '_orderByMode must keep the scored rows, not just the order');
});

test('source contract: every provenance recorder threads the verdict through', () => {
    // three recordAsync bodies read it (v1 non-stream · v1 stream · _provRecord)
    const bodies = serverSrc.match(/metadata: \w+\.routeFactors \? \{ route_factors: \w+\.routeFactors \} : undefined/g) || [];
    assert.ok(bodies.length >= 3, `the three recorder sites must all pass it (found ${bodies.length})`);
    // and _provRecord's own body must read from extra (the /api/chat paths)
    assert.ok(serverSrc.includes('metadata: extra.routeFactors ? { route_factors: extra.routeFactors } : undefined'),
        '/api/chat provenance must read routeFactors from extra');
    // every success call site hands it over
    assert.ok(serverSrc.includes('routeFactors: data.routeFactors || null'), 'tool-loop answer site');
    assert.ok(serverSrc.includes('routeFactors: result.routeFactors || null'), 'stream success site');
    assert.ok(serverSrc.includes('routeFactors: lastRouteFactors'), 'max-rounds site');
});

test('the vector on the wire is the SAME shape _scoreTargets rounds', () => {
    // guard against a future refactor handing raw (unrounded) factors to the
    // ledger while the dry-run shows rounded ones — two surfaces, one truth.
    for (const k of routeFactors.FACTORS) {
        assert.equal(typeof k, 'string');
    }
    const rt = new AIRouter();
    const t = { url: 'http://z' };
    const rounded = {};
    for (const k of routeFactors.FACTORS) rounded[k] = 0.5;
    const v = rt._winnerFactors({ _scored: [{ t, score: 1, dbg: { factors: rounded } }] }, t);
    assert.deepStrictEqual(Object.keys(v.factors).sort(), [...routeFactors.FACTORS].sort(),
        'the persisted keys are exactly the factor vocabulary — no drift, no extras');
});
