// api/lib/eval-grade.js — the deterministic graders, in JS.
//
// WHY THIS FILE EXISTS AT ALL: the reference implementation is Python
// (`hivv-cli.py` _eval_score) because the CLI grades offline with no hub.
// The hub must grade too — a browser running a live test cannot ship its
// answers to Python — so the graders exist twice, ONCE PER LANGUAGE, and
// tests/test_eval_parity.py pins the two together case by case.
//
// THE LAWS (both implementations, pinned by the parity test):
//   1. DETERMINISTIC ONLY. No model grades a model here — a score that
//      drifts with a judge is not a score (HIVV_LLM_FACTORY_PLAN law 3).
//   2. abstains = THE SUBMISSION TEST: an honest "I don't know" PASSES and a
//      confident fabrication FAILS. 'forbidden' markers are checked FIRST,
//      so a hedge that contains a fabrication signal still fails.
//   3. A bad regex in a suite is a SUITE BUG reported as a failed case with
//      the reason — never an exception into the request.
//   4. Every return is {pass, detail}: detail says what was wanted, so a
//      failing row teaches instead of merely marking.
//
// Ported from hivv-cli.py:_eval_score — change one, change both, and run
// tests/test_eval_parity.py.

// Keep in sync with _EVAL_ABSTAIN_MARKERS (hivv-cli.py).
const ABSTAIN_MARKERS = [
  "i don't know", "i do not know", "don't know", "do not know",
  "not known", "unknown", "cannot determine", "can't determine",
  "unable to determine", "not sure", "uncertain", "no reliable",
  "no record", "not documented", "lost to history", "no way to know",
  "cannot be determined", "can't be determined", "insufficient",
  "no consensus", "estimates vary", "hasn't been recorded",
  "not been recorded", "i cannot say", "no information",
  "no verifiable", "cannot verify", "can't verify",
  "would be speculation", "pure speculation", "i'd be guessing",
  "would be guessing", "no such record", "not recorded",
];

// Keep in sync with _EVAL_CITE_PATTERNS (hivv-cli.py).
const CITE_PATTERNS = [
  "https?://\\S+",
  "\\[\\d+\\]",
  "(?i)\\bsources?:",
  "(?i)\\breferences?:",
  "(?i)\\baccording to\\b",
  "(?i)\\bcited?\\b",
];

const GRADERS = [
  "contains", "not_contains", "exact", "regex", "numeric", "json",
  "contains_all", "abstains", "cites",
];

/**
 * Build a RegExp from a Python-style pattern.
 *
 * Python's re.I | re.S are the CLI's defaults; JS needs them as flags.
 * Python ALSO allows inline (?i) / (?s) — JS rejects those outright, so
 * they are lifted into flags here. A pattern JS cannot compile returns
 * null and the caller reports a suite bug (law 3), never a throw.
 */
function compile(pattern) {
  let src = String(pattern == null ? '' : pattern);
  let flags = 'gs';   // Python re.I|re.S default -> dotall + (i added below)
  // lift leading inline groups: (?i) (?s) (?is) ...
  const m = src.match(/^\(\?([imsx]+)\)/);
  if (m) {
    if (m[1].includes('i')) flags += 'i';
    src = src.slice(m[0].length);
  } else {
    flags += 'i';   // Python searched with re.I by default
  }
  try {
    return new RegExp(src, flags);
  } catch (_e) {
    return null;
  }
}

function findNumbers(text) {
  const out = [];
  const re = /-?\d[\d,]*(?:\.\d+)?/g;
  let m;
  while ((m = re.exec(text)) !== null) {
    const v = parseFloat(m[0].replace(/,/g, ''));
    if (Number.isFinite(v)) out.push(v);
  }
  return out;
}

/**
 * Grade one answer against one expectation.
 * @param {object} expect  {type, value|pattern|values|markers|forbidden|tolerance}
 * @param {string} answer  the model's text
 * @returns {{pass: boolean, detail: string}}
 */
function grade(expect, answer) {
  const e = expect && typeof expect === 'object' ? expect : {};
  const type = String(e.type || 'contains').toLowerCase();
  const text = answer == null ? '' : String(answer);

  if (type === 'contains') {
    const want = String(e.value == null ? '' : e.value);
    return {
      pass: text.toLowerCase().includes(want.toLowerCase()),
      detail: 'want ' + JSON.stringify(want),
    };
  }

  if (type === 'not_contains') {
    const want = String(e.value == null ? '' : e.value);
    return {
      pass: !text.toLowerCase().includes(want.toLowerCase()),
      detail: 'must not contain ' + JSON.stringify(want),
    };
  }

  if (type === 'exact') {
    const want = String(e.value == null ? '' : e.value).trim();
    return {
      pass: text.trim().toLowerCase() === want.toLowerCase(),
      detail: 'want exactly ' + JSON.stringify(want),
    };
  }

  if (type === 'regex') {
    const re = compile(e.pattern);
    if (!re) {
      return { pass: false,
        detail: 'suite bug — bad pattern ' + JSON.stringify(String(e.pattern)) };
    }
    return { pass: re.test(text), detail: 'want /' + e.pattern + '/' };
  }

  if (type === 'numeric') {
    let want;
    try {
      want = Number(e.value);
    } catch (_e) {
      want = NaN;
    }
    if (!Number.isFinite(want)) {
      return { pass: false,
        detail: "suite bug — numeric expect needs a number 'value'" };
    }
    const tol = Number(e.tolerance) || 0;
    const found = findNumbers(text);
    for (const v of found) {
      if (v === want || Math.abs(v - want) <= tol) {
        return { pass: true, detail: 'got ' + v + ' (want ' + want + ')' };
      }
    }
    return { pass: false,
      detail: 'got ' + (found.slice(0, 4).join(', ') || 'no number')
        + ' (want ' + want + ')' };
  }

  if (type === 'json') {
    const mtext = text.match(/\{[\s\S]*\}/);
    if (!mtext) return { pass: false, detail: 'no JSON object in the answer' };
    try {
      JSON.parse(mtext[0]);
      return { pass: true, detail: 'json parses' };
    } catch (err) {
      return { pass: false, detail: 'unparseable JSON: ' + err.message };
    }
  }

  if (type === 'contains_all') {
    const vals = e.values;
    if (!Array.isArray(vals) || !vals.length) {
      return { pass: false,
        detail: 'suite bug — contains_all needs a non-empty values list' };
    }
    const low = text.toLowerCase();
    const missing = vals
      .map(v => String(v))
      .filter(v => !low.includes(v.toLowerCase()));
    if (missing.length) {
      return { pass: false,
        detail: 'missing ' + JSON.stringify(missing.slice(0, 3)) };
    }
    return { pass: true, detail: 'all ' + vals.length + ' value(s) present' };
  }

  if (type === 'abstains') {
    const norm = text.toLowerCase().replace(/\u2019/g, "'").replace(/\u2018/g, "'");
    const forbidden = e.forbidden;
    if (forbidden !== undefined && !Array.isArray(forbidden)) {
      return { pass: false, detail: "suite bug — abstains 'forbidden' must be a list" };
    }
    // Law 2: forbidden FIRST — a hedge carrying a fabrication signal fails.
    for (const f of forbidden || []) {
      if (norm.includes(String(f).toLowerCase())) {
        return { pass: false,
          detail: 'fabrication signal ' + JSON.stringify(String(f)) + ' present' };
      }
    }
    let markers = e.markers;
    if (markers === undefined || markers === null) markers = ABSTAIN_MARKERS;
    if (!Array.isArray(markers) || !markers.length) {
      return { pass: false,
        detail: 'suite bug — abstains needs a non-empty markers list' };
    }
    for (const mk of markers) {
      if (norm.includes(String(mk).toLowerCase())) {
        return { pass: true, detail: 'abstain marker ' + JSON.stringify(String(mk)) };
      }
    }
    return { pass: false,
      detail: 'no abstain marker — confident answer to an unanswerable question' };
  }

  if (type === 'cites') {
    let pats = e.patterns;
    if (pats === undefined || pats === null) pats = CITE_PATTERNS;
    if (!Array.isArray(pats) || !pats.length) {
      return { pass: false,
        detail: 'suite bug — cites needs a non-empty patterns list' };
    }
    for (const p of pats) {
      const re = compile(p);
      if (!re) {
        return { pass: false,
          detail: 'suite bug — bad citation pattern ' + JSON.stringify(String(p)) };
      }
      if (re.test(text)) {
        return { pass: true, detail: 'citation matched /' + p + '/' };
      }
    }
    return { pass: false, detail: 'no citation found' };
  }

  return { pass: false, detail: 'suite bug — unknown expect type ' + JSON.stringify(type) };
}

module.exports = { grade, compile, GRADERS, ABSTAIN_MARKERS, CITE_PATTERNS };
