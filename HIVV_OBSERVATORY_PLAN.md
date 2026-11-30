# HIVV-OBSERVATORY — one window on the whole hive

**Status:** O1+O2 **SHIPPED** (2026-11-29, `68ab002`) · O3–O5 **BUILD PLAN** · Priority: MEDIUM
**Companions:** [`HIVV_MEMORY_PLAN.md`](HIVV_MEMORY_PLAN.md) · [`HIVV_PULSE_PLAN.md`](HIVV_PULSE_PLAN.md) ·
[`HIVV_GUARD_PLAN.md`](HIVV_GUARD_PLAN.md) · AGENTS.md "live numbers" law · `public_html/js/hivv-live.js` ·
`public_html/js/hivv-nav.js`

> **What it is:** the intelligence, visibility and control center for the
> whole HIVV ecosystem — **five capabilities over one page**:
> **SEE · UNDERSTAND · PREDICT · IMPROVE · CONTROL**. The nervous system's
> control room, not another dashboard.
>
> **What it is NOT:** no mutation (CONTROL is an *inventory* of what you may
> do and where to do it — never a button that changes state), no invented
> numbers, no second nav, no CDN (CSP `script-src 'self'`).

---

## 0. The laws

1. **Every number is measured** — `data-hivv-stat` bindings from
   `/api/hivv/stats` only; `null` → em dash, never 0; a failed fetch shows
   "—", never a stale lie (the live-numbers law, applied wholesale).
2. **One nav** — the page loads `/js/hivv-nav.js` and is **added to its
   GROUPS inventory**; `api/tests/nav.test.js` fails otherwise. No
   hand-written nav, ever.
3. **Public-first — by construction, not by retry.** Every panel reads a
   `/api/observatory/*` door, and those doors only ever assemble public
   projections (law 8), so an operator-gated endpoint is never requested
   and a 401/403 cannot occur. This **replaces** the original "retry once
   with `?view=public` and badge the panel" idiom: it shipped first, and
   was removed when the console noise it caused was reported (guard 401 ×3,
   slo 403 ×2 every refresh — a browser holds no operator credential to
   upgrade to, and both panels render the same fields either way). A dead
   door still degrades to an in-place banner, never an error wall.
4. **Local libs only** — Chart.js, d3, Leaflet from `/lib/`; no CDN tag may
   appear in the page.
5. **Explainability over spectacle** — every panel states its source
   endpoint in a `title` tooltip ("source: /api/telemetry/slo"). A chart
   nobody can trace is a decoration.
6. **Read-only** — the page issues GETs. **Every `/api/observatory/*` door
   is a GET and assembles only.** CONTROL returns `{actions:[…]}` — deep
   links to where an authorized human acts — and never acts itself. No
   grant, no config, no delete may ever be reachable from this page.
7. **Cheap and bounded** — one shared `fetchJSON` registry with per-panel
   intervals (5s ticker → 30s charts → 60s slow panels), `visibilitychange`
   pauses polling. The page never hammers the gateway from fifty
   independent `setInterval`s.
8. **A door never leaks more than the doors it aggregates already leak.**
   Each capability door assembles the **public projection** of its sources:
   guard's `view=public` (bands + counts, **no node ids**), memory's
   anonymous stats (counts only, `recent: []`), mind's public cards,
   proposals' non-red-team list, policy's global defaults. An operator view
   is a *separate, explicitly gated* door — never a query flag on a public
   one.
9. **Per-source degradation** — a door returns `ok: true` with a
   `sources: {name: "ok" | "degraded" | "absent", …}` health map and `null`
   for the dead field. **One dead source never 500s a door**, and a door
   that answers with partial truth beats a door that answers with none.
   `null` means *no data*, never `0`.

---

## 1. Why this page — the gap it fills

| Existing surface | What it is | What it is not |
|---|---|---|
| `command-center.html` | the operator cockpit: 13 views, mutation buttons, policy/grants, settings | not public, not calm, not "one glance" |
| `hivv-dashboard.html` | governance lens: agents, provenance, decisions, demo-data toggles | not about the network's health or knowledge |
| `status.html` / `/api/public/status` | uptime strip | no depth: no knowledge, no prediction, no trust |
| `/live/ · /map/ · /logs/` | single-aspect live feeds | each one is a room; nobody has the corridor |
| **HIVV-OBSERVATORY** | **the corridor**: five capabilities, one page, public, measured, every number traceable | no mutation (that is Command Center's job) |

**Observability ≠ monitoring.** Monitoring says something is wrong.
Observability explains *why it happened, what it affected, what came before,
what is likely next, and what to do.* That is exactly the five capabilities.

---

## 2. The five capabilities — each is one door

**File:** `api/routes/observatory-routes.js`, mounted at `/api/observatory`.
The doors assemble from the **libs directly** (`require('../lib/…')`) — never
by HTTP self-fetch. A loopback request inherits operator rights
(`proposal-routes.js:169`), so a self-fetching door would silently escalate
every public read into an admin read.

| # | Capability | Question | Door | Sources (all existing) | Page panels |
|---|---|---|---|---|---|
| 1 | **SEE** | what is happening? | `GET /api/observatory/see?hours=24` | `_buildStats()` · `buildTimeline(hours)` · orchestrator roster (coarse) | Vitals · Traffic · Latency band · Model & endpoint mix · Contribution |
| 2 | **UNDERSTAND** | why, and what does it affect? | `GET /api/observatory/understand` | `guard.overview()` (public) · `hivv-mem.stats()` (anon) · `mind.list/topics` (public) · `router.routePreview()` — the 11 factors | Trust · Knowledge · Routing explainability |
| 3 | **PREDICT** | what is coming? | `GET /api/observatory/predict` | `pulse.state/forecast/schedule` | Forecast band · best window · model freshness |
| 4 | **IMPROVE** | what should change, and what is already changing? | `GET /api/observatory/improve` | `proposal.list/stats` (non-red-team) · `telemetry.slo()` · guard signals · incident counts | Proposals in flight · attention list (SLO breaches, active signals) |
| 5 | **CONTROL** | what may I do, and where? | `GET /api/observatory/control` | `policy.defaults/stats/pendingCount/verifyChain` + a static deep-link inventory | Action inventory · policy defaults · pending grants · audit chain |

Plus **`GET /api/observatory/manifest`** — the machine-readable contract: the
five capability ids, their doors, their source endpoints, their recommended
poll intervals, and the read-only law. **An agent lands on the manifest and
knows how to ask.**

### The shared assembly (one code, two consumers)

`honey-routes.js` owns the vitals and timeline queries. Rather than let two
files hold two copies that can disagree, the observatory door calls the
**same functions**:

```js
// honey-routes.js
async function _buildStats() { … }            // already a function — export it
async function buildTimeline(hours) { … }      // extract from the /timeline handler
module.exports = router;
router._buildStats = _buildStats;
router.buildTimeline = buildTimeline;
```

The handler becomes `res.json(await buildTimeline(req.query.hours))`. One
query, two doors, impossible to drift.

### Door response shape (law 9)

```jsonc
{
  "ok": true,
  "capability": "understand",
  "ts": 1796003015047,
  "trust":   { "ok": true, "bands": {…}, "active_signals": […], "law": "…" },
  "knowledge": { "memory": {…}, "cards": […], "topics": […] },
  "routing": { "mode": "balanced", "capability": "reasoning", "candidates": […] },
  "sources": { "trust": "ok", "memory": "ok", "cards": "ok", "routing": "degraded" }
}
```

Each sub-assembly is wrapped: a throw or a `pool === null` answer becomes
`null` + a `sources` entry, never a throw out of the door.

---

## 3. What shipped — O1 + O2 (the six original panels)

`public_html/observatory.html` + `public_html/js/observatory.js`, nav entry,
`tests/test_observatory.py`.

| Panel | Source | Status |
|---|---|---|
| A Vitals | `/api/hivv/stats` via `hivv-live.js` (`data-hivv-stat`) | shipped |
| B Traffic + B2 latency + B3 model/endpoint mix | `/api/hive/timeline` | shipped |
| D Trust (guard bands · incidents · SLO) | `/api/guard/overview?view=public` · `/api/control/incidents` · `/api/telemetry/slo?view=public` | shipped |
| E Prediction (forecast band · best window) | `/api/pulse/{status,forecast,schedule}` | shipped |
| F Contribution (leaderboard · goal · events) | `/api/hive/{leaderboard,goal,events}` | shipped |
| **C Knowledge** | `/api/memory/stats` + `/api/mind/{cards,topics,emerging}` | **O3 — unblocked (both shipped)** |
| **G Routing explainability** | `/api/capabilities/route/dry-run` (the 11 factors) | **O4** |

**The page is being reorganised from six lettered panels into the five
capability tabs** — the panels above keep their code and their source
tooltips, they simply move under the capability they serve. Contribution
belongs to SEE (it is part of what is happening); Trust belongs to
UNDERSTAND (it explains *why*).

---

## 4. Layout

```
┌ nav (hivv-nav.js — primary row + live pill) ────────────────────────────┐
│ 🔭 OBSERVATORY        [SEE][UNDERSTAND][PREDICT][IMPROVE][CONTROL]      │
├─────────────────────────────────────────────────────────────────────────┤
│ SEE:        Vitals · Traffic · Latency · Model mix · Contribution       │
│ UNDERSTAND: Trust bands · Knowledge (memory+mind) · Routing factors     │
│ PREDICT:    Forecast band · best window · freshness refusal             │
│ IMPROVE:    Proposals in flight · attention list (SLO/signals/incidents)│
│ CONTROL:    Action inventory + deep links · policy defaults · audit     │
├─────────────────────────────────────────────────────────────────────────┤
│ footer: "every number on this page was measured · source: … · read-only"│
└─────────────────────────────────────────────────────────────────────────┘
```

**URL:** the page lives at `public_html/observatory/index.html`, so the site
serves it at **`/observatory/`** (Caddy `try_files {path}.html {path}
{path}/index.html`) — matching `/map/` and `/live/`. The nav href is
`/observatory/`.

`public_html/observatory.html` is **kept as a redirect stub** to it, so the
old URL never 404s. Stubs are never listed in the nav — only their target is
(the nav law), and `tests/test_observatory.py` pins both halves.

- **Stack:** one page, inline `<style>`, **one**
  `<script src="/js/observatory.js">` — an IIFE exporting
  `window.Observatory` (the `hivv-dashboard` inline-onclick lesson). Chart.js
  from `/lib/`. `hivv-live.js` + `hivv-nav.js` at the tail.
- **Fetch helper:** the existing `fetchJSON` registry, one tick per interval
  bucket, paused on `document.hidden`.
- **Number law in code:** vitals come only from `hivv-live`; everything else
  renders through `num()` where `null → —`, never `0`.

---

## 5. Phases

| Phase | Deliverable | Status |
|---|---|---|
| **O1** — shell + A + B | page, nav entry, hivv-live bindings, traffic charts, fetch registry | ✅ shipped |
| **O2** — D + E + F | guard/incidents/SLO, pulse forecast band, leaderboard/goal/events | ✅ shipped |
| **O3** — the five capability doors + manifest | `observatory-routes.js`, shared assembly (`buildTimeline` · `buildEvents` · `buildStatsCached`), mount + inject | ✅ shipped |
| **O4** — page restructure into 5 tabs + C Knowledge + G Routing | page moved to `observatory/index.html` (`/observatory/`), knowledge panel (O3's, identity-gated), routing factors | ✅ shipped |
| **O5** — CONTROL action inventory | policy defaults, pending grants, audit chain, deep links | ✅ shipped |

O3–O5 ship together: the doors exist before the page asks for them, so no
panel ever renders a permanent dash against an unmounted endpoint (law 5).

**Two things the build taught us** (both pinned by tests):

1. **A guard helper must answer with a boolean.** `_readDoor` originally
   did `return res.status(429).json(…)` — which returns the *response
   object*, truthy — so every `if (!_readDoor(...)) return;` fell through
   and wrote headers twice (`ERR_HTTP_HEADERS_SENT`). It would have fired
   on every rate-limited request in production.
2. **Identity cannot be resolved at boot.** The first cut hardcoded
   `scopes: []` in the UNDERSTAND door, which would have shown a
   signed-in reader *no* memory of their own — O3's whole point. Scopes are
   now resolved per request via `keyScopesOf`, exactly as memory's own
   door does, so the door can never widen or narrow what that caller is
   allowed to see.

---

## 6. Tests

| File | Pins |
|---|---|
| `api/tests/nav.test.js` | the page is listed in `hivv-nav.js` GROUPS and its href resolves (auto-fails if forgotten) |
| `api/tests/observatory.test.js` **(written — 13 tests)** | manifest names all five capabilities + the read-only law · every door answers `ok:true` **with a `sources` map** · **law 9**: a source that *throws* still yields `ok:true` marked `degraded`, while a source that reports absence is `absent` not `degraded` · **law 8**: trust carries no `worst`/node ids and the incident query selects aggregates only · **law 6**: control declares `read_only` and returns same-origin *links*, never a verb · `pending` is never `-1` · an unknown door 404s with the real list · the 60/min limiter refuses a flood · page loads local scripts only · `window.Observatory` exported · vitals bound not typed · **the doors never HTTP self-fetch** |
| `tests/test_observatory.py` (19 tests) | page at `observatory/index.html` + registered in the nav · every fetched endpoint exists in its route file · **O3 identity law**: scopes resolved *per request*, never frozen at boot · source tooltips · vitals declared not typed |
| `tests/test_observatory.py` (pytest — the gate) | page exists at the new path + registered in the nav inventory (JS laws run under `node -e`), endpoint list matches mounted routes, no CDN references, source-tooltip law, vitals declared not typed |

**After adding files:** `scripts/refresh-generated.sh`, `hivv tests-for
--diff`, one green pytest, merge → `scripts/deploy.sh`.

---

## 7. Success

A stranger opens **`/observatory/`** and within ten seconds can answer all
five questions: *what is happening · why · what is coming · what should
change · what may I do about it* — **with every number traceable to an
endpoint, nothing on the page that could not defend itself in an audit, and
an AI agent that reads `/api/observatory/manifest` answering the same five
questions from the same assembly code.**
