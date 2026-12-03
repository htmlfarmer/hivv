// api/lib/llm-health.js — "your LLM is advertised, but it can never answer"
//
// WHY THIS EXISTS (ishq, 2026-12-03): `hivv nodes` listed
// `google_gemma-3-4b-it-Q4_K_M.gguf` as a serving model on ishq. It was
// serving — on 127.0.0.1, in four 1024-token slots. Every other bee got
// "connection refused" (the router logged "Local ishq:8080 … failed: fetch
// failed"), and every request that did land 400'd against a slot smaller
// than the hub's own ~2100-token toolkit briefing. The advertisement and the
// truth disagreed, and NOTHING said so: the facts were all present —
// `ctx_slot: 1024` was printed in the nodes table the whole time — but no
// code ever turned them into a sentence with a command to paste.
//
// ONE source of truth for that sentence, two halves:
//   · the BEE knows its own bind (only it can read `ss` for its own box) and
//     ships it in the heartbeat as `llm_issues`;
//   · the HUB knows the slot geometry from `local_models`, which every
//     heartbeat already carries — so a bee running an OLD agent still gets
//     diagnosed for the half the hub can see.
//
// Nothing here throws, nothing here fetches, and a fact we do not have is
// never rendered as a fact we do: no data → no issue, never a fabricated one.

// Smallest per-slot context that can hold a real request. Kept in lockstep
// with the CLI's `_AGENT_TOOLKIT_FLOOR` (measured 4702 tokens for an OpenCode
// session on yalla 2026-11-27; hivv's own toolkit is ~2.9k). tests assert
// the two constants agree.
const AGENT_TOOLKIT_FLOOR = 5000;

// Two floors, because they are two different claims. hivv's own chat payload
// is ~2116 tokens of toolkit (schemas ~1845 + briefing ~271), so a slot under
// ~2900 cannot serve a SINGLE hub request; an agent session measured 4702 on
// yalla, so a slot under 5000 breaks agents while ordinary chat still works.
// khoji (4096) is the live case — telling it "every request 400s" would be
// false, and a detector that exaggerates gets ignored on the box that is sick.
const HIVV_TOOLKIT_FLOOR = 2900;

const MAX_ISSUES = 8;
const SEVERITIES = new Set(['high', 'medium', 'low']);
const CODE_RE = /^[a-z][a-z0-9_]{0,63}$/;

function _clip(v, n) {
    return String(v == null ? '' : v).replace(/\s+/g, ' ').trim().slice(0, n);
}

/**
 * The bee's OWN report, untrusted input: a compromised or buggy agent can
 * send anything, and this array is rendered to operators and published on a
 * public-ish door. Shape it, cap it, dedupe it — never echo it back raw.
 */
function sanitizeReported(list) {
    if (!Array.isArray(list)) return [];
    const out = [];
    const seen = new Set();
    for (const raw of list) {
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
        const code = _clip(raw.code, 64);
        if (!CODE_RE.test(code) || seen.has(code)) continue;
        const severity = SEVERITIES.has(raw.severity) ? raw.severity : 'medium';
        const evidence = _clip(raw.evidence, 240);
        const fix = _clip(raw.fix, 200);
        // A code with no evidence is a claim we cannot show anyone — drop it
        // rather than print an empty warning.
        if (!evidence) continue;
        seen.add(code);
        out.push({ code, severity, evidence, fix });
        if (out.length >= MAX_ISSUES) break;
    }
    return out;
}

/**
 * What the HUB can see for itself: a slot too small for the request the hub
 * is about to send. This is the half an OLD agent never reports — and the
 * half that made ishq's model look healthy in every table.
 */
function derivedFrom(node) {
    const out = [];
    const models = Array.isArray(node && node.local_models) ? node.local_models : [];
    const tooSmall = [];
    let worst = Infinity;
    for (const m of models) {
        if (!m || typeof m !== 'object') continue;
        const ctx = Number(m.ctx_slot);
        const slots = Number(m.slots);
        if (!Number.isFinite(ctx) || ctx <= 0) continue;      // ollama / unknown → no data
        if (ctx >= AGENT_TOOLKIT_FLOOR) continue;
        tooSmall.push(`${Number.isFinite(slots) && slots > 0 ? slots : 1}×${ctx}`);
        worst = Math.min(worst, ctx);
    }
    if (tooSmall.length) {
        const label = `slot(s) ${tooSmall.join(', ')} tokens`;
        const fix = 'hivv llm config --set np=1 --set ctx=8192 && hivv restart llm';
        out.push(worst < HIVV_TOOLKIT_FLOOR
            ? {
                code: 'llm_slot_too_small',
                severity: 'high',
                evidence: `${label} — smaller than hivv's own ~${HIVV_TOOLKIT_FLOOR}-token `
                    + 'toolkit, so EVERY request through the hub returns HTTP 400',
                fix,
            }
            : {
                code: 'llm_slot_too_small',
                severity: 'medium',
                evidence: `${label} — hivv chat fits, but an agent session needs `
                    + `~${AGENT_TOOLKIT_FLOOR}, so those requests return HTTP 400`,
                fix,
            });
    }
    return out;
}

/**
 * The full list for one node: the bee's report plus the hub's own reading,
 * deduped by code with the bee's richer evidence kept first (it knows the
 * bind; the hub only knows the number).
 */
function issuesFor(node) {
    const reported = sanitizeReported(node && node.llm_issues);
    const derived = derivedFrom(node);
    const seen = new Set(reported.map(i => i.code));
    const out = reported.slice();
    for (const d of derived) {
        if (seen.has(d.code)) continue;
        seen.add(d.code);
        out.push(d);
    }
    return out.slice(0, MAX_ISSUES);
}

module.exports = {
    AGENT_TOOLKIT_FLOOR,
    HIVV_TOOLKIT_FLOOR,
    sanitizeReported,
    derivedFrom,
    issuesFor,
};
