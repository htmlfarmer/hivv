// api/lib/route-bucket.js — WHAT KIND of request is this, for zero AI calls.
//
// Plan: HIVV_QUALITY_ROUTING_PLAN.md Phase B (§B2), math from
// HIVV_ROUTING_PLAN.md §2: p_wise is Bayes(node, model, bucket(q)), so the
// skip path has to know the bucket BEFORE any model is consulted — and a
// classifier that cost an inference call would defeat the entire point of a
// zero-call Tier 0.
//
// THE LAWS:
//   1. FIRST MATCH WINS, AND THE ORDER IS THE SPEC. These rules are
//      ambiguous on purpose ("write me a function" is code, not prose) and
//      the ordering below is the decision. Reordering is a behaviour change
//      and must be deliberate, not a side effect of adding a pattern.
//   2. CONTENT SHAPE BEATS KEYWORDS. vision is detected from an image_url
//      PART, never from the word "image" — the same signal
//      router.messagesNeedVision() already uses. "describe this photo" in
//      text with no attachment is a chat request.
//   3. USER TEXT ONLY. Never a system prompt, never tool output, never an
//      assistant turn: the bucket is what the HUMAN asked for.
//   4. DEFAULT chat, NEVER unknown. An unbucketed request still needs a
//      Bayes term, and a bucket named 'unknown' would silently become a
//      second default nobody reasoned about.
//   5. PURE, SYNCHRONOUS, NO I/O, NO MODEL. It runs inside the candidate
//      loop's preamble on every request.
//
// Every rule carries a short id so X-Hivv-Bucket: can report WHICH rule
// fired — a classifier nobody can observe is a guess wearing a header.

'use strict';

const BUCKETS = ['vision', 'code', 'math', 'translate', 'search', 'write', 'agent', 'chat'];

// ORDER IS THE SPEC (law 1). Read it as a priority list, not a bag.
const RULES = [
  // ── EXPLICIT MECHANISM (checked before every topic rule) ──────────
  // If the human names the tool or the machine, they have told us HOW
  // to do it, and that outranks what it is about: a request to "use the
  // calculator to compute 144*12" fails on the TOOL CALL long before
  // arithmetic skill is the limiting factor, so bucketing it as math
  // would credit the wrong skill with the outcome.
  { id: 'agent-toolphrase', bucket: 'agent',
    re: /\b(use|call|invoke|run)\s+(the\s+)?(tool|calculator|web_search|current_time|timezone_convert|file_read|code_interpreter|toolkit)\b/i },
  { id: 'agent-onbox', bucket: 'agent',
    re: /\b(on (my|this|the) (machine|server|laptop|desktop|host|box|bee|node)|install\s+(it|this|the)|deploy\s+(it|this|the)|restart\s+(the\s+)?(gateway|service|server))/i },

  // ── code ────────────────────────────────────────────────────────────────
  // Before 'write' on purpose: "write me a function" is a programming
  // request wearing a writing verb.
  //
  // WITHIN the section, INTENT beats TOPIC: a debugging phrase outranks an
  // incidental language mention, because "why is my python script throwing a
  // traceback" is a debug question that happens to involve python — and the
  // rule id is what X-Hivv-Bucket reports, so getting it wrong would make
  // the header lie about why the bucket was chosen.
  { id: 'code-fence', bucket: 'code', re: /```|~~~/ },
  { id: 'code-write-thing', bucket: 'code',
    re: /\b(write|create|build|make|give me)\s+(me\s+)?(a|an|the)?\s*(function|script|program|class|method|query|module|component|api|endpoint|test|macro|regex|formula|algorithm|schema|migration|dockerfile|config|snippet)\b/i },
  { id: 'code-debug', bucket: 'code',
    re: /\b(debug|refactor|compile|compilation|stack\s*trace|syntax\s*error|segmentation\s*fault|core\s*dump|unit\s*test|integration\s*test|pull\s*request|code\s*review|lint|boilerplate|off-by-one|null\s*pointer|type\s*error|traceback)\b/i },
  { id: 'code-bug-phrase', bucket: 'code',
    re: /(why (is|does|did) (this|my|the) (code|script|function|query|build|test)|error (in|when|while) (running|compiling|executing)|doesn'?t (work|compile|run|parse))/i },
  { id: 'code-language', bucket: 'code',
    re: /\b(python|javascript|typescript|golang|golang|rust|kotlin|swift|ruby|perl|php|scala|haskell|sql|regex|bash|shell|powershell|cuda|html|css|jsx|vue|django|flask|react|node\.js|pandas|numpy)\b/i },
  { id: 'code-snippets', bucket: 'code',
    re: /\bdef\s+\w+\s*\(|function\s+\w+\s*\(|console\.log\s*\(|print\s*\(|SELECT\s+.+\s+FROM\s+|import\s+\w+\s+from|const\s+\w+\s*=|=>\s*\{|\bclass\s+\w+\s*[:({]/i },

  { id: 'code-gitops', bucket: 'code',
    re: /\b(git (clone|commit|push|rebase|merge|stash|bisect)|dockerfile|docker\s*compose|kubernetes|kubectl|terraform|github actions|ci\/cd|pipeline)\b/i },
  { id: 'code-data-format', bucket: 'code',
    re: /\b(parse|parsing|validat|schema)\s+(json|xml|csv|yaml|toml)|json\s+(schema|object|array|path)|regex\s+(to|for)\b/i },
  { id: 'code-api-call', bucket: 'code',
    re: /\b(rest|graphql)\s+(endpoint|request|response|call)|http\s+(get|post|put|patch|delete)\b|api\s+(key|token|rate limit)\b/i },
  { id: 'code-performance', bucket: 'code',
    re: /\b(memory leak|race condition|deadlock|big\s*o|time complexity|space complexity|optimi[sz]e (this|the|my)|slow query|n\+1|bottleneck)\b/i },

  // ── math ────────────────────────────────────────────────────────────────
  { id: 'math-symbolic', bucket: 'math',
    re: /\b(derivative|integral|integral|eigenvalue|matrix|theorem|proof|probability|combinator|polynomial|logarithm|hypotenuse|quadratic|binomial|topology|factorial)\b/i },
  { id: 'math-command', bucket: 'math',
    re: /\b(solve|simplify|expand|evaluate|compute|calculate)\s+(this|the following|for x|for y)?\s*[\d(]/i },
  { id: 'math-arithmetic', bucket: 'math',
    re: /(^|[^\w.])\s*\d+(\.\d+)?\s*[+\-x×÷*/]\s*\d+(\.\d+)?\s*($|[^\w.])/ },
  { id: 'math-words', bucket: 'math',
    re: /\b(percentage|percent of|fraction|gcd|lcm|prime\s+number|fibonacci|standard\s+deviation|mean|median|mode of|convert\s+\d+\s*(km|m|mi|lb|kg|celsius|fahrenheit)|how\s+many\s+zeros)\b/i },
  { id: 'math-percent-sign', bucket: 'math', re: /\b\d+(\.\d+)?\s*%/ },

  { id: 'math-unit-convert', bucket: 'math',
    re: /\b(convert|conversion)\b[^.]{0,40}\b(km|kilomet|metre|meter|mile|feet|inch|kg|kilogram|pound|lb|celsius|fahrenheit|degree|litre|liter|gallon|ounce|acre)\b/i },
  { id: 'math-geometry', bucket: 'math',
    re: /\b(area|perimeter|volume|circumference|hypotenuse|diameter|radius)\s+of\s+(a|the)\s+(circle|square|triangle|rectangle|sphere|cylinder|cone|polygon)\b/i },
  { id: 'math-word-problem', bucket: 'math',
    re: /\b(a (train|car|boat|plane|bus) (leaves|departs|travels)|if a (shirt|apple|banana|pen) costs|ratio of|divided (evenly|among|between)|speed[^.]{0,20}distance[^.]{0,20}time)\b/i },

  // ── translate ───────────────────────────────────────────────────────────
  { id: 'translate-verb', bucket: 'translate',
    re: /\b(translat(e|ion|ing)|interpret\s+into)\b/i },
  { id: 'translate-howdoyou', bucket: 'translate', re: /\bhow do you say\b/i },
  { id: 'translate-inlang', bucket: 'translate',
    re: /\b(in|into|to)\s+(french|spanish|german|urdu|bangla|bengali|japanese|mandarin|chinese|arabic|hindi|italian|portuguese|russian|korean|turkish|persian|latin|greek|swahili|indonesian|malay|thai|vietnamese|hebrew|polish|dutch|swedish|norwegian|danish|finnish|tagalog|filipino)\b/i },

  { id: 'translate-phonetic', bucket: 'translate',
    re: /\b(how (do|can) i (pronounce|say)|phonetic|transliterat|roman(i[sz]ed) script|in (the )?devanagari|in (the )?arabic script)\b/i },
  { id: 'translate-compare', bucket: 'translate',
    re: /\b(what('| i)s) (the )?(difference|distinction) between .{1,40}(and|vs|versus)\b/i },

  // ── search ──────────────────────────────────────────────────────────────
  { id: 'search-verb', bucket: 'search',
    re: /\b(search|google|look\s+up|find\s+out\s+about|browse)\b/i },
  { id: 'search-freshness', bucket: 'search',
    re: /\b(latest|current|newest|recent|today'?s|breaking)\s+(news|headlines?|price|prices|weather|score|scores|results|updates?|articles?|developments?|events?)\b/i },
  { id: 'search-fetch', bucket: 'search',
    re: /\b(fetch|scrape|crawl|read\s+(this|the|that)\s+(url|link|page|article|website)|what does (this|the) (page|url|link) say)\b/i },

  { id: 'search-who-when', bucket: 'search',
    re: /\b(who won|when (did|does|is|was|will)|where can i (buy|find)|how much does .{1,30}cost|who (invented|developed|created|founded))\b/i },
  { id: 'search-version', bucket: 'search',
    re: /\b(latest|newest|current)\s+(version|release|update|patch)\s+(of|for)?|\b(release notes|changelog|whats new)\b/i },

  // ── write (creative/prose) ──────────────────────────────────────────────
  { id: 'write-creative', bucket: 'write',
    re: /\b(write|compose|draft|pen)\s+(me\s+)?(a|an|the)?\s*(short|long|little|brief|simple|full|shorter)?\s*(story|poem|essay|song|lyrics?|letter|email|article|blog\s*post|novel|screenplay|joke|speech|monologue|haiku|sonnet|limerick|review)\b/i },
  { id: 'write-tell', bucket: 'write',
    re: /\b(tell me a joke|poem about|story about|write about|describe in detail|brainstorm ideas for|outline (a|the))\b/i },

  { id: 'write-improve', bucket: 'write',
    re: /\b(improve|rewrite|proofread|edit|polish|rephrase|make (this|it|that) (better|shorter|clearer|more professional))\b/i },
  { id: 'write-shape', bucket: 'write',
    re: /\b(outline|bullet points for|draft (an? )?(email|message|post|reply|announcement)|summar(y|ize) (this|the|below|following))\b/i },

  // ── agent: the general imperative, LAST on purpose ──────────────────────
  // Anchored at the start and checked after every topic rule so "run a
  // python script that prints hello" is code, not agent — the verb only
  // wins when no topic claimed it first.
  { id: 'agent-imperative', bucket: 'agent',
    re: /^(please\s+)?(run|execute|install|deploy|configure|set\s+up|start|stop|restart|enable|disable|update|upgrade|clone)\s+\S/i },
  { id: 'agent-fileops', bucket: 'agent',
    re: /\b(save|copy|move|rename|delete|upload|download)\s+(the |this |that |my )?(file|folder|directory|document|image|photo|spreadsheet)\b/i },
  { id: 'agent-automation', bucket: 'agent',
    re: /\b(schedule|remind me|set (a )?timer|cron job|every (day|hour|week|morning)|automate)\b/i },
];

// What a human asked for — law 3: user text only.
function userText(messages) {
  if (!Array.isArray(messages)) return '';
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (!m || m.role !== 'user') continue;
    const c = m.content;
    if (typeof c === 'string') return c;
    if (Array.isArray(c)) {
      // text parts only — an image part is handled by the shape check, and
      // an opaque part is not something the human "said".
      return c.filter(p => p && p.type === 'text' && typeof p.text === 'string')
              .map(p => p.text).join('\n');
    }
    return '';
  }
  return '';
}

// Law 2: an attachment makes it a vision request, whatever the words say.
function hasImage(messages) {
  if (!Array.isArray(messages)) return false;
  for (const m of messages) {
    const c = m && m.content;
    if (!Array.isArray(c)) continue;
    for (const p of c) {
      if (!p || typeof p !== 'object') continue;
      if (p.type === 'image_url' || p.type === 'image' || p.type === 'input_image') return true;
      if (p.image_url) return true;
    }
  }
  return false;
}

/**
 * Classify a request. Returns { bucket, rule } — rule is the id of the
 * pattern that fired (or 'default'), so X-Hivv-Bucket can explain itself.
 *
 * @param {Array} messages the full message list (user text is extracted)
 * @returns {{bucket: string, rule: string}}
 */
function bucketOf(messages) {
  if (hasImage(messages)) return { bucket: 'vision', rule: 'image-part' };
  const text = userText(messages);
  if (!text.trim()) return { bucket: 'chat', rule: 'empty' };
  for (const r of RULES) {
    if (r.re.test(text)) return { bucket: r.bucket, rule: r.id };
  }
  return { bucket: 'chat', rule: 'default' };
}

module.exports = { bucketOf, userText, hasImage, BUCKETS, RULES };
