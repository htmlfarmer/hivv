# HIVV-MIND — Knowledge Intelligence (privacy-preserving discovery)

**Purpose:** discover useful information across independent homes — where every
home keeps a **private knowledge base** and HIVV helps find *related research,
similar projects, duplicate documents, previously solved problems, related
technical expertise, and emerging ideas* — **without any home ever exposing
its underlying private documents.**

> A home advertises an *abstraction* of its mind. The manuscripts stay home.

Status: **v1 build plan** (2026-11-29). Priority: HIGH.
Companions: [`HIVV_MATCH_PLAN.md`](HIVV_MATCH_PLAN.md) (capability discovery —
*who can do a task*), [`HIVV_NET_PLAN.md`](HIVV_NET_PLAN.md) (the graph brain —
*structural affinity*), [`HIVV_ROUTING_PLAN.md`](HIVV_ROUTING_PLAN.md) §2/§5.

**MIND answers a different question than MATCH.** MATCH asks *"who/what in this
hive can DO this?"* over things already public (bees, capabilities, tools).
MIND asks *"what does the hive KNOW, and what is related?"* over things that
are **private by default** — knowledge that exists only as an advertisement.

---

## 0. The laws (what this feature must never do)

1. **A card is an advertisement, never a document.** MIND accepts exactly six
   declared fields (§4.1). Any other key in a publish body — `documents`,
   `content`, `files`, `text`, `path`, `embedding`, `vector` — is **REFUSED at
   the door (400 `refused_field`)**, never silently dropped: a privacy boundary
   must reject loudly, because a silently-dropped field teaches the caller
   nothing and the day the drop logic breaks, the caller has already assumed
   it worked.
2. **Opt-in or it does not exist.** Nothing leaves a home that the home did
   not explicitly advertise. Nothing is seeded; there are no sample cards.
   Retract is always free and immediate.
3. **No raw query text is stored** — searching routes through HIVV-MATCH,
   which keeps only a SHA-256 digest + the lossy hashed vector (its law 2,
   `request-provenance` law).
4. **Local-first.** `pool === null` is valid: cards live in a bounded
   in-memory ring, search works, discovery works. No DB, no network, no model.
5. **Discovery never grants access.** MIND may tell you an advertisement
   exists; it never becomes a side door. Every write goes through
   `policy.gate()` (`knowledge.advertise`), every read honors the visibility
   tier, and MIND never reads grants, honey, or GUARD trust — *honey =
   contribution · GUARD = belief · policy = the only door* holds here too.
6. **Explainable or it doesn't ship.** Every result says WHY (matched
   concepts, score components). `null` means no data, never 0.
7. **Gates stay gates.** A semantic score can never buy back a policy or
   visibility filter — same law as the routing factors.

---

## 1. The six questions → six mechanisms

| # | Question | Mechanism | Phase |
|---|----------|-----------|-------|
| 1 | **Related research** | semantic similarity between cards (MATCH engine, `kind: 'card'`) + declared `cites`/`related` links | **P1** |
| 2 | **Similar projects** | same engine, `kind: 'project'` cards + card↔card cosine in one IDF space | **P1** |
| 3 | **Duplicate documents** | opt-in **fingerprints**: sha256 of normalized content, query-only (never listed), both sides opt in | **P1** |
| 4 | **Previously solved problems** | `problem`/`solution` card kinds + `solves` links; `hivv mind solved "<problem>"` | **P2 ✅** |
| 5 | **Related technical expertise** | `expertise` cards + per-home concept profile (what this home's cards are *about*) | **P2 ✅** |
| 6 | **Emerging ideas** | temporal concept rise across homes (deterministic) + novelty via a linear autoencoder over card vectors (guard.js pattern) | **P3 ✅** |

**Architecture mapping** (the brief's four techniques → where they live):

| Technique | Where | When |
|---|---|---|
| Embedding models | MATCH's hashed concept vectors (deterministic core) + `embed.js` optional neural layer — MIND inherits both, zero new deps | P1 |
| Knowledge graph embeddings | cards + links + concepts join the HIVV-NET heterogeneous graph; embeddings come from the existing GraphSAGE export | P4 |
| Graph Neural Networks | HIVV-NET already IS the GNN (GraphSAGE → GAT); cards become `knowledge` nodes with declared edges, H1 link prediction suggests related research *structurally* | P4 |
| Autoencoders | linear AE over card concept-vectors (power iteration, exactly `guard.js`'s honest PCA) — reconstruction error = novelty, `insufficient_data → null` | P3 |

---

## 2. Architecture — one engine, many surfaces

```
  hivv mind advertise ──► ┌──────────────────────────────────────────┐
  POST /api/mind/cards   │  api/lib/mind.js      THE CARD LAYER      │
  ─────────────────────► │  ├─ sanitize: 6 fields, caps, REFUSE the │
                         │  │  rest (law 1)                         │
                         │  ├─ store: Postgres | memory ring       │
                         │  ├─ fingerprints (opt-in, query-only)   │
                         │  └─ links (declared related/cites/…)     │
                         └───────────────┬──────────────────────────┘
                                         │ listForIndex() — source #4
                         ┌───────────────▼──────────────────────────┐
  hivv match "…"  ─────► │  api/lib/match.js      THE ENGINE        │
  POST /api/match        │  bees · capabilities · tools · CARDS     │
  POST /api/mind/search ─►  same tokenizer · same IDF space · same  │
                         │  named components · digest-only logs     │
                         └───────────────┬──────────────────────────┘
                                         │ optional
                         ┌───────────────▼──────────────────────────┐
                         │  api/lib/embed.js  neural layer (1.5s)   │
                         └──────────────────────────────────────────┘

  surfaces:  GET|POST /api/mind/*   ·   hivv mind …   ·   hivv match kinds=card
             (P4) HIVV-NET snapshot gains knowledge nodes + link edges
```

**The integration is one line of philosophy:** cards become a fourth index
source in `match.buildIndex()` — exactly how the toolkit catalog plugs in
today (lazy `require`, `try/catch`, absent → fine). The instant a card is
published, `hivv match "…"` can discover it alongside bees, in the same
vector space, with the same explainability. **One engine, one IDF space, no
second scorer to drift.**

Changes to `match.js` are deliberately tiny:
1. source #4: `require('./mind').listForIndex()` inside `buildIndex` (lazy, try/catch);
2. export `scoreDocs` + `invalidateIndex()` (already exists internally — publishing a card must refresh the index before the 60 s TTL).

`mind.js` requires `match.js` **lazily at call time** (and match requires mind
lazily inside `buildIndex`) — both directions deferred, no cycle at load.

---

## 3. Schema — migration `039_hivv_mind.sql`

```sql
CREATE TABLE IF NOT EXISTS hivv_mind_cards (
    card_id     UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    principal   TEXT NOT NULL,            -- who advertised: user:<id> | visitor:<id> | node:<id>
    node_id     TEXT,                     -- the advertising home, when the publisher is a bee
    kind        TEXT NOT NULL DEFAULT 'research'
                CHECK (kind IN ('research','project','problem','solution','expertise','idea')),
    title       TEXT NOT NULL,            -- 1..200 chars (enforced in JS before INSERT)
    abstract    TEXT NOT NULL,            -- 1..1000 chars — DECLARED PUBLIC by publishing
    tags        TEXT[] NOT NULL DEFAULT '{}',   -- ≤10 × ≤40 chars
    visibility  TEXT NOT NULL DEFAULT 'hive'
                CHECK (visibility IN ('public','hive')),
    doc_count   INT,                      -- size of the underlying KB (declared, nullable)
    url         TEXT,                     -- optional public link (http/https, ≤300)
    created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_hivv_mind_cards_kind ON hivv_mind_cards (kind, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_hivv_mind_cards_visibility ON hivv_mind_cards (visibility, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_hivv_mind_cards_principal ON hivv_mind_cards (principal);

CREATE TABLE IF NOT EXISTS hivv_mind_links (
    src         UUID NOT NULL REFERENCES hivv_mind_cards(card_id) ON DELETE CASCADE,
    dst_card    UUID REFERENCES hivv_mind_cards(card_id) ON DELETE CASCADE,
    dst_url     TEXT,
    kind        TEXT NOT NULL DEFAULT 'related'
                CHECK (kind IN ('related','cites','solves','extends')),
    principal   TEXT NOT NULL,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CHECK ( (dst_card IS NULL) <> (dst_url IS NULL) ),   -- exactly one target
    PRIMARY KEY (src, dst_card, dst_url, kind)            -- NULLs distinct in PG keys
);

CREATE TABLE IF NOT EXISTS hivv_mind_fingerprints (
    fp          TEXT NOT NULL,            -- sha256 hex of the NORMALIZED document
    card_id     UUID NOT NULL REFERENCES hivv_mind_cards(card_id) ON DELETE CASCADE,
    principal   TEXT NOT NULL,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (fp, card_id)
);
CREATE INDEX IF NOT EXISTS idx_hivv_mind_fingerprints_fp ON hivv_mind_fingerprints (fp);

-- the two capabilities (full 008 shape: label + description + consent)
INSERT INTO hivv_capabilities (key, label, tier, description, default_verdict, requires_consent)
VALUES (
    'knowledge.advertise', 'HIVV-MIND — advertise knowledge', 'side-effect',
    'publish/retract a knowledge card or fingerprint — an abstraction leaves the home',
    'ask', true
), (
    'knowledge.discover', 'HIVV-MIND — discover knowledge', 'read',
    'search/list/similar over cards that were PUBLISHED — reads only what already left',
    'allow', false
)
ON CONFLICT (key) DO NOTHING;
```

Idempotent throughout (Known Issue 6: a failing migration only warns — every
statement re-runs safely), and `mind.ensureSchema()` self-heals on first write
so a box that never ran 039 still works.

**The offline mirror must move in lockstep:** `BUILTIN_CAPABILITIES` in
`api/lib/capabilities.js` mirrors the registry for no-DB/local mode — both new
keys go there too, or local-first publishes a different capability surface
than the hub (the exact drift the mirror's comment warns about).

**Why `knowledge.discover` is allow-tier:** it reads *only what was already
published* (law 2) — same reasoning as `local.computation` gating MATCH.
**Why `knowledge.advertise` is ask-tier:** publishing is a side effect that
puts your abstraction in front of strangers; the first publish from any
principal mints a grant a human answers (`hivv approve`), standing grants lift
it afterwards — the existing gate, no new machinery.

---

## 4. The privacy model (the heart of the feature)

### 4.1 The advertisement contract

| Field | Cap | Notes |
|---|---|---|
| `title` | 1..200 chars | required |
| `abstract` | 1..1000 chars | required — **publishing it IS the consent** |
| `kind` | enum of 6 | default `research` |
| `tags` | ≤10 × ≤40 chars | free-text labels, also resolved to ontology concepts |
| `visibility` | `public` \| `hive` | **default `hive`** (conservative: world-visibility is affirmatively chosen) |
| `url` | http(s) ≤300 | optional public pointer |
| `doc_count` | 0..1,000,000 | declared size of the underlying KB — a number, never its contents |
| `fingerprint` | sha256 hex + `dedupe: true` | **separate opt-in**, §4.3 |

Everything else is `400 refused_field`. Server-computed fields (`card_id`,
`concepts`, `vector`, `created_at`, `principal`) are equally unaccepted —
you cannot forge another home's identity onto a card.

### 4.2 Visibility

| Tier | Who sees it |
|---|---|
| `public` | everyone — anonymous visitors, the site, partner API |
| `hive` | any **signed identity** (session · signed `hivv_visitor` cookie · proven node secret) — the same identity bar the tool routes use |

Listing and search filter by tier on every path; a `hive` card never appears
in an anonymous response (not its title, not its count, not its existence —
`null` result, not an empty admission).

### 4.3 Fingerprints — duplicate detection without disclosure

A home that wants to know *"who else already holds this exact document?"*
publishes `sha256(file bytes)` — the same digest `sha256sum` prints, so two
homes holding the same file agree without ever comparing content — **with
`dedupe: true`**: an explicit, per-document opt-in. The door:

```
POST /api/mind/dedupe  {sha256s: [hex, …]}
  → {matches: [{fp, count, holders?}]}
```

- **Query-only.** Fingerprints are never returned by `GET /api/mind/cards`,
  never listed, never enumerable. You can only ask about a hash you already
  possess — which means you already possess the document.
- **The exposure, documented honestly:** publishing a fingerprint reveals
  *that you hold this exact document* to anyone who also has it (or a
  candidate corpus — a membership oracle over the opt-in set). That is the
  price of cross-home dedupe without PSI; it is why dedupe is per-fingerprint
  opt-in, not automatic.
- Anonymous queriers get `count` only; signed identities get `holders`
  (home + card ref), so a stranger cannot harvest the holder list.
- The door is rate-limited and policy-gated (`knowledge.discover`), audited
  like every other gate call.

### 4.4 What MIND never stores

raw documents · file paths · query text (digest only) · embeddings of private
text (only of the declared abstract) · anything a caller tried to sneak past
§4.1 (it never reaches the store — it never reaches the logger either).

---

## 5. Surfaces

### 5.1 HTTP — `api/routes/mind-routes.js` (mounted at `/api`)

| Door | Shape | Gate |
|---|---|---|
| `POST /api/mind/cards` | publish → `{ok, card_id, concepts, visibility}` · 400 `refused_field` | `knowledge.advertise` |
| `DELETE /api/mind/cards/:id` | retract (publisher only; operator may retract any) | `knowledge.advertise` |
| `GET /api/mind/cards` | list `?kind=&visibility=&limit=` — visibility-filtered | `knowledge.discover` |
| `GET /api/mind/cards/:id` | one card (+ declared links) | `knowledge.discover` |
| `POST /api/mind/search` | `{query, top_k?}` → `match.match({query, kinds:['card']})` — digest-only, explainable | `knowledge.discover` |
| `GET /api/mind/similar/:id` | top-k cosine + concept Jaccard over card docs, `why[]` | `knowledge.discover` |
| `POST /api/mind/links` | declare `src --kind--> dst_card\|dst_url` | `knowledge.advertise` |
| `POST /api/mind/dedupe` | §4.3 | `knowledge.discover` |
| `GET /api/mind/topics` | concept frequency over recent cards (P3: + temporal rise) | `knowledge.discover` |

Every response carries the `X-Hivv-Policy` receipt (ALLOW names its rule —
never a bare 200 without justification). Caller identity comes from
`_requester(req)` — the same principal derivation MATCH uses (session →
signed visitor cookie → proven node secret). Write doors carry a per-IP
sliding-window limiter (429 + `Retry-After`, the `match-routes` pattern — the
global limiter keys on a client-rotatable header, so write doors never rely
on it alone) and `express.json({limit: '64kb'})`.

### 5.2 CLI — `hivv mind`

```
$ hivv mind search "distributed task leasing behind NAT"
HIVV-MIND · engine=deterministic · concepts: distributed · networking
  #  KIND      TITLE                        HOME    SCORE  WHY
  1  research  Lease recovery for relay…    ashy    0.83   distributed · networking
  2  project   HIVV relay queue v2          yalla   0.71   networking · queue
$ hivv mind advertise --kind research --title "…" --abstract "…" --tags a,b
$ hivv mind cards [--kind K] · mind show <id> · mind similar <id>
$ hivv mind dedupe ~/papers/x.pdf          # sha256 computed LOCALLY, hash only sent
$ hivv mind retract <id> · mind link <src> --to <dst|url> --as cites
```

Dispatch follows the existing table pattern (`cmd_mind` + `COMMANDS["mind"]` +
`sub.add_parser`) — no new machinery. `dedupe` hashes the file **on the box**
and ships only the hex; the file never travels.

### 5.3 Discovery cross-surface

`hivv match "…"` returns cards alongside bees/capabilities/tools (`kinds`
filterable) — knowledge becomes discoverable from the door the hive already
knows. P4 adds the HIVV-NET graph door (§7).

---

## 6. Scoring (inherited, not reinvented)

`hivv mind search` **is** `match.match({kinds:['card']})` — same tokenizer,
same hashed 384-dim concept vectors, same IDF space, same named components
(`semantic · lexical · ontology · learned`), same bounded learner
(`[0.80, 1.25]`), same digest-only log. Nothing about scoring is duplicated.

`mind.similar(id)` scores candidate cards through the SAME `scoreDocs`
exported from match, using the index's own IDF — so "similar" and "search"
can never disagree about what is related. Ties break on label (stable output).

---

## 7. P4 — the graph brain joins in (HIVV-NET integration)

Cards are exactly what `build_snapshot.py` already calls **knowledge nodes**.
P4 (after P1–P3 prove the store):

1. snapshot source: `hivv_mind_cards` → knowledge nodes (features = kind +
   concepts + visibility; **abstracts stay out of the graph** — the snapshot
   carries structure, never advertisement text beyond concept ids);
2. edges: `home -[advertises]-> card` · `card -[related|cites|solves|extends]-> card`;
3. **H1 link prediction** over that structure suggests related research the
   cosine misses (same *structural* neighborhood, different vocabulary) —
   inductive, so a brand-new home's cards get ranked from features + neighbors;
4. KG embeddings (TransE-style over `concept—card—concept`) stay a **v2
   research note**, not a commitment — GraphSAGE already embeds the same
   relations, and a second embedding space would have to justify itself.

The mechanics, from the graph's own law: today's `knowledge` nodes come from
`hivv_memory` (**keys/tags only — `value` is never even in the SELECT**), and
they are near-orphans: no edge links a knowledge node to its owner. Cards add
that missing edge — and it is a **privacy-bearing** one: every edge except
`satisfied` aggregates *both directions*, so `home -[advertises]-> card`
flows card features into home embeddings by design. That is exactly what
affinity should mean — which is why only *structure* (kind · concept ids ·
visibility) enters, never abstract text: new `SPECS` entries in
`ml/hivv_net/model.py` and one `EDGE_RULES` line in `graph.py`, validated by
`validate()`, retrained by the existing `ml/refresh.py` loop (graph_hash
changes → artifacts are a set, never hand-edited).

The privacy law carries: raw prompts never entered the graph (HIVV-NET law),
raw abstracts don't either.

**Shipped (P4)**: `_QUERIES` selects card **structure only** (id · node_id ·
kind · concepts · visibility · created_at — no title, no abstract in the
SQL itself, the same first line the memory value law uses); build_graph
turns rows into `knowledge:c<uuid>` nodes carrying `card_kind · concepts ·
visibility · age_days`, adds `home -[advertises]-> card` for node-backed
publishers, and wires the four declared link relations (URL targets never
become nodes — both ends must exist). SPECS knowledge layout extended to
`[age_days, tags, card_kind, concepts, visibility]` — memory nodes ride it
as UNK/empty (vectorize's .get guards make missing features safe by
construction). Pinned by `test_mind_cards_structure_only_in_graph` (planted
title/abstract in the ROW must never reach the blob) and a torch test that
fit→vectorize→embed→propagate stays finite with cards present and that
`advertises` aggregates both ways — the privacy-bearing edge working as
designed.

---

## 8. P3 — emerging ideas (honest by construction)

Two signals, deterministic first:

1. **Temporal rise**: per-concept card counts in a 7-day window vs the
   prior baseline; a concept appearing across **≥2 different homes** with a
   rising slope is *emerging* (one home's diary is not a trend). `null` when
   the window has no data — never 0.
2. **Novelty**: a linear autoencoder (power iteration, guard.js's honest PCA)
   over card concept-vectors; reconstruction error = "nothing like this has
   been advertised before." `< N observations → insufficient_data`, same law
   as GUARD's AE — it never blocks, never fakes confidence.

`hivv mind emerging` prints both with their evidence.

**Shipped**: `GET /api/mind/emerging` returns `rise` (observed flag;
concepts **null** when the window is empty — never 0; per-concept `cards ·
homes · cards_prev · rising · emerging`, where emerging = rising AND
≥2 distinct homes, visibility-filtered BEFORE the math so a hive home
never makes an anonymous trend) and `novelty` (top-K=2 power-iteration PCA
over centered concept multi-hots, deterministic asymmetric init, reconstruction
error clamped to [0,1]; below `MIN_CARDS=10` or `MIN_DIMS=3` →
`insufficient_data` with `need` attached — never a fabricated score;
a conceptless card reports `novelty: null`). CLI: `hivv mind emerging`.

---

## 9. Tests

| Suite | What it pins |
|---|---|
| `api/tests/mind.test.js` (new, unit — no gateway) | **law 1**: every non-contract field refused 400, and a refused body never reaches the store or the log · caps (title/abstract/tags bounds) · **visibility**: a `hive` card is invisible to an anonymous reader in list, get, search AND similar · local-first full path (memory ring, `pool null`) · fingerprints query-only (a card GET never returns one) + both-sides opt-in · dedupe returns count to anon, holders to signed · similar shares match's IDF space (a card found by search is found by similar) · publish invalidates the index · links: exactly-one-target CHECK · retract removes from index |
| `api/tests/match.test.js` (extend) | cards appear as `kind:'card'` docs; absent mind.js (local install) → buildIndex still succeeds (source absent = fine, like toolkit) |
| `tests/test_mind.py` (new, pytest) | `mind` dispatches to `cmd_mind` · help lists subcommands · unknown action dies loud (NEVER chats) · `dedupe` hashes locally and sends hex only · migration 039 idempotent-shape + both capability rows present in SQL **and** `BUILTIN_CAPABILITIES` (mirror parity) |
| `tests/test_testmap.py` (regen) | `scripts/refresh-generated.sh` after adding files |

Gate: `python3 -m pytest tests/ -q` — one green run before push (deploy's
gate + rollback are the rest).

---

## 10. Build order

1. plan (this file)
2. migration `039_hivv_mind.sql` (tables + two capability rows, full 008 shape)
3. `api/lib/capabilities.js` — `BUILTIN_CAPABILITIES` mirror (lockstep law)
4. `api/lib/mind.js` — sanitize (law 1) · store (PG + memory ring) ·
   ensureSchema · listForIndex · similar · links · fingerprints · topics
5. `api/lib/match.js` — source #4 + export `scoreDocs`/`invalidateIndex`
6. `api/routes/mind-routes.js` + `server.js` mount (inject pattern, line 4056 block)
7. CLI `hivv mind` (four places: parser · COMMANDS · cmd_mind · help table)
8. tests (`api/tests/mind.test.js`, `tests/test_mind.py`, match extend)
9. `scripts/refresh-generated.sh` (TESTMAP + FILE_INDEX)
10. one green run → push `feat/hivv-mind`

P2 (solved/expertise) shipped as `feat/hivv-mind-p2` — `GET /api/mind/
solutions/:id` (declared `solves` links + nearest solutions), `GET /api/mind/
expertise` (per-home rollup, law-5 filtered), `card_kinds` on search, CLI
`hivv mind solved|solutions|expertise`. P3 (emerging), P4 (HIVV-NET) follow.

---

## 11. Explicitly out of scope for v1 (v2 queue)

- **Private-set-intersection dedupe** — ✅ **SHIPPED as OPRF blind
  fingerprints** (`api/lib/oprf.js` + `POST /api/mind/oprf`): the client
  blinds (x^r), the hub evaluates (blinded^k), the client unblinds → x^k
  truncated to the top 256 bits (same 64-hex shape as always). A leaked
  database now confirms NOTHING without the installation's key
  (`$HIVV_DATA_DIR/.mind-oprf-key`, 0600, durable — losing it fails SAFE:
  stored fingerprints become opaque junk, never an oracle). Honest residual:
  the KEY HOLDER (the hub) retains an offline dictionary check — third
  parties are blind, the key holder is not; strictly better than plain
  sha256 where EVERY candidate-corpus holder was an attacker. The wire
  carries only blinded values; plain digests are REFUSED at publish
  (`fingerprint_algo: 'oprf-v1'` required). Timing: fixed-iteration
  branchless square-and-multiply — not formally constant-time, honestly
  documented as raising the bar, not claiming masking. Nets: a length pin
  (a hallucinated 1536-bit fragment shipped first and only the 512-char
  assertion caught it — both sides shared the same wrong constant), MR
  primality of p AND q, python↔node parity on a fixed digest, and a live
  door check in the deploy gate.
- pgvector / ANN index (hundreds of 384-dim cards = microseconds; cargo cult).
- Cross-encoder reranker (needs the neural layer proven first — MATCH v2).
- MCP `mind` tool + toolkit entry — ✅ SHIPPED (the `mind` toolkit tool:
  four surfaces from one entry — MCP + chat loop + `hivv call` + invoke).
- Dashboard page (Command Center 🧠 pane) — **deferred with intent**: the
  observatory session just rebuilt the panel/nav surface (their own page +
  `hivv-nav.js`), a MIND pane over zero cards adds nothing, and two
  sessions editing `command-center.html` in parallel is how panels break.
  Revisit when the hive has cards worth showing — the API doors are all
  live for it.
- Auto-learning tag vocabularies from feedback (the match log already grows
  the data for it).
