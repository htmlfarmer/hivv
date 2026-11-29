// api/lib/match-ontology.js — THE CAPABILITY ONTOLOGY (HIVV_MATCH_PLAN.md §2).
//
// A curated concept taxonomy: what the hive's capacity IS, expressed as
// concepts instead of keywords. This file resolves TEXT → concepts; it does
// no scoring (api/lib/match.js scores) and no vector work (the engine does).
//
// WHY HAND-CURATED: a learned alias table cannot be tested — a test would
// only pin whatever the learner happened to produce today. A hand table can
// be pinned: "satellite imagery" resolves to geospatial, "tell us the time"
// does not resolve to America. The same argument that keeps TOOL_CAPS in
// capabilities.js keeps this here.
//
// THREE RESOLUTION RULES (all pinned by api/tests/match.test.js):
//   1. PHRASE FIRST — multi-word aliases ("remote sensing") match as
//      contiguous phrases before any single token, so word order and
//      adjacency carry meaning.
//   2. HIERARCHY — a child hit scores its parent at PARENT_DISCOUNT (0.7):
//      a bee advertising `vision` is a plausible geospatial answer, but the
//      bee advertising `geospatial` is the better one. Direction is one-way,
//      child → parent, and never loops (the table is checked at load).
//   3. VERBS — task verbs ("analyze", "identify", "translate") recruit the
//      capability families they imply at VERB_WEIGHT, so a query with zero
//      noun overlap still lands in the right neighbourhood.
//
// Registry mapping: every hivv_capabilities key this ontology knows maps to
// a concept (capability keys are the vocabulary the router already speaks).
// Unknown keys → null → the engine falls back to token matching. Never an
// error: a capability added tomorrow must not break matching today.

'use strict';

const PARENT_DISCOUNT = 0.7; // child hit → parent weight
const VERB_WEIGHT = 0.6;     // a verb hit is a hint, not evidence
const MAX_ALIAS_HITS = 3;    // alias-farming cap: 5 synonyms for "image"
                             // must not out-shout a precise single hit

// ── the concepts ────────────────────────────────────────────────────────────
// id · label · aliases (lower-case surface forms; matched raw AND stemmed)
//       · parents (propagation) · capabilities (registry keys implied)
const CONCEPTS = [
  // ── code & systems ──
  { id: 'code', label: 'Programming & software',
    aliases: ['code', 'coding', 'programming', 'python', 'javascript', 'typescript',
      'rust', 'golang', 'golang', 'java', 'c++', 'script', 'scripting', 'software',
      'developer', 'debug', 'refactor', 'function', 'api', 'repository', 'repo',
      'git', 'github', 'pull request', 'unit test', 'bug', 'compile'],
    parents: [], capabilities: ['coding', 'source.modify', 'github.write'] },
  { id: 'execute', label: 'Run code / shell',
    aliases: ['execute', 'run code', 'shell', 'bash', 'terminal', 'command line',
      'cli command', 'sandbox', 'container', 'docker', 'run a script', 'cron job'],
    parents: ['code'], capabilities: ['coding.execute'] },
  { id: 'devops', label: 'Servers & deployment',
    aliases: ['deploy', 'deployment', 'server', 'linux', 'systemd', 'nginx',
      'kubernetes', 'ci/cd', 'pipeline', 'hosting', 'vps', 'reverse proxy',
      'pm2', 'process manager'],
    parents: [], capabilities: [] },
  { id: 'network', label: 'Networking & APIs',
    aliases: ['network', 'rest', 'graphql', 'webhook', 'socket', 'tcp', 'udp',
      'dns', 'vpn', 'tailscale', 'latency', 'bandwidth', 'firewall', 'port'],
    parents: [], capabilities: [] },
  { id: 'security', label: 'Security & cryptography',
    aliases: ['security', 'vulnerability', 'exploit', 'malware', 'pentest',
      'encryption', 'encrypt', 'decrypt', 'hash', 'certificate', 'password',
      'authentication', 'authorization', 'audit log', 'threat'],
    parents: [], capabilities: [] },

  // ── language ──
  { id: 'translation', label: 'Translation & languages',
    aliases: ['translate', 'translation', 'localize', 'localisation', 'localization',
      'multilingual', 'urdu', 'hindi', 'bengali', 'bangla', 'arabic', 'french',
      'german', 'spanish', 'japanese', 'korean', 'mandarin', 'pashto', 'sindhi',
      'punjabi', 'language pair', 'interpreter'],
    parents: [], capabilities: ['translation'] },
  { id: 'nlp', label: 'Text & language understanding',
    aliases: ['nlp', 'natural language', 'text analysis', 'summarize', 'summarise',
      'summary', 'tldr', 'sentiment', 'grammar', 'proofread', 'tokenize',
      'named entity', 'language model', 'llm', 'prompt'],
    parents: [], capabilities: [] },
  { id: 'writing', label: 'Writing & content',
    aliases: ['write', 'writing', 'essay', 'blog', 'article writing', 'copywriting',
      'story', 'poem', 'creative writing', 'draft', 'newsletter', 'caption'],
    parents: ['nlp'], capabilities: [] },
  { id: 'search', label: 'Web search & news',
    aliases: ['search', 'searching', 'google', 'bing', 'lookup', 'look up', 'news',
      'current events', 'trending', 'headlines', 'find online'],
    parents: [], capabilities: ['web.search'] },
  { id: 'fetch', label: 'Fetch URLs & scraping',
    aliases: ['fetch', 'scrape', 'scraper', 'crawler', 'crawl', 'download',
      'website', 'webpage', 'web page', 'html', 'rss', 'read this url', 'http'],
    parents: [], capabilities: ['web.fetch'] },

  // ── data ──
  { id: 'data', label: 'Data & analytics',
    aliases: ['data analysis', 'analyze data', 'analytics', 'statistics',
      'statistical', 'pandas', 'dataframe', 'chart', 'charts', 'plot', 'graph',
      'visualization', 'visualisation', 'dashboard', 'metrics', 'aggregate',
      'correlation', 'regression', 'dataset', 'etl'],
    parents: [], capabilities: [] },
  { id: 'ml', label: 'Machine learning',
    aliases: ['machine learning', 'train a model', 'training', 'classifier',
      'classification', 'clustering', 'neural network', 'fine-tune', 'finetune',
      'embedding model', 'supervised', 'label data', 'predict', 'model accuracy'],
    parents: ['data'], capabilities: [] },
  { id: 'database', label: 'Databases & SQL',
    aliases: ['database', 'postgres', 'postgresql', 'mysql', 'sqlite', 'sql',
      'nosql', 'mongodb', 'redis', 'table', 'schema', 'join query', 'index',
      'migration', 'query rows'],
    parents: ['data'], capabilities: ['database.query'] },
  { id: 'memory', label: 'Persistent memory & notes',
    aliases: ['remember', 'recall', 'long-term memory', 'persistent', 'notes',
      'notebook', 'memory of', 'store context'],
    parents: [], capabilities: ['data.memory'] },
  { id: 'files', label: 'Files & documents',
    aliases: ['file', 'files', 'folder', 'directory', 'filesystem', 'grep',
      'read file', 'search files', 'pdf', 'docx', 'document', 'documents',
      'resume', 'invoice', 'contract', 'spreadsheet', 'extract text', 'parse document'],
    parents: [], capabilities: ['data.file.read'] },

  // ── media ──
  { id: 'media', label: 'Audio, video & media',
    aliases: ['media', 'audio file', 'video file', 'stream', 'podcast', 'subtitle'],
    parents: [], capabilities: [] },
  { id: 'vision', label: 'Image understanding',
    aliases: ['image', 'images', 'picture', 'photo', 'photograph', 'vision',
      'object detection', 'caption the image', 'multimodal', 'ocr', 'screenshot',
      'frame', 'visual'],
    parents: ['media'], capabilities: ['vision'] },
  { id: 'geospatial', label: 'Geospatial & remote sensing',
    aliases: ['satellite', 'imagery', 'remote sensing', 'gis', 'aerial', 'crop',
      'agriculture', 'ndvi', 'terrain', 'earth observation', 'geospatial',
      'coordinates', 'gps', 'latitude', 'longitude', 'map data', 'topography'],
    parents: ['vision'], capabilities: [] },
  { id: 'image_gen', label: 'Image generation',
    aliases: ['generate image', 'image generation', 'text to image', 'stable diffusion',
      'midjourney', 'draw', 'illustration', 'render an image', 'make a picture',
      'txt2img', 'art style'],
    parents: [], capabilities: ['image.generate'] },
  { id: 'video', label: 'Video generation & editing',
    aliases: ['video', 'animation', 'animate', 'ffmpeg', 'movie', 'clip',
      'render video', 'video editing', 'movie clip'],
    parents: ['media'], capabilities: [] },
  { id: 'audio', label: 'Audio & music',
    aliases: ['audio', 'music', 'sound', 'song', 'mp3', 'wav', 'voice note',
      'sound effect'],
    parents: ['media'], capabilities: [] },
  { id: 'speech_tts', label: 'Text to speech',
    aliases: ['text to speech', 'tts', 'speak this', 'voice synthesis', 'narrate',
      'narration', 'read aloud', 'synthesize voice'],
    parents: ['audio'], capabilities: ['speech.text-to-voice'] },
  { id: 'speech_stt', label: 'Speech to text',
    aliases: ['speech to text', 'transcribe', 'transcription', 'transcript',
      'dictate', 'whisper', 'audio to text', 'asr', 'record and type'],
    parents: ['audio'], capabilities: ['speech.voice-to-text'] },

  // ── domains ──
  { id: 'medical', label: 'Medical & health research',
    aliases: ['medical', 'healthcare', 'clinical', 'diagnosis', 'radiology',
      'patient', 'biomedical', 'pubmed', 'drug', 'clinical trial', 'symptom',
      'genome', 'genomics', 'bioinformatics'],
    parents: [], capabilities: [] },
  { id: 'research', label: 'Research & literature',
    aliases: ['research', 'paper', 'papers', 'arxiv', 'literature review',
      'survey of', 'academic', 'thesis', 'citation', 'cite sources', 'study of',
      'state of the art'],
    parents: [], capabilities: [] },
  { id: 'finance', label: 'Finance & accounting',
    aliases: ['finance', 'financial', 'stock', 'trading', 'accounting', 'budget',
      'market data', 'portfolio', 'crypto', 'bitcoin', 'invoice total', 'payment',
      'currency', 'tax'],
    parents: [], capabilities: ['financial.transaction'] },
  { id: 'math', label: 'Math & computation',
    aliases: ['math', 'arithmetic', 'calculate', 'calculation', 'equation',
      'integral', 'matrix', 'linear algebra', 'probability', 'convert units',
      'formula'],
    parents: [], capabilities: ['local.computation'] },
  { id: 'assistant', label: 'General chat & reasoning',
    aliases: ['chat', 'conversation', 'assistant', 'reasoning', 'explain',
      'brainstorm', 'opinion', 'roleplay', 'companion', 'q&a'],
    parents: [], capabilities: ['reasoning'] },
  { id: 'hardware', label: 'Hardware & compute',
    aliases: ['gpu', 'vram', 'cuda', 'cpu', 'ram', 'hardware', 'benchmark',
      'inference speed', 'tokens per second', 'donated compute', 'volunteer',
      'local model', 'ollama', 'llama.cpp', 'gguf'],
    parents: [], capabilities: ['compute.donated'] },
  { id: 'privacy', label: 'Privacy & local-only work',
    aliases: ['private', 'privacy', 'offline', 'local only', 'on-prem',
      'air-gapped', 'sensitive data', 'anonymous', 'does not leave'],
    parents: [], capabilities: [] },
  { id: 'automation', label: 'Automation & workflows',
    aliases: ['automate', 'automation', 'workflow', 'schedule', 'scheduled task',
      'bot', 'recurring', 'trigger', 'batch job'],
    parents: [], capabilities: [] },
];

// ── task verbs → the families they imply (rule 3) ──────────────────────────
const VERBS = {
  analyze: ['data'], analyse: ['data'], analyzing: ['data'], analysing: ['data'],
  analysis: ['data'], examine: ['data', 'research'], inspect: ['data'],
  assess: ['data'], evaluate: ['data'],
  identify: ['ml', 'vision'], classify: ['ml'], detect: ['ml'],
  recognize: ['vision'], recognise: ['vision'],
  translate: ['translation'], interpret: ['translation'],
  generate: ['image_gen', 'writing'], create: ['writing'], draft: ['writing'],
  summarize: ['nlp'], summarise: ['nlp'],
  fetch: ['fetch'], scrape: ['fetch'], download: ['fetch'],
  search: ['search'],
  train: ['ml'], predict: ['ml'],
  transcribe: ['speech_stt'], dictate: ['speech_stt'],
  pronounce: ['speech_tts'], speak: ['speech_tts'],
  query: ['database'], store: ['database', 'memory'], remember: ['memory'],
  render: ['video', 'image_gen'], draw: ['image_gen'],
};

// ── normalization (shared with the engine — ONE tokenizer, two consumers) ──
const STOPWORDS = new Set([
  'the', 'a', 'an', 'of', 'to', 'in', 'on', 'for', 'and', 'or', 'is', 'are',
  'was', 'were', 'be', 'been', 'with', 'that', 'this', 'these', 'those', 'it',
  'its', 'i', 'me', 'my', 'we', 'our', 'you', 'your', 'he', 'she', 'they',
  'them', 'their', 'at', 'by', 'from', 'as', 'so', 'if', 'can', 'could',
  'would', 'should', 'will', 'shall', 'may', 'might', 'do', 'does', 'did',
  'have', 'has', 'had', 'what', 'which', 'who', 'whom', 'whose', 'when',
  'where', 'why', 'how', 'about', 'into', 'than', 'then', 'there', 'here',
  'please', 'help', 'need', 'want', 'give', 'tell', 'show', 'get', 'got',
  'like', 'just', 'also', 'any', 'some', 'all', 'more', 'most', 'over',
  'very', 'up', 'out', 'off', 'not', 'no', 'yes', 'youre', 'dont', 'lets',
]);

// Lower-case, strip punctuation, split. Kept HERE so the engine, the ontology
// and the tests all agree on what a token is (the place-tz lesson: one
// resolver, three surfaces).
function tokenize(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/[^a-z0-9+#.]+/g, ' ')
    .trim()
    .split(/\s+/)
    .filter(Boolean);
}

// Content tokens: stopwords dropped, trailing plural stripped conservatively
// (`analysis`/`bus`/`status` keep their endings — guard list below).
const PLURAL_KEEP = new Set(['ss', 'us', 'is', 'as', 'ics']);
function stem(token) {
  if (token.length > 4 && token.endsWith('ies')) return token.slice(0, -3) + 'y';
  if (token.length > 4 && token.endsWith('es') &&
      /(s|x|z|ch|sh)$/.test(token.slice(0, -2))) return token.slice(0, -2);
  if (token.length > 3 && token.endsWith('s') &&
      !PLURAL_KEEP.has(token.slice(-2)) && !token.endsWith('us')) {
    return token.slice(0, -1);
  }
  return token;
}

function contentTokens(text) {
  return tokenize(text).filter((t) => !STOPWORDS.has(t));
}

// ── load-time indexes ──────────────────────────────────────────────────────
const BY_ID = new Map();
const CAP_TO_CONCEPT = new Map(); // longest registry key wins (web.fetch → fetch)
const ALIAS_PHRASES = [];         // {tokens:[…], id, len} — multi-word, matched as phrases
const ALIAS_TOKENS = new Map();   // token → [{id, …}] single-word aliases
const VERB_INDEX = new Map();     // raw or stemmed verb → concept ids

function _index() {
  for (const c of CONCEPTS) {
    if (BY_ID.has(c.id)) throw new Error(`match-ontology: duplicate concept ${c.id}`);
    BY_ID.set(c.id, c);
    for (const cap of c.capabilities || []) {
      // longest key wins so `speech.text-to-voice` is not shadowed by `speech`
      const prev = CAP_TO_CONCEPT.get(cap);
      if (!prev || cap.length > prev.key.length) CAP_TO_CONCEPT.set(cap, { key: cap, id: c.id });
    }
    for (const alias of c.aliases || []) {
      const toks = tokenize(alias);
      if (!toks.length) continue;
      if (toks.length > 1) ALIAS_PHRASES.push({ tokens: toks, id: c.id, len: toks.length });
      else {
        const t = toks[0];
        if (!ALIAS_TOKENS.has(t)) ALIAS_TOKENS.set(t, []);
        ALIAS_TOKENS.get(t).push(c.id);
        const s = stem(t);
        if (s !== t) {
          if (!ALIAS_TOKENS.has(s)) ALIAS_TOKENS.set(s, []);
          if (!ALIAS_TOKENS.get(s).includes(c.id)) ALIAS_TOKENS.get(s).push(c.id);
        }
      }
    }
  }
  for (const [verb, ids] of Object.entries(VERBS)) {
    VERB_INDEX.set(verb, ids);
    const s = stem(verb);
    if (!VERB_INDEX.has(s)) VERB_INDEX.set(s, ids);
  }
  // hierarchy sanity: no parent may be missing, no cycle may exist (a cycle
  // would loop the 0.7 propagation forever)
  for (const c of CONCEPTS) {
    for (const p of c.parents || []) {
      if (!BY_ID.has(p)) throw new Error(`match-ontology: ${c.id} → unknown parent ${p}`);
      let cur = p, hops = 0;
      while (cur && hops++ <= CONCEPTS.length) {
        cur = (BY_ID.get(cur).parents || [])[0];
        if (cur === c.id) throw new Error(`match-ontology: cycle ${c.id} ↔ ${p}`);
      }
    }
  }
}
_index();

// ── public API ─────────────────────────────────────────────────────────────

// text → { concepts: [{id, weight}], tokens: [content tokens] }
// weight = distinct alias hits (capped) + verb hints + propagated parents.
function resolve(text) {
  const raw = tokenize(text);
  const content = raw.filter((t) => !STOPWORDS.has(t));
  const weights = new Map(); // concept id → weight
  const aliasHits = new Map(); // concept id → Set(alias) for the farming cap

  const addHit = (id, w, alias) => {
    if (alias) {
      if (!aliasHits.has(id)) aliasHits.set(id, new Set());
      const set = aliasHits.get(id);
      if (set.size >= MAX_ALIAS_HITS && !set.has(alias)) return;
      set.add(alias);
    }
    weights.set(id, (weights.get(id) || 0) + w);
  };

  // 1. PHRASES first (contiguous = full weight), then the weaker bag form:
  //    every word of the alias present somewhere with no adjacent hit.
  //    The bag form is only allowed for phrases made ONLY of content words —
  //    "state of the art" must not fire because a query happened to contain
  //    "the" and "of" (that is how an ontology starts lying).
  const adjacent = new Set(); // alias key that already matched contiguously
  for (const p of ALIAS_PHRASES) {
    const key = p.tokens.join(' ');
    for (let i = 0; i + p.len <= raw.length; i++) {
      let ok = true;
      for (let j = 0; j < p.len; j++) if (raw[i + j] !== p.tokens[j]) { ok = false; break; }
      if (ok) { addHit(p.id, 1, key); adjacent.add(key); }
    }
  }
  for (const p of ALIAS_PHRASES) {
    const key = p.tokens.join(' ');
    if (adjacent.has(key)) continue;
    if (p.tokens.some((t) => STOPWORDS.has(t))) continue;
    if (p.tokens.every((t) => raw.includes(t))) addHit(p.id, 0.8, key);
  }

  // 2. single-token aliases (raw + stemmed forms both indexed)
  for (const t of content) {
    const ids = ALIAS_TOKENS.get(t) || ALIAS_TOKENS.get(stem(t));
    if (ids) for (const id of ids) addHit(id, 1, t);
  }

  // 3. verbs
  for (const t of content) {
    const ids = VERB_INDEX.get(t) || VERB_INDEX.get(stem(t));
    if (ids) for (const id of ids) addHit(id, VERB_WEIGHT, null);
  }

  // 4. hierarchy propagation (child → parent, discounted, one pass is enough
  //    because parents-of-parents get their own child hits when present; a
  //    second pass covers chains like geospatial → vision → media)
  for (let pass = 0; pass < 2; pass++) {
    for (const [id, w] of [...weights]) {
      for (const p of BY_ID.get(id).parents || []) {
        const add = w * PARENT_DISCOUNT;
        if ((weights.get(p) || 0) < add) weights.set(p, add);
      }
    }
  }

  const concepts = [...weights.entries()]
    .map(([id, weight]) => ({ id, weight: Math.round(weight * 1000) / 1000 }))
    .sort((a, b) => b.weight - a.weight || a.id.localeCompare(b.id));

  return { concepts, tokens: content };
}

// registry capability key → concept id (null when unknown: token fallback)
function conceptOf(capabilityKey) {
  if (!capabilityKey) return null;
  const hit = CAP_TO_CONCEPT.get(String(capabilityKey).toLowerCase());
  if (hit) return hit.id;
  // dotted fallback: `tool.web_search`-style keys try their last segment
  const parts = String(capabilityKey).toLowerCase().split('.');
  for (let i = parts.length - 1; i > 0; i--) {
    const h = CAP_TO_CONCEPT.get(parts.slice(i).join('.'));
    if (h) return h.id;
  }
  return null;
}

// propagate a concept set through parents → Map(id → weight)
// Accepts an array of ids (each seeded at 1) or a Map of id → weight (the
// caller's relative strengths are PRESERVED — resolve() output must pass as
// a Map or the child→parent discount would be flattened away). Weights may
// exceed 1 (hit counts): weighted Jaccard only needs non-negativity.
// BFS by level: each hop multiplies by PARENT_DISCOUNT, multi-parent
// concepts take the strongest path, depth capped at 4 (table-checked, but a
// cap keeps a future edit from turning this into a walk).
function propagate(input) {
  const seeds = input instanceof Map
    ? input
    : new Map([...new Set(input)].map((id) => [id, 1]));
  const out = new Map();
  for (const [id, seedW] of seeds) {
    if (!BY_ID.has(id)) continue;
    const w0 = Math.max(0, seedW);
    if ((out.get(id) || 0) < w0) out.set(id, w0);
    const seen = new Set([id]);
    let frontier = (BY_ID.get(id).parents || []).slice();
    let w = w0, hops = 0;
    while (frontier.length && hops++ < 4) {
      w *= PARENT_DISCOUNT;
      const next = [];
      for (const p of frontier) {
        if (!BY_ID.has(p) || seen.has(p)) continue;
        seen.add(p);
        if ((out.get(p) || 0) < w) out.set(p, w);
        next.push(...(BY_ID.get(p).parents || []));
      }
      frontier = next;
    }
  }
  return out;
}

// the weight key for the learner: top-2 concept ids of the query (never text)
function bucketOf(concepts) {
  return concepts.slice(0, 2).map((c) => c.id).join('+');
}

function all() {
  return CONCEPTS.map((c) => ({
    id: c.id, label: c.label, aliases: c.aliases,
    parents: c.parents, capabilities: c.capabilities,
  }));
}

function get(id) { return BY_ID.get(id) || null; }

module.exports = {
  CONCEPTS, VERBS, PARENT_DISCOUNT, VERB_WEIGHT, MAX_ALIAS_HITS,
  tokenize, contentTokens, stem, STOPWORDS,
  resolve, conceptOf, propagate, bucketOf, all, get,
};
