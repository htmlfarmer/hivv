# HIVV-OBSERVATORY — one window on the whole hive

**Status:** BUILD PLAN · 2026-11-29 · Priority: MEDIUM (ships after HIVV-MEMORY M1 gives it a knowledge panel)
**Companions:** [`HIVV_MEMORY_PLAN.md`](HIVV_MEMORY_PLAN.md) (the knowledge it reads) ·
AGENTS.md "live numbers" law · `public_html/js/hivv-live.js` · `public_html/js/hivv-nav.js`

> **What it is:** a single, beautiful, public-first page where a human sees
> *what the hive knows, is doing, predicts, and trusts* — without opening
> six dashboards. Not another command center: the **read-only observatory**
> next to it.
>
> **What it is NOT:** no mutation (approve/deny buttons stay in Command
> Center), no invented numbers, no second nav, no CDN (CSP `script-src 'self'`).

---

## 0. The laws

1. **Every number is measured** — `data-hivv-stat` bindings from
   `/api/hivv/stats` only; `null` → em dash, never 0; a failed fetch shows
   "—", never a stale lie (the live-numbers law, applied wholesale).
2. **One nav** — the page loads `/js/hivv-nav.js` and is **added to its
   GROUPS inventory**; `api/tests/nav.test.js` fails otherwise. No
   hand-written nav, ever.
3. **Public-first — request the projection you HAVE credentials for**
   (shipped refinement of the original "retry on 401/403" idiom): the two
   operator-gated endpoints (guard overview, telemetry SLO) are requested
   with `?view=public` **from the start**, because a first request that
   always fails for every non-loopback visitor is a console error on every
   refresh cycle (found live in the user's console: guard 401 ×3, slo 403
   ×2) — and there is no operator credential in a browser to upgrade to,
   while both panels render the same fields either way. A dead endpoint
   still degrades to an in-place banner, never an error wall.
4. **Local libs only** — Chart.js, d3, Leaflet from `/lib/`; no CDN tag may
   appear in the page (the live-numbers test pins this for existing pages;
   ours joins the same scan).
5. **Explainability over spectacle** — every panel states its source
   endpoint in a `title` tooltip ("source: /api/telemetry/slo"). A chart
   nobody can trace is a decoration.
6. **Read-only** — the page issues GETs (plus public POSTs that only
   *record feedback*). No grant, no config, no delete may ever be reachable
   from this page.
7. **Cheap and bounded** — one shared `fetchJSON` registry with per-panel
   intervals (5s ticker → 30s charts → 60s slow panels), `visibilitychange`
   pauses polling (hivv-live already does this; the rest must too). The page
   never hammers the gateway from fifty independent `setInterval`s.

---

## 1. Why this page — the gap it fills

| Existing surface | What it is | What it is not |
|---|---|---|
| `command-center.html` | the operator cockpit: 13 views, mutation buttons, policy/grants, settings | not public, not calm, not "one glance" |
| `hivv-dashboard.html` | governance lens: agents, provenance, decisions, demo-data toggles | not about the network's health or knowledge |
| `status.html` / `/api/public/status` | uptime strip | no depth: no knowledge, no prediction, no trust |
| `/live/ · /map/ · /logs/` | single-aspect live feeds | each one is a room; nobody has the corridor |
| **HIVV-OBSERVATORY** | **the corridor**: knowledge · traffic · trust · prediction · honey — one scroll, public, measured | no mutation (that is Command Center's job) |

---

## 2. The six panels (data sources are EXISTING endpoints — nothing is rebuilt)

### A. Vitals — *is the hive alive?*
- **Source:** `/api/hivv/stats` via **`hivv-live.js`** (`data-hivv-stat` bindings; the ONE binding).
- **Content:** bees online/registered · models · capacity · requests/tokens
  today · avg TTFT · honey total · bridge allowance · gateway uptime/version.
- **Interval:** 30s (hivv-live default). The bee pill already comes from nav.

### B. Traffic — *what is it doing?*
- **Source:** `GET /api/hive/timeline?hours=72` (≤120 pts; requests,
  tokens, p50/p95, avg_tps + model mix + endpoint mix).
- **Content:** Chart.js line (requests+tokens dual axis), latency band
  (p50/p95), a model-mix doughnut, endpoint-mix bar.
- **Interval:** 60s. `hours` switcher (6/24/72/168).

### C. Knowledge — *what does it know?*  ← reads HIVV-MEMORY + MIND
- **Sources:**
  - `GET /api/memory/stats` + `GET /api/memory/search?q=…` (HIVV-MEMORY M1–M3) — an
    anonymous visitor gets the *public projection* (counts by category/status
    only; bodies need identity — law 2 of the memory plan); a signed-in
    visitor sees their own scope's recent items.
  - `GET /api/mind/cards?limit=8` + `GET /api/mind/topics?days=30` — what
    homes are advertising (already public).
- **Content:** four tiles (Memories · Verified % · Decisions · Open
  commitments) + a recent-activity list (from `/api/memory/stats` recent
  events) + the MIND topic list.
- **Interval:** 60s.
- **Phase note:** ships as an honest empty state before HIVV-MEMORY lands
  (empty ≠ zero — it says *not installed / nothing recorded*).

### D. Trust — *is it healthy?*
- **Sources:** `GET /api/guard/overview?view=public` (bands + counts, **no
  node ids** — the public projection is the law) · `GET /api/control/incidents`
  (active count + by-type; operator detail degrades to counts) · SLO burn
  from `GET /api/telemetry/slo?view=public`.
- **Content:** guard band bar (excellent/good/shaky/suspect/unproven),
  incident pills by severity, four SLO chips with burn-rate colour.
- **Interval:** 30s.

### E. Prediction — *what is coming?*
- **Sources:** `GET /api/pulse/status` + `GET /api/pulse/forecast` +
  `GET /api/pulse/schedule` (all public; refusals are 200 + reason).
- **Content:** next-24h demand p10/p50/p90 band chart, "best window to run
  big jobs" line (Wilson lower bound, the scheduler's own words), model
  freshness badge (`trained_at` / `age_days` / honest *refusal* reason when
  the forecast expired).
- **Interval:** 300s (predictions do not twitch).

### F. Contribution — *who is making it happen?*
- **Sources:** `GET /api/hive/leaderboard?window=week` · `GET /api/hive/goal`
  · `GET /api/hive/events` (today's multiplier) · honey share-card SVGs.
- **Content:** top-10 bar (rank, honey, streak) · weekly goal progress ·
  active event banner · link out to `/share`.
- **Interval:** 120s.

**Optional G (operator lens, hidden for anonymous):** routing explainability
(`GET /api/capabilities/route/dry-run`) — "why would this bee answer" with
the 11 factors — shown only when the operator cookie is present. This is the
one panel that benefits from identity upgrade, proving law 3 both ways.

---

## 3. Layout and technical shape

**File:** `public_html/observatory/index.html` → served at
**`/observatory/`** (the site's directory pattern, same as `/live/`);
`public_html/observatory.html` is a redirect stub to it — stubs are never
listed in the nav, only their target (the nav law).

```
┌ nav (hivv-nav.js — primary row + live pill) ────────────────────────────┐
│ OBSERVATORY                    [6h 24h 72h 7d]        source tooltips  │
├──────────────┬──────────────┬──────────────┬──────────────┤
│ A Vitals     │ B Traffic    │ D Trust      │ E Prediction │   ← KPI row
│ (hivv-live)  │ (line chart) │ (bands/SLO)  │ (band chart) │
├──────────────┴──────────────┴──────────────┴──────────────┤
│ C Knowledge — tiles + recent activity + MIND topics        │
├────────────────────────────────┬───────────────────────────┤
│ F Contribution (leader/goal)   │ G Routing (operator only) │
├────────────────────────────────┴───────────────────────────┤
│ footer: "every number on this page was measured · source: …" │
└─────────────────────────────────────────────────────────────┘
```

- **Stack:** one page, inline `<style>` (or `/styles.css` variables),
  **one** `<script src="/js/observatory.js">` — a small IIFE exporting
  `window.Observatory` (the `hivv-dashboard` inline-onclick lesson: put
  handlers on `window`, never trap them in a closure). Chart.js + d3 from
  `/lib/`. `hivv-live.js` + `hivv-nav.js` at the tail.
- **Fetch helper:** one `fetchJSON(url, {interval, onOk, onErr})` registry —
  intervals pause on `document.hidden`, resume on visible; each panel
  renders its own error state ("source unreachable — retrying") in place.
  **No panel may blank the page**; a dead endpoint colours one tile.
- **Auth idiom:** plain same-origin fetch of public projections
  (`?view=public` requested directly — see law 3; the retry-then-badge
  machinery shipped first and was REMOVED when the console noise it caused
  was reported). No token handling, no login wall.
- **Number law in code:** block A numbers come only from `hivv-live`; every
  other number renders from its fetch payload through the `null → —` helper.
  A grep-testable rule: **no literal count digits in `observatory.js`**
  (the live-numbers test style).

---

## 4. Phases

| Phase | Deliverable | Depends on |
|---|---|---|
| **O1 — shell + A + B** | page, nav entry, hivv-live bindings, traffic charts, fetch registry, source tooltips, tests | nothing (all endpoints live today) |
| **O2 — D + E + F** | guard/incidents/SLO chips, pulse forecast band, leaderboard/goal/events | nothing |
| **O3 — C Knowledge** | memory tiles + activity + MIND topics, anonymous/public degradation | **HIVV-MEMORY M1–M3** |
| **O4 — G operator lens** | routing dry-run panel behind identity | O1–O3 |

O1+O2 can ship in one sitting (every endpoint exists — verified against the
route inventory). O3 lands with the memory plan's M3.

---

## 5. Tests

| File | Pins |
|---|---|
| `api/tests/nav.test.js` inventory | the page is listed in `hivv-nav.js` GROUPS and its href resolves (auto-fails if forgotten) |
| `api/tests/observatory.test.js` (new) | page loads `hivv-nav.js` + `hivv-live.js` + local `/lib/` only (**no CDN tag**); every fetch URL in the page exists in the route inventory; no hand-written nav; `window.Observatory` exported (the dead-button canary); `null`-helper present (no `\|\| 0` on stats paths) |
| `tests/test_observatory.py` (pytest — the gate) | page exists + registered in the nav inventory (JS laws run under `node -e`), endpoint list matches mounted routes, no CDN references, source-tooltip law |

**After adding files:** `scripts/refresh-generated.sh`, `hivv tests-for
--diff`, one green pytest, merge → `scripts/deploy.sh`.

---

## 6. Success

A stranger opens `/observatory` and within ten seconds knows: how many bees
are up, what the hive is doing right now, whether it is healthy, what it
predicts for the next day, what it has learned, and who is carrying it —
**with every number traceable to an endpoint, and nothing on the page that
could not defend itself in an audit.**
