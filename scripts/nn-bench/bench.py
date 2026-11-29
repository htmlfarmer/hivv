#!/usr/bin/env python3
"""
nn-bench — speed + quality benchmark for HIVV's own neural networks.

The question this answers:

    When the hive needs a SMALL decision — which tools does this prompt need,
    which bee should answer, is this prompt an attack — what does it cost to
    ask a NEURAL NETWORK instead of an LLM?

Baselines measured:

    rules      hand-written keyword rules. The honest floor: an NN must beat
               this or it is not worth shipping (LLMRouterBench found plenty
               of published routers that do not).
    logreg     one-vs-rest logistic regression
    mlp        scikit-learn MLPClassifier
    torch-cpu  small MLP, numpy/CPU
    torch-gpu  small MLP, CUDA (RTX 3050)
    onnx       the SAME MLP exported to ONNX, onnxruntime CPU
    ollama     qwen2.5:0.5b prompted to answer — the thing we want to stop
               paying latency + ~2116 prompt tokens for

Every NN row INCLUDES feature extraction, because that is what the request
path actually pays. Reported separately too, so it is visible what dominates.

Usage:
    python3 scripts/nn-bench/bench.py
    python3 scripts/nn-bench/bench.py --n 8000 --iters 500 --skip-ollama
    python3 scripts/nn-bench/bench.py --json results.json
"""
from __future__ import annotations

import argparse
import json
import os
import pickle
import random
import re
import statistics
import sys
import time
import urllib.request

import numpy as np

# ── the task ─────────────────────────────────────────────────────────────────
# The exact 12 tools from api/lib/toolkit.js, in a fixed order. Label index
# position IS the tool identity, so a model shipped today stays compatible.

TOOLS = [
    "web_search", "current_time", "timezone_convert", "calculator",
    "web_fetch", "http_request", "code_interpreter", "file_read",
    "file_search", "memory", "text_parser", "translate",
]
N_TOOLS = len(TOOLS)

SLOTS = {
    "TOPIC": ["quantum computing", "climate change", "hivv.org routing",
              "distributed systems", "neural networks", "Pakistani cuisine",
              "space exploration", "renewable energy", "machine learning",
              "the history of cryptography"],
    "PERSON": ["Albert Einstein", "Malala Yousafzai", "Ibn Sina",
               "Marie Curie", "Abdus Salam"],
    "PLACE": ["Karachi", "Dhaka", "Jinja", "Paris", "the Himalayas"],
    "FACT": ["the population of Japan", "who wrote Hamlet",
             "the boiling point of water", "the distance to the moon",
             "the tallest mountain on earth"],
    "TZ": ["Asia/Karachi", "Europe/Paris", "America/New_York",
           "Asia/Dhaka", "Africa/Kampala"],
    "PLACE2": ["Uganda", "Jinja", "Karachi", "Lahore", "Dhaka"],
    "EXPR": ["12 + 8 * 3 / 7", "sqrt(2) + log(10)", "2^16 - 1",
             "(45 * 3) % 7", "factorial(12) / 6"],
    "URLS": ["https://hivv.org/docs", "https://example.com/pricing",
             "https://arxiv.org/abs/2406.18665"],
    "APIURLS": ["https://api.github.com/repos/htmlfarmer/hivv",
                "https://api.open-meteo.com/v1/forecast",
                "https://api.hivv.org/api/health"],
    "CODE": ["a fibonacci function", "a sorting algorithm",
             "a regex to match emails", "a script to rename files",
             "a one-liner to count lines of code"],
    "DOC": ["the quarterly report", "my resume", "the contract",
            "meeting notes", "the research paper"],
    "FILEQ": ["invoice total", "chapter 3", "TODO items",
              "the word honey", "phone numbers"],
    "TEXT": ["this paragraph", "the article", "the abstract",
             "the product description"],
    "LANGS": ["Urdu", "Bengali", "Japanese", "Spanish", "Arabic"],
}

TEMPLATES = {
    "web_search": [
        "search for {TOPIC}", "look up {FACT}", "who is {PERSON}",
        "find recent news about {TOPIC}", "tell me about {PLACE}",
        "what do you know about {TOPIC}", "google {FACT}",
    ],
    "current_time": [
        "what time is it", "what's today's date",
        "what day of the week is it", "how many days until Friday",
        "is it the weekend yet",
    ],
    "timezone_convert": [
        "what time is it in {TZ}", "convert {TZ} to UTC",
        "what time is it now in {PLACE2}",
        "what is the time difference between {TZ} and {TZ}",
    ],
    "calculator": [
        "calculate {EXPR}", "what is {EXPR}", "solve {EXPR}",
        "compute {EXPR}", "do the arithmetic for {EXPR}",
    ],
    "web_fetch": [
        "read {URLS}", "fetch the page at {URLS}",
        "what does {URLS} say", "get the content of {URLS}",
    ],
    "http_request": [
        "call the API at {APIURLS}", "hit {APIURLS} with a GET",
        "make a POST request to {APIURLS}", "fetch JSON from {APIURLS}",
    ],
    "code_interpreter": [
        "write {CODE}", "run {CODE}", "execute a script for {CODE}",
        "can you code {CODE}", "implement {CODE}",
    ],
    "file_read": [
        "read {DOC}", "open {DOC} and summarize it",
        "extract the text from {DOC}", "load {DOC}",
    ],
    "file_search": [
        "search {DOC} for {FILEQ}", "find {FILEQ} in {DOC}",
        "grep {FILEQ} across {DOC}", "look for {FILEQ} in my files",
    ],
    "memory": [
        "remember that my favourite colour is blue",
        "save this to memory: the office wifi password",
        "recall what I told you about {TOPIC}",
        "what did I say about {TOPIC}",
    ],
    "text_parser": [
        "parse {TEXT} and extract the dates", "clean up {TEXT}",
        "convert {TEXT} to JSON", "tokenize {TEXT}",
    ],
    "translate": [
        "translate {TEXT} to {LANGS}",
        "how do you say {TEXT} in {LANGS}",
        "translate {LANGS} to English",
        "give me the {LANGS} translation of {TEXT}",
    ],
}

CHATTY = [
    "hello how are you", "tell me a joke", "what is your name",
    "write a short poem about bees", "thanks, that helps",
    "how do you feel today", "describe your personality",
    "give me advice about my career", "what do you think about life",
    "introduce yourself in one sentence", "I am bored",
    "what makes a good friendship",
]


def fill(tpl: str, rng: random.Random) -> str:
    out = tpl
    for name, vals in SLOTS.items():
        if "{" + name + "}" in out:
            out = out.replace("{" + name + "}", rng.choice(vals))
    return out


def make_dataset(n: int, seed: int = 1337):
    """Multi-label prompts. ~70% one tool, ~15% two tools, ~15% plain chat."""
    rng = random.Random(seed)
    texts, labels = [], []
    joiners = [" and then ", ", then ", " and also ", "; afterwards "]

    for _ in range(n):
        roll = rng.random()
        y = np.zeros(N_TOOLS, dtype=np.int8)

        if roll < 0.70:
            tool = rng.choice(TOOLS)
            y[TOOLS.index(tool)] = 1
            text = fill(rng.choice(TEMPLATES[tool]), rng)
        elif roll < 0.85:
            a, b = rng.sample(TOOLS, 2)
            y[TOOLS.index(a)] = 1
            y[TOOLS.index(b)] = 1
            text = (fill(rng.choice(TEMPLATES[a]), rng)
                    + rng.choice(joiners)
                    + fill(rng.choice(TEMPLATES[b]), rng))
        else:
            text = rng.choice(CHATTY)

        texts.append(text)
        labels.append(y)

    return texts, np.array(labels)


# ── features ─────────────────────────────────────────────────────────────────
# HashingVectorizer: no fit, no vocabulary to ship, deterministic, and the
# model file stays small because the vectorizer carries no state at all.

N_FEATURES = 1 << 12  # 4096


def build_vectorizer():
    from sklearn.feature_extraction.text import HashingVectorizer
    return HashingVectorizer(
        n_features=N_FEATURES, analyzer="char_wb",
        ngram_range=(3, 5), alternate_sign=False, dtype=np.float32,
    )


# ── the honest floor: hand-written rules ────────────────────────────────────
_RULES = [
    (re.compile(r"\btime\b", re.I),
     lambda t: bool(re.search(r"/|\butc\b|timezone|time difference", t, re.I)),
     "timezone_convert"),
    (re.compile(r"\btranslate\b|\btranslation\b|\bhow do you say\b|"
                r"\bin (urdu|bengali|japanese|spanish|arabic|french|german|"
                r"chinese|korean|hindi)\b", re.I), None, "translate"),
    (re.compile(r"\bcalculate\b|\bcompute\b|\bsolve\b|\barithmetic\b|"
                r"\bwhat is\s*[-+(\d]", re.I), None, "calculator"),
    (re.compile(r"\bapi\b|\bendpoint\b|\bPOST\b|\bGET\b", re.I),
     lambda t: bool(re.search(r"https?://", t, re.I)), "http_request"),
    (re.compile(r"\bread\b|\bfetch\b|\bopen\b|\bcontent of\b|"
                r"\bpage\b|\bget the\b", re.I),
     lambda t: bool(re.search(r"https?://", t, re.I)), "web_fetch"),
    (re.compile(r"\bsearch\b|\bgoogle\b|\blook up\b|\bwho is\b|"
                r"\bnews\b|\btell me about\b", re.I), None, "web_search"),
    (re.compile(r"\b(search|find|grep|look for)\b", re.I),
     lambda t: bool(re.search(r"\bin\b|\bacross\b|files?", t, re.I)),
     "file_search"),
    (re.compile(r"\b(read|open|summarize|extract|load)\b", re.I),
     lambda t: bool(re.search(r"pdf|document|report|resume|contract|"
                              r"notes|paper|file", t, re.I)), "file_read"),
    (re.compile(r"\b(code|coding|script|program|function|regex|one-liner|"
                r"algorithm|python|bash|javascript)\b", re.I), None,
     "code_interpreter"),
    (re.compile(r"\b(parse|tokenize|clean up|convert .* to json)\b", re.I),
     None, "text_parser"),
    (re.compile(r"\bremember\b|\bsave this\b|\brecall\b|"
                r"\bwhat did i (say|tell)\b", re.I), None, "memory"),
    (re.compile(r"\bwhat time\b|\btoday'?s date\b|\bday of the week\b|"
                r"\bdays until\b|\bweekend\b", re.I), None, "current_time"),
]


def rule_select(text: str) -> np.ndarray:
    y = np.zeros(N_TOOLS, dtype=np.int8)
    for pat, guard, tool in _RULES:
        if pat.search(text) and (guard is None or guard(text)):
            y[TOOLS.index(tool)] = 1
    return y


# ── benchmark plumbing ───────────────────────────────────────────────────────

def bench(fn, texts, iters, warmup=30):
    """Latency of ONE decision, featurisation included. Returns ms stats."""
    for i in range(warmup):
        fn(texts[i % len(texts)])
    samples = []
    for i in range(iters):
        t = texts[i % len(texts)]
        t0 = time.perf_counter()
        fn(t)
        samples.append((time.perf_counter() - t0) * 1000.0)
    samples.sort()
    return {
        "p50_ms": round(statistics.median(samples), 4),
        "p95_ms": round(samples[int(len(samples) * 0.95) - 1], 4),
        "mean_ms": round(statistics.fmean(samples), 4),
        "per_sec": round(1000.0 / statistics.fmean(samples), 1),
        "iters": iters,
    }


def evaluate(pred_fn, texts, Y, limit=None):
    """macro-F1 + exact-match over the held-out split."""
    from sklearn.metrics import f1_score
    idx = range(len(texts)) if limit is None else range(min(limit, len(texts)))
    preds = np.array([pred_fn(texts[i]) for i in idx])
    gold = Y[list(idx)]
    return {
        "macro_f1": round(float(f1_score(gold, preds, average="macro",
                                         zero_division=0)), 4),
        "micro_f1": round(float(f1_score(gold, preds, average="micro",
                                         zero_division=0)), 4),
        "exact": round(float(np.mean(np.all(preds == gold, axis=1))), 4),
        "n": len(list(idx)),
    }


def _cuda_free_mb():
    """(free, total) MiB, or (None, None) when nvidia-smi is absent."""
    try:
        import subprocess
        out = subprocess.run(
            ["nvidia-smi", "--query-gpu=memory.free,memory.total",
             "--format=csv,noheader,nounits"],
            capture_output=True, text=True, timeout=10).stdout.strip()
        free, total = out.split(",")[:2]
        return int(free), int(total)
    except Exception:
        return None, None


def _parse_llm_tools(raw):
    """Read tool names out of an LLM reply.

    Handles the shapes a small model actually emits: a JSON array, a JSON
    object (Ollama's format="json" grammar makes a 0.5B emit `{}`), or bare
    prose. The FIRST version of this only matched `[...]`, so every reply
    collapsed to all-zeros and the harness reported macroF1 = 0.000 for a
    model that was simply answering in a shape we did not read — a measured
    number that would have been a lie. probe_ollama.py measures this properly.
    """
    got = np.zeros(N_TOOLS, dtype=np.int8)
    if not raw:
        return got
    # 1. a JSON array anywhere in the reply
    m = re.search(r"\[.*?\]", raw, re.S)
    if m:
        try:
            for name in json.loads(m.group(0)):
                if name in TOOLS:
                    got[TOOLS.index(name)] = 1
            if got.any():
                return got
        except Exception:
            pass
    # 2. a JSON object with a list under any key
    try:
        obj = json.loads(raw)
        if isinstance(obj, dict):
            for v in obj.values():
                if isinstance(v, list):
                    for name in v:
                        if isinstance(name, str) and name in TOOLS:
                            got[TOOLS.index(name)] = 1
                elif isinstance(v, str) and v in TOOLS:
                    got[TOOLS.index(v)] = 1
            if got.any():
                return got
    except Exception:
        pass
    # 3. fall back to: the reply NAMES a tool
    found = set(re.findall(r"[a-z_]+", raw.lower()))
    for name in TOOLS:
        if name in found:
            got[TOOLS.index(name)] = 1
    return got


def file_size(path):
    return round(os.path.getsize(path) / 1024.0, 1) if path and os.path.exists(path) else None


# ── runtimes ─────────────────────────────────────────────────────────────────

def make_torch_model():
    import torch
    import torch.nn as nn

    class MLP(nn.Module):
        def __init__(self):
            super().__init__()
            self.net = nn.Sequential(
                nn.Linear(N_FEATURES, 128), nn.ReLU(),
                nn.Linear(128, 64), nn.ReLU(),
                nn.Linear(64, N_TOOLS),
            )

        def forward(self, x):
            return self.net(x)

    return MLP()


def train_torch(X_tr, y_tr, device, epochs=60, lr=1e-3, seed=0,
                batch=512):
    """Mini-batch training. Full-batch would hold the whole epoch on the
    device — on a 6 GB card shared with llama.cpp that is an OOM, and
    mini-batches are what real training looks like anyway."""
    import torch
    torch.manual_seed(seed)
    rng = np.random.default_rng(seed)
    model = make_torch_model().to(device)
    opt = torch.optim.Adam(model.parameters(), lr=lr)
    lossf = torch.nn.BCEWithLogitsLoss()
    n = X_tr.shape[0]
    model.train()
    for _ in range(epochs):
        order = rng.permutation(n)
        for start in range(0, n, batch):
            idx = order[start:start + batch]
            xt = torch.from_numpy(X_tr[idx]).to(device, non_blocking=True)
            yt = torch.from_numpy(y_tr[idx].astype(np.float32)).to(
                device, non_blocking=True)
            opt.zero_grad(set_to_none=True)
            loss = lossf(model(xt), yt)
            loss.backward()
            opt.step()
            del xt, yt
    model.eval()
    return model


def main():
    ap = argparse.ArgumentParser(description="HIVV neural-network speed bench")
    ap.add_argument("--n", type=int, default=6000, help="dataset size")
    ap.add_argument("--iters", type=int, default=300, help="timed iterations")
    ap.add_argument("--epochs", type=int, default=60)
    ap.add_argument("--skip-ollama", action="store_true")
    ap.add_argument("--ollama-iters", type=int, default=15)
    ap.add_argument("--ollama-eval", type=int, default=60,
                    help="held-out samples to score ollama on (it is slow)")
    ap.add_argument("--json", default=None, help="write results here")
    ap.add_argument("--outdir", default="/tmp/opencode/nn-bench")
    args = ap.parse_args()

    os.makedirs(args.outdir, exist_ok=True)
    rows = []

    def add(name, latency, quality=None, size_kb=None, note=""):
        rows.append({"runtime": name, "latency": latency,
                     "quality": quality, "size_kb": size_kb, "note": note})

    print(f"dataset: {args.n} prompts x {N_TOOLS} tools", flush=True)
    texts, Y = make_dataset(args.n)
    split = int(len(texts) * 0.8)
    tr_texts, te_texts = texts[:split], texts[split:]
    tr_Y, te_Y = Y[:split], Y[split:]

    vec = build_vectorizer()
    t0 = time.perf_counter()
    X_all = vec.transform(texts).astype(np.float32)
    vec_ms = (time.perf_counter() - t0) * 1000.0 / len(texts) * 1000.0
    X_tr = X_all[:split].toarray()
    X_te = X_all[split:].toarray()
    print(f"features: {N_FEATURES}-dim char hashing  "
          f"({vec_ms:.1f} us/prompt)", flush=True)

    # 1 ── rules (the floor)
    add("rules", bench(rule_select, te_texts, args.iters),
        evaluate(rule_select, te_texts, te_Y), 0,
        "hand-written keywords — the floor an NN must beat")

    # 2 ── logistic regression
    from sklearn.linear_model import LogisticRegression
    from sklearn.multiclass import OneVsRestClassifier
    t0 = time.perf_counter()
    logreg = OneVsRestClassifier(
        LogisticRegression(max_iter=1000, C=1.0)).fit(X_tr, tr_Y)
    train_s = time.perf_counter() - t0
    p = os.path.join(args.outdir, "logreg.pkl")
    with open(p, "wb") as f:
        pickle.dump(logreg, f)

    def pred_logreg(t):
        return (logreg.predict(vec.transform([t]))
                [0].astype(np.int8))
    add("logreg", bench(pred_logreg, te_texts, args.iters),
        evaluate(pred_logreg, te_texts, te_Y), file_size(p),
        f"trained in {train_s:.1f}s")

    # 3 ── scikit-learn MLP
    from sklearn.neural_network import MLPClassifier
    t0 = time.perf_counter()
    mlp = MLPClassifier(hidden_layer_sizes=(64,), max_iter=50,
                        batch_size=256, early_stopping=True,
                        random_state=0).fit(X_tr, tr_Y)
    train_s = time.perf_counter() - t0
    p = os.path.join(args.outdir, "mlp.pkl")
    with open(p, "wb") as f:
        pickle.dump(mlp, f)

    def pred_mlp(t):
        return (mlp.predict(vec.transform([t]))[0].astype(np.int8))
    add("sklearn-mlp", bench(pred_mlp, te_texts, args.iters),
        evaluate(pred_mlp, te_texts, te_Y), file_size(p),
        f"trained in {train_s:.1f}s")

    # 4/5 ── torch on CPU and GPU
    try:
        import torch
        have_torch = True
    except Exception:
        have_torch = False
        print("torch not available — skipping torch/onnx rows", flush=True)

    torch_models = {}
    if have_torch:
        for dev_name, dev in (("cpu", torch.device("cpu")),):
            t0 = time.perf_counter()
            m = train_torch(X_tr, tr_Y, dev, epochs=args.epochs)
            train_s = time.perf_counter() - t0
            p = os.path.join(args.outdir, f"mlp-{dev_name}.pt")
            torch.save(m.state_dict(), p)
            torch_models[dev_name] = (m, dev)

            def pred_torch(t, m=m, dev=dev):
                x = torch.from_numpy(
                    vec.transform([t]).toarray().astype(np.float32)).to(dev)
                with torch.no_grad():
                    o = m(x)
                return (o.cpu().numpy()[0] > 0).astype(np.int8)
            add(f"torch-{dev_name}", bench(pred_torch, te_texts, args.iters),
                evaluate(pred_torch, te_texts, te_Y), file_size(p),
                f"trained in {train_s:.1f}s")

        if torch.cuda.is_available():
            # The card is shared with llama.cpp and friends. If VRAM is too
            # tight to even allocate a CUDA context, say so and carry on —
            # a benchmark that crashes on a busy GPU is useless on a busy box.
            dev = torch.device("cuda")
            try:
                t0 = time.perf_counter()
                m = train_torch(X_tr, tr_Y, dev, epochs=args.epochs)
                train_s = time.perf_counter() - t0
                p = os.path.join(args.outdir, "mlp-gpu.pt")
                torch.save(m.state_dict(), p)

                def pred_gpu(t):
                    # honest: hashing on CPU, transfer + forward on GPU
                    x = torch.from_numpy(
                        vec.transform([t]).toarray().astype(
                            np.float32)).to(dev)
                    with torch.no_grad():
                        o = m(x)
                    return (o.cpu().numpy()[0] > 0).astype(np.int8)
                add("torch-gpu", bench(pred_gpu, te_texts, args.iters),
                    evaluate(pred_gpu, te_texts, te_Y), file_size(p),
                    f"trained in {train_s:.1f}s (RTX 3050)")
            except Exception as e:
                free, total = _cuda_free_mb()
                print(f"torch-gpu skipped: {str(e).splitlines()[0]} "
                      f"(free {free}/{total} MiB — VRAM held by "
                      f"llama.cpp + workers)", flush=True)
                try:
                    torch.cuda.empty_cache()
                except Exception:
                    pass

    # 6 ── ONNX (what we would actually SHIP to bees)
    if have_torch:
        try:
            import onnxruntime as ort
            m, dev = torch_models["cpu"]
            m.eval()
            dummy = torch.from_numpy(X_te[:1])
            onnx_path = os.path.join(args.outdir, "mlp.onnx")
            torch.onnx.export(
                m, (dummy,), onnx_path, input_names=["x"],
                output_names=["y"], opset_version=17,
                dynamic_axes={"x": {0: "n"}, "y": {0: "n"}})
            sess = ort.InferenceSession(
                onnx_path, providers=["CPUExecutionProvider"])
            inp = sess.get_inputs()[0].name

            def pred_onnx(t):
                x = vec.transform([t]).toarray().astype(np.float32)
                o = sess.run(None, {inp: x})[0]
                return (o[0] > 0).astype(np.int8)
            add("onnxruntime-cpu", bench(pred_onnx, te_texts, args.iters),
                evaluate(pred_onnx, te_texts, te_Y), file_size(onnx_path),
                "portable artifact — this is what bees download")
        except Exception as e:
            print(f"onnx skipped: {e}", flush=True)

    # 7 ── the LLM baseline
    if not args.skip_ollama:
        prompt_tpl = (
            "You classify prompts for a tool-using assistant.\n"
            "Tools: " + ", ".join(TOOLS) + "\n"
            "Reply with ONLY a JSON array of the tool names this prompt "
            "needs. Use [] if none.\nPrompt: {text}"
        )

        def ollama(text):
            body = json.dumps({
                "model": "qwen2.5:0.5b", "prompt": prompt_tpl.format(text=text),
                "stream": False, "format": "json",
                "options": {"temperature": 0}, "keep_alive": "10m",
            }).encode()
            req = urllib.request.Request(
                "http://localhost:11434/api/generate", data=body,
                headers={"Content-Type": "application/json"})
            with urllib.request.urlopen(req, timeout=120) as r:
                out = json.loads(r.read().decode())
            raw = out.get("response", "")
            return _parse_llm_tools(raw)

        try:
            ollama("warm the model")
            lat = bench(ollama, te_texts, args.ollama_iters, warmup=2)
            q = evaluate(ollama, te_texts, te_Y, limit=args.ollama_eval)
            add("ollama qwen2.5:0.5b", lat, q, None,
                "LLM-as-classifier — ~2116 prompt tokens per decision")
        except Exception as e:
            print(f"ollama skipped: {e}", flush=True)

    # ── report ───────────────────────────────────────────────────────────────
    print("\n" + "=" * 92)
    print(f"{'runtime':<24}{'p50 ms':>10}{'p95 ms':>10}{'dec/s':>10}"
          f"{'macroF1':>10}{'exact':>8}{'KB':>9}")
    print("-" * 92)
    for r in rows:
        lat, q = r["latency"], r["quality"] or {}
        kb = r["size_kb"]
        print(f"{r['runtime']:<24}"
              f"{lat['p50_ms']:>10.3f}{lat['p95_ms']:>10.3f}"
              f"{lat['per_sec']:>10.1f}"
              f"{q.get('macro_f1', float('nan')):>10.3f}"
              f"{q.get('exact', float('nan')):>8.3f}"
              f"{(f'{kb:.1f}' if kb is not None else '-'):>9}")
    print("=" * 92)

    base = next((r for r in rows if r["runtime"] == "onnxruntime-cpu"), None)
    llm = next((r for r in rows if r["runtime"].startswith("ollama")), None)
    if base and llm:
        speedup = llm["latency"]["p50_ms"] / max(base["latency"]["p50_ms"], 1e-9)
        print(f"\nonnx vs ollama: {speedup:.0f}x faster per decision "
              f"({llm['latency']['p50_ms']:.0f} ms -> "
              f"{base['latency']['p50_ms']:.3f} ms)")
        print("token cost:     2116 prompt tokens -> 0 (the NN never sees "
              "the schema)")
    print(f"\nfeature extraction alone: {vec_ms:.1f} us/prompt "
          f"({N_FEATURES}-dim char hashing)")

    if args.json:
        with open(args.json, "w") as f:
            json.dump({"rows": rows, "n": args.n, "features": N_FEATURES,
                       "vectorizer_us": vec_ms, "tools": TOOLS}, f, indent=2)
        print(f"wrote {args.json}")

    return 0


if __name__ == "__main__":
    sys.exit(main())
