#!/usr/bin/env python3
"""Fair measurement of LLM-as-classifier, three ways.

The first bench run reported macroF1 = 0.000 for qwen2.5:0.5b. Probing showed
the cause was OUR parser: with format="json" Ollama constrains the model to a
JSON grammar and this 0.5B emits `{}` — an object, which a `[...]` regex never
matches, so every prediction collapsed to all-zeros.

That number was not earned. This script measures it honestly:
  * three prompt shapes (the model may simply need a simpler instruction)
  * a FORGIVING parser — any known tool name appearing in the response counts
  * accuracy + latency for each combination
so the final figure separates "the model cannot do it" from "we asked badly".
"""
from __future__ import annotations

import json
import re
import statistics
import time
import urllib.request

import numpy as np
from sklearn.metrics import f1_score

TOOLS = ["web_search", "current_time", "timezone_convert", "calculator",
         "web_fetch", "http_request", "code_interpreter", "file_read",
         "file_search", "memory", "text_parser", "translate"]
TOOL_SET = set(TOOLS)

import sys, os
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from bench import make_dataset, N_TOOLS  # noqa: E402

PROMPTS = {
    "A long+array": (
        "You classify prompts for a tool-using assistant.\n"
        "Tools: {tools}\n"
        "Reply with ONLY a JSON array of the tool names this prompt needs. "
        "Use [] if none.\nPrompt: {text}"),
    "B short+list": (
        "Tools: {tools}\n"
        "Prompt: {text}\n"
        "Tools used (comma separated, or none):"),
    "C minimal": (
        "{tools}\n{text}\n->"),
}


def call(prompt, use_format_json, temperature=0):
    payload = {"model": "qwen2.5:0.5b", "prompt": prompt, "stream": False,
               "options": {"temperature": temperature}, "keep_alive": "10m"}
    if use_format_json:
        payload["format"] = "json"
    req = urllib.request.Request(
        "http://localhost:11434/api/generate",
        data=json.dumps(payload).encode(),
        headers={"Content-Type": "application/json"})
    with urllib.request.urlopen(req, timeout=120) as r:
        return json.loads(r.read().decode()).get("response", "")


def parse_forgiving(raw):
    """Any known tool name appearing in the response counts as a prediction."""
    y = np.zeros(N_TOOLS, dtype=np.int8)
    found = set(re.findall(r"[a-z_]+", raw.lower()))
    for name in TOOL_SET:
        if name in found:
            y[TOOLS.index(name)] = 1
    return y


def parse_strict(raw):
    """JSON array only — what the original bench.py did (minus the object bug)."""
    y = np.zeros(N_TOOLS, dtype=np.int8)
    m = re.search(r"\[.*?\]", raw, re.S)
    if not m:
        return y
    try:
        for name in json.loads(m.group(0)):
            if name in TOOL_SET:
                y[TOOLS.index(name)] = 1
    except Exception:
        pass
    return y


def main():
    texts, Y = make_dataset(6000)
    split = int(len(texts) * 0.8)
    te_texts, te_Y = texts[split:], Y[split:]

    n_eval = 40
    idx = list(range(n_eval))
    gold = te_Y[idx]
    sample_texts = [te_texts[i] for i in idx]

    print("=" * 96)
    print(f"LLM-as-classifier, honest — {n_eval} held-out prompts each")
    print("=" * 96)
    print(f"{'prompt x parse':<34}{'p50 ms':>10}{'macroF1':>10}{'exact':>9}{'mean tools':>12}")
    print("-" * 96)

    results = []
    for pname, tpl in PROMPTS.items():
        for fmt in (True, False):
            for parse_name, parser in (("forgiving", parse_forgiving),
                                       ("strict", parse_strict)):
                lat, preds = [], []
                raws = []
                for t in sample_texts:
                    prompt = tpl.format(tools=", ".join(TOOLS), text=t)
                    t0 = time.perf_counter()
                    raw = call(prompt, fmt)
                    lat.append((time.perf_counter() - t0) * 1000.0)
                    raws.append(raw)
                    preds.append(parser(raw))
                preds = np.array(preds)
                f1 = f1_score(gold, preds, average="macro", zero_division=0)
                exact = float(np.all(preds == gold, axis=1).mean())
                tag = "json" if fmt else "free"
                label = f"{pname} [{tag}/{parse_name}]"
                p50 = statistics.median(lat)
                print(f"{label:<34}{p50:>10.1f}{f1:>10.3f}{exact:>9.3f}"
                      f"{preds.sum(axis=1).mean():>12.2f}")
                results.append({"label": label, "p50_ms": p50,
                                "macro_f1": round(float(f1), 4),
                                "exact": round(exact, 4)})
                if fname_show(pname, fmt, parse_name):
                    for t, raw in list(zip(sample_texts, raws))[:3]:
                        print(f"      e.g. {t!r} -> {raw!r}")

    print("-" * 96)
    gold_rate = gold.sum(axis=1).mean()
    print(f"gold: {gold_rate:.2f} tools per prompt "
          f"(a model predicting [] everywhere scores macroF1=0)")
    print(f"{'onnx NN (from bench)':<34}{'0.4':>10}{0.995:>10.3f}"
          f"{0.992:>9.3f}{gold_rate:>12.2f}")

    with open("/tmp/opencode/nn-bench/ollama_honest.json", "w") as f:
        json.dump({"n_eval": n_eval, "results": results}, f, indent=2)
    print("\nwrote /tmp/opencode/nn-bench/ollama_honest.json")


def fname_show(pname, fmt, parse_name):
    return pname.startswith("A") and fmt and parse_name == "forgiving"


if __name__ == "__main__":
    main()
