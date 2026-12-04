// tests/policy_scan.js — K3's no-bypass invariant, mechanically.
//
// The AGENTS.md prose lists where the policy gate sits (routeWithFailover ·
// execToolCall · /api/tools/:tool/invoke · /api/sandbox/exec) — a list in
// prose DRIFTS. This scans every mutating route registration (POST/PUT/
// PATCH/DELETE) in api/routes/*.js and api/server.js and reports any whose
// registration source carries NONE of the known gate/auth markers.
//
// Classification is deliberately SOURCE-SHAPED, not semantic: the whole
// registration call (every middleware arg + the handler) must mention a
// gate. That over-mentions on purpose — it is a tripwire for NEW doors, not
// a proof of existing ones. The allowlist (in test_policy_bypass.py) carries
// the reasoned exceptions.
//
// Output: JSON array of {file, line, method, path} findings on stdout.
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const acorn = require(path.join(__dirname, '..', 'api', 'node_modules', 'acorn'));

const REPO = path.join(__dirname, '..');
const MUTATING = new Set(['post', 'put', 'patch', 'delete']);

// Every mechanism this codebase actually uses to stop a request:
// the policy gate itself, the chat/tool doors that gate at entry, and the
// auth middlewares (admin/session/node-secret) that stand in for it on
// operator endpoints.
const GATE_MARKERS = [
    '.gate(',                 // policy.gate({...})
    'routeWithFailover',      // chat + capability envelopes gate at entry
    'chatCompletion',         // …via router.chatCompletion (continue/query doors)
    'execToolCall',           // the hub-side tool loop gates each call
    'requireAdmin',
    'requireAuth',
    'requireNodeSecret',
    'isAdminRequest',
    'isAdmin(',
    'verifyNodeSecret',
    'x-node-secret',
    'nodeSecret',
    'checkCsrf',
    'verifyCsrf',
    'HIVV_CONTROL_TOKEN',
    'controlToken',
    'signedCookies',
    'requireSession',
    'keyScopesOf',            // identity-scoped doors (prefs/mind/memory)
    'keyScopes(',             // …the same helper under its injected name
    'requireControlAuth',     // the control-token / admin-session middleware
    'readBeeProof',           // lib/bee-identity: the per-node secret proof
    'node-auth',              // lib/node-auth.js: adopt-when-absent + timing-safe verify
    'x-control-token',
    'CONTROL_TOKEN',
    'csrfValidate',
    'requireOperator',
    'requireLlmKey',
];

function registrations(file) {
    const src = fs.readFileSync(file, 'utf8');
    let ast;
    try {
        ast = acorn.parse(src, { ecmaVersion: 'latest', sourceType: 'script', locations: true });
    } catch (_e) {
        // server.js/routes are CommonJS scripts; if a file will not parse,
        // say so loudly instead of silently passing the invariant.
        return { error: `unparsable: ${path.relative(REPO, file)}` };
    }

    // ── two ways a gate is invisible in the registration line itself ──────
    // (1) MOUNT-LEVEL: control-routes does router.use((req,res,next) =>
    //     requireControlAuth(...)) once at the top — every mutating route in
    //     the file is covered and none of them SAY so.
    // (2) HELPER: tool-routes passes `handleInvoke`, whose body (defined
    //     elsewhere in the file) calls the gate. Resolve same-file
    //     function/const bindings and search THOSE bodies too.
    const fileLevelGate = [];
    const helperSrc = Object.create(null);
    const collect = (n) => {
        if (!n || typeof n !== 'object') return;
        if (Array.isArray(n)) { n.forEach(collect); return; }
        if (n.type === 'CallExpression' && n.callee && n.callee.type === 'MemberExpression'
            && n.callee.property && n.callee.property.name === 'use'
            && n.arguments.length >= 1 && n.arguments[0].type !== 'Literal') {
            fileLevelGate.push(src.slice(n.arguments[0].start, n.arguments[0].end));
        }
        // function foo(){} / const foo = () => {} / async function foo
        if (n.type === 'FunctionDeclaration' && n.id && n.id.name) {
            helperSrc[n.id.name] = src.slice(n.start, n.end);
        }
        if (n.type === 'VariableDeclarator' && n.id && n.id.type === 'Identifier' && n.init
            && (n.init.type === 'ArrowFunctionExpression' || n.init.type === 'FunctionExpression')) {
            helperSrc[n.id.name] = src.slice(n.init.start, n.init.end);
        }
        for (const k of Object.keys(n)) {
            if (k === 'loc') continue;
            collect(n[k]);
        }
    };
    collect(ast);

    // TRANSITIVE helper resolution: mind-routes' registration calls
    // _writeGate, whose body calls _gate, whose body calls policy.gate —
    // a one-hop search misses the gate two frames away. Fixed point: a
    // helper is "gated" when its body contains a marker OR names another
    // gated helper; iterate until nothing changes.
    const gatedName = Object.create(null);
    let changed = true;
    while (changed) {
        changed = false;
        for (const [name, body] of Object.entries(helperSrc)) {
            if (gatedName[name]) continue;
            if (GATE_MARKERS.some((m) => body.includes(m))) { gatedName[name] = true; changed = true; continue; }
            const idents = body.match(/[A-Za-z_$][A-Za-z0-9_$]*/g) || [];
            if (idents.some((i) => gatedName[i])) { gatedName[name] = true; changed = true; }
        }
    }

    const covered = (regSrc) => {
        if (GATE_MARKERS.some((m) => regSrc.includes(m))) return true;
        if (fileLevelGate.some((g) => GATE_MARKERS.some((m) => g.includes(m)))) return true;
        const idents = regSrc.match(/[A-Za-z_$][A-Za-z0-9_$]*/g) || [];
        return idents.some((i) => gatedName[i]);
    };

    const out = [];
    const walk = (node) => {
        if (!node || typeof node !== 'object') return;
        if (Array.isArray(node)) { node.forEach(walk); return; }
        if (node.type === 'CallExpression' && node.callee && node.callee.type === 'MemberExpression'
            && node.callee.property && MUTATING.has(node.callee.property.name)
            && node.arguments.length >= 1) {
            const first = node.arguments[0];
            let routePath = null;
            if (first.type === 'Literal' && typeof first.value === 'string') routePath = first.value;
            else if (first.type === 'TemplateLiteral' && first.expressions.length === 0
                && first.quasis.length === 1) routePath = first.quasis[0].value.raw;
            if (routePath != null) {
                out.push({
                    file: process.env.HIVV_SCAN_DIR ? path.basename(file) : path.relative(REPO, file),
                    line: node.loc.start.line,
                    method: node.callee.property.name.toUpperCase(),
                    path: routePath,
                    src: src.slice(node.start, node.end),
                });
            }
        }
        for (const k of Object.keys(node)) {
            if (k === 'loc') continue;
            walk(node[k]);
        }
    };
    walk(ast);
    // only the UNCOVERED registrations are findings
    return { registrations: out.filter((reg) => !covered(reg.src)) };
}

const files = [];
if (process.env.HIVV_SCAN_DIR) {
    // Fixture mode: scan a throwaway directory instead of the real routes —
    // the tests prove the tripwire can go red (an ungated route is caught)
    // and stay green (a gated one is not), on purpose-built files.
    const dir = process.env.HIVV_SCAN_DIR;
    for (const f of fs.readdirSync(dir)) if (f.endsWith('.js')) files.push(path.join(dir, f));
} else {
    const routesDir = path.join(REPO, 'api', 'routes');
    for (const f of fs.readdirSync(routesDir)) if (f.endsWith('.js')) files.push(path.join(routesDir, f));
    files.push(path.join(REPO, 'api', 'server.js'));
}

const findings = [];
const errors = [];
for (const f of files) {
    const r = registrations(f);
    if (r.error) { errors.push(r.error); continue; }
    for (const reg of r.registrations) {
        findings.push({ file: reg.file, line: reg.line, method: reg.method, path: reg.path });
    }
}
if (errors.length) {
    console.error(JSON.stringify({ errors }));
    process.exit(2);
}
console.log(JSON.stringify(findings, null, 1));
