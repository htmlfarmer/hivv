'use strict';

// api/lib/test-runner.js — THE HUB RUNS THE TESTS ITSELF.
//
// WHY THIS EXISTS
// ───────────────
// Invariant I3 says the BASELINE suite decides whether a change is good.
// The pipeline was only half-enforcing it: the hub pinned the suite's DIGEST
// to base_sha (so a proposer could not fake WHICH suite ran) but took the
// passed/failed COUNTS on trust — they came from the contributor's own
// machine. That is the difference between verified and asserted, and
// asserted is exactly what a self-modifying system cannot afford: the one
// thing the gate exists to check was the one thing nobody checked.
//
// So the hub checks it. It builds a scratch worktree at the proposal's base
// commit, applies the patch, and runs the tests the changed files map to
// (tests/TESTMAP.json — the same map hivv tests-for uses). Scoped tests are
// what make this affordable inside a gate: the full suite is minutes, the
// tests for the files you touched are seconds.
//
// HOUSE LAWS
// ──────────
//   * MEASURED, never reported. This module replaces a number someone else
//     gave us with one we watched happen.
//   * FAIL CLOSED. Cannot clone, patch does not apply, tests time out, no
//     mapping — all mean "we do not know", never "it passed".
//   * ALWAYS CLEAN UP. A worktree left in the production repo is a trap for
//     the next deploy, so removal runs in a finally.
//   * NO NETWORK. Nothing here reaches out, and nothing here needs to.

const { spawnSync } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const REPO_ROOT = path.join(__dirname, '..', '..');
const TESTMAP = path.join(REPO_ROOT, 'tests', 'TESTMAP.json');

const CFG = {
    defaultTimeoutMs: 180000,   // scoped tests; the full suite is minutes
    maxTimeoutMs: 600000,
};

function _run(cmd, args, opts = {}) {
    try {
        const r = spawnSync(cmd, args, {
            cwd: opts.cwd || REPO_ROOT,
            encoding: 'utf8',
            timeout: opts.timeout || 60000,
            maxBuffer: 16 * 1024 * 1024,
            env: { ...process.env, ...(opts.env || {}) },
        });
        const msg = r.error ? String(r.error.message) : '';
        return {
            ok: r.status === 0,
            status: r.status,
            stdout: r.stdout || '',
            stderr: r.stderr || '',
            error: msg || null,
            timedOut: /ETIMEDOUT|timed out/i.test(msg),
        };
    } catch (e) {
        return { ok: false, status: null, stdout: '', stderr: '',
                 error: String(e.message), timedOut: false };
    }
}

function _sha256(s) {
    return crypto.createHash('sha256').update(String(s), 'utf8').digest('hex');
}

function sysPython() {
    // NOT process.execPath — that is whatever binary is running THIS module,
    // which on the gateway is node. The verifier shells out to pytest, so it
    // needs an actual Python.
    return process.env.HIVV_PYTHON || 'python3';
}

// ── which tests cover these files? ─────────────────────────────────────────

// tests/TESTMAP.json is built by static analysis: {sources: {file: [tests]}}.
// The map UNDER-claims by design (a runtime-computed path is invisible to
// static analysis), so an empty result is NEVER "you are fine" — it means we
// could not scope, and the caller must run the full suite rather than trust
// a silent pass.
function scopedTestsFor(files) {
    let map;
    try {
        map = JSON.parse(fs.readFileSync(TESTMAP, 'utf8'));
    } catch (_e) {
        return { tests: null, reason: 'tests/TESTMAP.json unreadable' };
    }
    const sources = (map && map.sources) || {};
    const out = new Set();
    let hits = 0;
    for (const f of files || []) {
        const norm = String(f || '').replace(/^\.\//, '').replace(/^\/+/, '');
        if (!norm) continue;
        // exact, then directory prefix (a test mapping to "api/" covers
        // anything inside it — the same rule tests-for prints as via api/).
        if (Array.isArray(sources[norm])) {
            hits++;
            for (const t of sources[norm]) out.add(t);
            continue;
        }
        const dir = norm.split('/').slice(0, -1).join('/');
        if (dir && Array.isArray(sources[dir])) {
            hits++;
            for (const t of sources[dir]) out.add(t);
        }
    }
    return { tests: [...out].sort(), hits };
}

// ── the scratch worktree ───────────────────────────────────────────────────

function _worktreeAdd(baseSha) {
    let dir;
    try {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hivv-verify-'));
    } catch (e) {
        return { ok: false, reason: 'no temp dir: ' + String(e.message).slice(0, 200) };
    }
    const r = _run('git', ['worktree', 'add', '--detach', dir, baseSha]);
    if (!r.ok) {
        try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_e) { /* best effort */ }
        return { ok: false, reason: (r.error || r.stderr || r.stdout ||
                                     'git worktree add failed').trim().slice(0, 300) };
    }
    // node_modules is not in git, so a fresh worktree has none — and a test
    // that requires a dependency then dies at LOAD time (85ms, file-level),
    // which reads as a failing suite rather than a missing install. Link the
    // production install in: the code under test is the patch, the deps are
    // the same ones this gateway runs on.
    try {
        const real = path.join(REPO_ROOT, 'api', 'node_modules');
        const link = path.join(dir, 'api', 'node_modules');
        if (fs.existsSync(real) && !fs.existsSync(link)) {
            fs.mkdirSync(path.dirname(link), { recursive: true });
            fs.symlinkSync(real, link, 'dir');
        }
    } catch (_e) { /* best effort — the suite may not need it */ }
    return { ok: true, dir };
}

function _worktreeRemove(dir) {
    if (!dir) return;
    try { _run('git', ['worktree', 'remove', '--force', dir], { timeout: 60000 }); }
    catch (_e) { /* best effort */ }
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_e) { /* best effort */ }
    // prune so the production repo never accumulates a stale worktree entry
    try { _run('git', ['worktree', 'prune'], { timeout: 30000 }); }
    catch (_e) { /* best effort */ }
}

function _applyPatch(dir, patch) {
    const p = path.join(dir, '.hivv-proposal.patch');
    try {
        fs.writeFileSync(p, String(patch || ''), 'utf8');
        const r = _run('git', ['apply', '--whitespace=nowarn', p], { cwd: dir });
        if (!r.ok) {
            return { ok: false, reason: 'the patch does not apply to base_sha: '
                + (r.stderr || r.stdout || r.error || '').trim().slice(0, 300) };
        }
        return { ok: true };
    } catch (e) {
        return { ok: false, reason: 'could not write the patch: '
            + String(e.message).slice(0, 200) };
    } finally {
        try { fs.rmSync(p, { force: true }); } catch (_e) { /* best effort */ }
    }
}

// The names of the tests that failed, so LIVE ones can be told apart.
// node prints TAP ("not ok 5 - name") when piped and a spec line
// ("✖ name") on a TTY.
function _parseNodeFailures(out) {
    const names = [];
    const tap = /(?:^|\n)not ok \d+ - (.+)$/gm;
    let m;
    while ((m = tap.exec(out)) !== null) names.push(m[1].trim());
    const spec = /(?:^|\n)\s*✖\s+(.+)$/gm;
    while ((m = spec.exec(out)) !== null) {
        const n = m[1].trim();
        if (!names.includes(n)) names.push(n);
    }
    return names;
}

// A LIVE test drives the RUNNING gateway, which does not have this patch —
// so it measures production, not the change. Counting it against the patch is
// a false negative, and skipping it silently would be a lie; they are
// reported separately instead.
function _isLiveTest(name) {
    return /^\s*LIVE[:\s]/i.test(String(name || ''));
}

// node --test prints TAP ("# pass 31") when piped and a spec summary
// ("ℹ pass 31") on a TTY — accept either rather than guessing which.
function _parseNodeCounts(out) {
    const pick = (re) => {
        const m = re.exec(out);
        return m ? Number(m[1]) : 0;
    };
    return {
        passed: pick(/(?:^|\n)\s*#?\s*(?:✔|ℹ)?\s*pass\s+(\d+)/) || pick(/(\d+)\s+passed/),
        failed: pick(/(?:^|\n)\s*#?\s*(?:✖|ℹ)?\s*fail\s+(\d+)/) || pick(/(\d+)\s+failed/),
        errors: pick(/(?:^|\n)\s*#?\s*error\s+(\d+)/),
        skipped: pick(/(?:^|\n)\s*#?\s*(?:↓|ℹ)?\s*skipped\s+(\d+)/),
    };
}

function _parseCounts(out) {
    const passed = /(\d+)\s+passed/.exec(out);
    const failed = /(\d+)\s+failed/.exec(out);
    const errors = /(\d+)\s+error/.exec(out);
    const skipped = /(\d+)\s+skipped/.exec(out);
    return {
        passed: passed ? Number(passed[1]) : 0,
        failed: failed ? Number(failed[1]) : 0,
        errors: errors ? Number(errors[1]) : 0,
        skipped: skipped ? Number(skipped[1]) : 0,
    };
}

// ── THE ENTRY POINT ────────────────────────────────────────────────────────

// Run a proposal's tests ON THE HUB, against base_sha + the patch.
// Returns {verified, green?, measured?, reason?, can_full?}.
async function runProposalTests({ baseSha, patch, files, full = false, timeoutMs } = {}) {
    const timeout = Math.min(Math.max(Number(timeoutMs) || CFG.defaultTimeoutMs, 1000),
                             CFG.maxTimeoutMs);

    if (!baseSha || !/^[0-9a-f]{7,64}$/i.test(String(baseSha))) {
        return { verified: false, reason: 'a base commit sha is required to verify' };
    }
    if (!patch || !String(patch).trim()) {
        return { verified: false, reason: 'a patch is required to verify' };
    }

    // Scope first: this is what makes the check affordable inside a gate.
    let testTargets = [];
    let scoped = false;
    if (!full) {
        const s = scopedTestsFor(files);
        if (s.reason) {
            return { verified: false, reason: s.reason, can_full: true };
        }
        testTargets = s.tests || [];
        scoped = true;
        if (!testTargets.length) {
            return {
                verified: false,
                can_full: true,
                reason: 'the changed files map to no tests (the map under-claims) — '
                    + 'run the full suite instead of trusting a silent pass',
            };
        }
    }

    let wt = null;
    try {
        wt = _worktreeAdd(baseSha);
        if (!wt.ok) {
            return { verified: false,
                     reason: 'could not build a scratch checkout: ' + wt.reason };
        }

        const applied = _applyPatch(wt.dir, patch);
        if (!applied.ok) return { verified: false, reason: applied.reason };

        // TESTMAP maps a source to BOTH api/tests/*.test.js (node) and
        // tests/*.py (pytest) — one file can cover both languages. Feeding a
        // .js file to pytest collects nothing and reports a silent zero, so
        // the two runners are split and their results combined.
        const targets = scoped ? testTargets : ['tests/'];
        const jsTargets = targets.filter(t => /\.js$/.test(t));
        const pyTargets = targets.filter(t => !/\.js$/.test(t));

        const groups = [];
        if (jsTargets.length) {
            groups.push({ lang: 'node', cmd: 'node', args: ['--test', ...jsTargets] });
        }
        if (pyTargets.length || (!jsTargets.length && !scoped)) {
            groups.push({ lang: 'pytest', cmd: sysPython(),
                          args: ['-m', 'pytest', ...(pyTargets.length ? pyTargets : ['tests/']), '-q'] });
        }
        if (!groups.length) {
            return { verified: false, can_full: true,
                     reason: 'no runnable test targets were mapped' };
        }

        let passed = 0, failed = 0, errors = 0, skipped = 0;
        const ran = [];
        const liveFailures = [];
        const offlineFailures = [];
        for (const g of groups) {
            const r = _run(g.cmd, g.args, {
                cwd: wt.dir,
                timeout,
                env: { PYTHONDONTWRITEBYTECODE: '1' },
            });
            if (r.timedOut) {
                return { verified: false, timed_out: true,
                         reason: 'the ' + g.lang + ' tests did not finish within '
                             + Math.round(timeout / 1000) + 's' };
            }
            if (r.error && r.status === null) {
                return { verified: false,
                         reason: 'could not run the ' + g.lang + ' tests: ' + r.error };
            }
            const out = (r.stdout || '') + '\n' + (r.stderr || '');
            const c = g.lang === 'node' ? _parseNodeCounts(out) : _parseCounts(out);
            if (g.lang === 'node' && c.failed) {
                for (const n of _parseNodeFailures(out)) {
                    if (_isLiveTest(n)) liveFailures.push(n);
                    else offlineFailures.push(n);
                }
            }
            passed += c.passed; failed += c.failed;
            errors += c.errors; skipped += c.skipped;
            ran.push({ lang: g.lang, command: g.cmd + ' ' + g.args.join(' '),
                       exit: r.status, ...c });
        }

        // Not green unless something actually RAN. A suite that collected
        // nothing is not a suite that passed. LIVE failures are excluded from
        // the decision (they measure production, not this patch) but are
        // reported — never dropped.
        const green = failed - liveFailures.length === 0 && errors === 0
            && passed > 0;

        return {
            verified: true,
            green,
            measured: {
                passed, failed, errors, skipped, scoped, runs: ran,
                // These measure production, not the patch — reported, never
                // counted against green, never silently dropped.
                live_failures: liveFailures,
                offline_failures: offlineFailures,
                targets,
                // Bound to THESE bytes: what actually ran, not what was claimed.
                run_sha256: _sha256(String(baseSha) + '|' + _sha256(patch)
                    + '|' + targets.join(',')),
            },
            reason: green ? null
                : (failed + ' failed, ' + errors + ' error(s)'
                    + (passed === 0 ? ', nothing collected' : '')),
        };
    } catch (e) {
        return { verified: false,
                 reason: 'verifier error: ' + String(e.message).slice(0, 200) };
    } finally {
        if (wt && wt.dir) _worktreeRemove(wt.dir);
    }
}

module.exports = { runProposalTests, scopedTestsFor, _parseCounts, CFG };
