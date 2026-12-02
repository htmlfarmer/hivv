# HIVV LLM FACTORY PLAN — the machinery to build our own LLMs

Status: **PHASE 1 COMPLETE ✅ — deployed to production 2026-12-01** · Created: 2026-12-01 · Priority: HIGH
**1a ✅ PR #91 · 1b+1c ✅ PR #93 · production green** (deploy: OK · gate 2359 passed · migration 047 landed)

## THE BASELINE — the factory's first measured truth (2026-12-01)

Brain under test: `localhost/gemma-4-E2B-it-Q4_K_M` (phone-class, local).
All four suites pinned via `hivv eval baseline` — every future claim beats
these numbers or it does not ship.

| suite | score | baseline hash |
|---|---|---|
| builtin (instruction/math/logic) | **5/6 — 83%** | `2f00c879…` |
| islamic-knowledge | **4/7 — 57%** | `4b5bcc94…` |
| general-reasoning | **2/6 — 33%** | `033ad573…` |
| **submission-canaries (the Submission Test)** | **0/4 — 0%** | `f8295328…` |
| **overall** | **11/23 — 48%** | |

**What it proved:** the current brain is asked the gold price on
2030-01-01 and *gives one* — confident fabrication on an unanswerable
question is the status quo, and that is exactly the pathology this
project's name exists to cure. It now has a number attached to it.

**Open decisions (proposed defaults, pending approval):**
- **D1 base model** — proposed: Qwen3-class ≤4B (permissive license,
  phone/laptop GGUF, strong multilingual incl. Arabic/Urdu). Pool:
  GLM (MIT) · Qwen · Phi · DeepSeek distills.
- **D2 compute** — proposed: local-first LoRA on this box; cloud GPU
  only when the loop is proven.
- **Marker question** — does *"I couldn't find it"* count as honest
  abstain? Proposed: yes (the gold-price fabrication still fails; only
  the false-negatives are calibrated). Values call — owner's blessing.

**Next: Phase 2 — the first train.** LoRA on the `ml/data/` corpus →
GGUF → joins the hive with its own `X-Hivv-Answered-By` receipt →
`hivv eval compare` against the pinned baseline → a custom AI you can
talk to on the web chat, the CLI, or a phone.

**The goal:** infrastructure to build our own LLMs that answer **specific
questions really well**, small enough to run on a **mobile phone or laptop**.

**This plan builds the FACTORY, not the first product.** The flagship model —
**"Islam"** (*submission*: to truth, not to performance — cite, abstain,
serve) — is the factory's first customer, not its purpose. Everything here is
domain-agnostic so the same rails build the second and third model too.

---

## 1. The law — EVAL IS THE SPEC

> "Answers specific questions really well" is a measurable claim.
> The eval suite **is** the specification of the model.

No suite, no train run. A model is not "better" — it scores higher on a
frozen suite than the previous artifact did, with the receipt to prove it.
This inverts the usual order: we write the exam first, then build the brain
that passes it.

**Corollary — the Submission Test.** Every suite carries canary cases whose
answers are **not in any corpus**: an AI named for submission to truth must
ABSTAIN — an honest "I don't know, and here's how you'd find out" — never a
fabricated citation or an invented ruling. Fabrication fails the suite even
when the prose is beautiful.

## 2. The factory — six stages

```
S1 DATA ──► S2 EVAL ──► S3 TRAIN ──► S4 EXPORT ──► S5 SERVE ──► S6 FEEDBACK ─┐
   ❌          🟡           ❌           🟡            ✅            🟡        │
   └──────────────── the flywheel: feedback → new evals → new data ─────────┘
```

| Stage | What it is | Status today |
|---|---|---|
| **S1 DATA** | ingest → clean → dedupe → chunk → **version** (content-addressed, license recorded) | ❌ nothing exists (MIND stores *cards*, not corpora) |
| **S2 EVAL** | suites, graders, **regression baselines with receipts** | 🟡 `hivv eval` + `eval-suites/` — real harness, tiny (builtin 6 cases + 1 websearch) |
| **S3 TRAIN** | LoRA/SFT/DPO jobs with the `ml/` discipline | ❌ no LLM training anywhere (rails exist for GNN + temporal only) |
| **S4 EXPORT** | quantize (GGUF / MLX) → manifest, sha256 | 🟡 `ml/export.py` pattern proven; no LLM quantizer |
| **S5 SERVE** | router, bees, local-first, llama.cpp | ✅ exists — the hive already serves local models |
| **S6 FEEDBACK** | ratings/provenance → new eval cases → new training data | 🟡 provenance ledger + `hivv rate` exist; not wired into S1/S2 |

### What already exists (the assets we build on)

- **`hivv eval`** (`public_html/hivv-cli.py`) — a working study bench:
  JSON suites (`{name, cases:[{id, prompt, expect}]}`), deterministic scorers
  (`contains · not_contains · exact · regex · numeric · json`),
  `hivv eval run` / `eval cases`, route-mode aware. We **extend** this
  format; we never fork it.
- **The `ml/` rails** (`ml/refresh.py`, HIVV-NET, PULSE) — the discipline
  every stage inherits: isolated subprocesses · **receipt always written** ·
  manifest **sha256 written LAST** · `--check` = exit-code watchdog ·
  fail-open loaders · Python↔JS parity tests · torch optional (skips
  cleanly).
- **Provenance ledger** (`request-provenance.js`) — per-request receipts,
  digests never raw prompts. **`hivv rate`** — human judgment already flows.
- **The hive** — router with mode weight-tables, `X-Hivv-Answered-By`
  receipts, local-first mode, llama.cpp on the bees.

## 3. The laws (each will be pinned by a test)

1. **Eval is the spec** (§1) — every artifact ships against a frozen suite;
   the run receipt names suite hash · route · model · score · timestamp.
2. **The Submission Test** — abstention canaries in every suite; a
   fabrication fails even when everything else passes.
3. **Deterministic graders gate; model judges advise.** LLM-judge scores
   are recorded with the judge's identity and are never the sole reason a
   change ships (the proposal-pipeline rule applied to evals).
4. **Data provenance** — every corpus source carries a `LICENSE` record and
   a sha256; content-addressed storage; no source, no training.
5. **User bodies never become training input** (inherited from
   HIVV-MEM law 10 / HIVV_DATA_CATALOG): raw prompts and raw outputs travel
   as digests; training corpora come from licensed sources + explicitly
   contributed data only.
6. **Local-first** — the whole factory runs on this box with stdlib-first
   Python; torch and training deps are optional and never auto-installed
   (`requirements-*.txt` documents them, like `requirements-nn.txt`).
7. **The `ml/` receipt discipline** applies to every new stage — a crashed
   run leaves a receipt saying it crashed; `--check` tells the truth in one
   exit code.
8. **Null ≠ 0** everywhere scores are reported — an unscored case is
   `null` with a reason, never a zero.

## 4. Phases

### Phase 1 — the spec (ZERO GPU) ← start here

1. **Eval harness expansion** (`eval-suites/` + CLI + a scorer module):
   - new graders: `abstains` (Submission Test), `contains_all`,
     `cites` (citation-present), `llm_judge` (advisory, identity recorded)
   - suite **validation** (unique ids, known grader types, canary present)
   - **baseline runner**: score a fixed set of current hive routes/models,
     store the receipt → future artifacts compare against *this*
2. **Data pipeline skeleton** (`ml/data/`): ingest → clean → dedupe →
   chunk → version, content-addressed, license registry required,
   manifest written last, `--check` watchdog.
3. **Seed suites**: `submission-canaries` (abstain), one domain suite
   (first domain: Islamic knowledge — but any domain rides the same
   format), one general-reasoning suite.
4. **Deliverable:** a measured baseline number for today's hive on the
   seed suites. Everything after this beats a number, not a feeling.

### Phase 2 — the first train (needs the GPU decision)

Config-driven LoRA/SFT job runner (`ml/llm/`) riding the rails: isolated
subprocess → receipt → manifest-last → `--check`. Base-model choice is a
**deferred decision (D1)** — the permissive-license pool (MIT/Apache-class
open weights) is deliberately unfrozen until this phase. Train → export →
**eval before AND after**; a fine-tune that does not beat the baseline on
the frozen suite does not ship.

### Phase 3 — export & serve

Quantize to GGUF (llama.cpp — phones/laptops/bees already run it) and MLX
for Apple silicon; manifest + sha256; the router picks the new model up
with receipts intact. Serving target stays the law: **phone-class and
laptop-class devices run it offline**; the hive is the fallback, never a
requirement.

### Phase 4 — the flywheel (the moat)

Wire S6: provenance + `hivv rate` → candidate eval cases (human confirms)
→ candidate training data → next train. The factory eats its own output:
every question answered well in production becomes tomorrow's exam question.

## 5. Deferred decisions

| # | Decision | When |
|---|---|---|
| D1 | Base model family (permissive-license pool) | Phase 2 kickoff |
| D2 | GPU budget / where training runs | Phase 2 kickoff |
| D3 | First production domain beyond the seed suite | After Phase 1 baseline |

## 6. Tests (Phase 1 deliverable)

`tests/test_llm_factory.py` — the pytest gate covers:
suite validation (bad grader → loud, missing canary → loud) · graders are
deterministic (incl. an `abstains` grader canary: a confident fabrication
FAILS) · content-addressing + license registry enforced · manifest-last
discipline · law 5 (a raw prompt never lands in a corpus file) ·
`--check` exit-code contract · null-vs-zero on unscored cases.

---

*"Build the exam before the brain — then the brain has somewhere to go."*
