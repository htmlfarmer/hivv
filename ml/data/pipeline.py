"""ml/data/pipeline.py — the corpus factory (S1 of HIVV_LLM_FACTORY_PLAN).

    ingest → clean → dedupe → chunk → version

with the ml/ discipline (hivv_net/refresh.py is the template): the receipt
is ALWAYS written — even a failed build says so, naming the stage — the
manifest is written LAST (crash mid-swap → a hash mismatch, never a
half-manifest read as valid), and --check tells the truth in one exit code.

THE LAWS (plan §3), enforced here by construction:
  4. data provenance — every source declares a LICENSE; no license, no
     build. A registry entry without a path fails the same way.
  5. user bodies never become input — ONLY paths explicitly registered in
     sources.json are ever opened; nothing else on disk is visible to
     this code. Corpus records carry no prompt, no principal, no user.
  6. local-first — stdlib only: no torch, no network, no database.
  7. receipt discipline — atomic write, stage granularity, receipt_write_error
     reported rather than disguised (the refresh.json lesson).
"""

from __future__ import annotations

import hashlib
import json
import os
import re
import sys
import time
from datetime import datetime

SCHEMA = "hivv.corpus.v1"
DEFAULT_MAX_CHARS = 2000          # ~500 tokens of English prose
DEFAULT_OVERLAP = 128             # hard-split stride overlap
MIN_DOC_CHARS = 20                # shorter than this after cleaning = junk
RECEIPT_NAME = "data-refresh.json"
MANIFEST_NAME = "manifest.json"
CORPUS_NAME = "corpus.jsonl"


def _iso(ts: float | None = None) -> str:
    return datetime.fromtimestamp(ts or time.time()).isoformat(timespec="seconds")


def _sha256(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def _atomic_json(path: str, obj: dict) -> None:
    tmp = f"{path}.tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(obj, f, indent=1, sort_keys=True)
        f.flush()
        os.fsync(f.fileno())
    os.replace(tmp, path)


def default_data_dir() -> str:
    """The state-dir law (local-mode table): HIVV_DATA_DIR wins, then the
    per-platform default. One contract, every surface."""
    env = os.environ.get("HIVV_DATA_DIR")
    if env:
        return env
    if sys.platform == "darwin":
        return os.path.expanduser("~/Library/Application Support/hivv")
    if os.name == "nt":
        base = os.environ.get("LOCALAPPDATA") or os.path.expanduser("~")
        return os.path.join(base, "hivv")
    return os.path.expanduser("~/.local/share/hivv")


def default_out() -> str:
    return os.path.join(default_data_dir(), "llm-corpus")


def _load_registry(sources_path: str) -> list:
    """Law 4 at the door: license + existing path, or the build refuses."""
    with open(sources_path, encoding="utf-8") as f:
        doc = json.load(f)
    entries = doc.get("sources") if isinstance(doc, dict) else doc
    if not isinstance(entries, list) or not entries:
        raise ValueError(
            f"no sources registered in {sources_path} — add "
            '{"sources": [{"id": ..., "license": ..., "path": ...}]} '
            "(see ml/data/sources.example.json); law 4: no source, no build")
    out = []
    for i, s in enumerate(entries):
        if not isinstance(s, dict):
            raise ValueError(f"source #{i} in {sources_path} must be an object")
        sid = str(s.get("id") or f"src-{i}")
        lic = str(s.get("license") or "").strip()
        if not lic:
            raise ValueError(
                f"source {sid!r} has no license — law 4: no license, no build")
        path = str(s.get("path") or "").strip()
        if not path or not os.path.exists(path):
            raise ValueError(f"source {sid!r} path missing: {path!r}")
        out.append({"id": sid, "license": lic, "path": path})
    return out


def _source_files(entry: dict) -> list:
    """Only the registered path — a file, or every regular non-hidden file
    under a directory. Nothing else is ever opened (law 5)."""
    p = entry["path"]
    if os.path.isfile(p):
        return [p]
    files = []
    for root, dirs, names in os.walk(p):
        dirs[:] = sorted(d for d in dirs if not d.startswith("."))
        for n in sorted(names):
            if not n.startswith("."):
                files.append(os.path.join(root, n))
    return files


def _clean(raw: bytes):
    """utf-8 (errors replaced) → normalize → None if junk (counted, not
    crashed). A dropped doc is a fact, not an exception."""
    if b"\x00" in raw[:8192]:
        return None                      # binary — skipped upstream too
    text = raw.decode("utf-8", errors="replace")
    text = text.replace("\r\n", "\n").replace("\r", "\n")
    text = re.sub(r"[\x00-\x08\x0b\x0c\x0e-\x1f]", "", text)
    text = "\n\n".join(p.strip() for p in re.split(r"\n\s*\n", text)
                        if p.strip())
    if len(text) < MIN_DOC_CHARS:
        return None
    return text


def chunk_text(text: str, max_chars: int = DEFAULT_MAX_CHARS,
               overlap: int = DEFAULT_OVERLAP) -> list:
    """Paragraph-aware packing; a single over-long paragraph is hard-split
    with a stride so no context window is ever handed a wall."""
    overlap = max(0, min(overlap, max_chars // 4))
    paras = [p.strip() for p in re.split(r"\n\s*\n", text) if p.strip()]
    chunks: list = []
    cur = ""
    for p in paras:
        if cur and len(cur) + len(p) + 2 > max_chars:
            chunks.append(cur)
            cur = p
        else:
            cur = f"{cur}\n\n{p}" if cur else p
        while len(cur) > max_chars:
            chunks.append(cur[:max_chars])
            cur = cur[max_chars - overlap:]
    if cur:
        chunks.append(cur)
    return chunks


def build(out_dir: str, sources_path: str | None = None,
          max_chars: int = DEFAULT_MAX_CHARS,
          overlap: int = DEFAULT_OVERLAP) -> dict:
    """Run the pipeline. ALWAYS returns a receipt; ALWAYS writes one."""
    out_dir = os.path.abspath(out_dir)
    os.makedirs(out_dir, exist_ok=True)
    sources_path = sources_path or os.path.join(out_dir, "sources.json")
    t0 = time.time()
    receipt: dict = {"ok": False, "stage": None, "stages": {}, "error": None,
                     "started_at": _iso(), "out": out_dir, "schema": SCHEMA}
    counts = {"ingested": 0, "skipped_binary": 0, "dropped_short": 0,
              "deduped": 0, "chunks": 0, "docs": 0}
    state: dict = {}

    def run(name: str, fn) -> bool:
        receipt["stage"] = name
        t = time.time()
        try:
            state[name] = fn()
        except Exception as e:  # noqa: BLE001 — the receipt IS the report
            receipt["stages"][name] = {"ok": False,
                                       "seconds": round(time.time() - t, 2)}
            receipt["error"] = f"{name}: {type(e).__name__}: {e}"
            return False
        receipt["stages"][name] = {"ok": True,
                                   "seconds": round(time.time() - t, 2)}
        return True

    def do_ingest():
        if not os.path.isfile(sources_path):
            _atomic_json(sources_path, {
                "note": "The corpus registry (law 4): every source "
                        "declares a LICENSE and a path. Copy "
                        "ml/data/sources.example.json entries here.",
                "sources": []})
            raise ValueError(
                f"no sources registry at {sources_path} — edit it (a "
                "starter was created); law 4: no source, no build")
        entries = _load_registry(sources_path)
        objects = os.path.join(out_dir, "objects")
        docs: dict = {}
        for e in entries:
            for fp in _source_files(e):
                with open(fp, "rb") as f:
                    raw = f.read()
                if b"\x00" in raw[:8192]:
                    counts["skipped_binary"] += 1
                    continue
                dsha = _sha256(raw)
                if dsha in docs:
                    if e["id"] not in docs[dsha]["sources"]:
                        docs[dsha]["sources"].append(e["id"])
                    continue                 # exact dedupe, law: one idea
                od = os.path.join(objects, dsha[:2])
                os.makedirs(od, exist_ok=True)
                objp = os.path.join(od, dsha)
                if not os.path.isfile(objp):
                    tmp = objp + ".tmp"
                    with open(tmp, "wb") as f:
                        f.write(raw)
                    os.replace(tmp, objp)
                docs[dsha] = {"sources": [e["id"]], "bytes": len(raw)}
                counts["ingested"] += 1
        if not docs:
            raise ValueError(
                f"0 documents ingested from {len(entries)} source(s) — "
                f"nothing to build in {sources_path}")
        return docs, entries

    def do_clean():
        docs, entries = state["ingest"]
        kept = {}
        for dsha in docs:
            with open(os.path.join(out_dir, "objects", dsha[:2], dsha),
                      "rb") as f:
                norm = _clean(f.read())
            if norm is None:
                counts["dropped_short"] += 1
                continue
            kept[dsha] = norm
        counts["docs"] = len(kept)
        return kept, entries

    def do_dedupe():
        kept, entries = state["clean"]
        seen: dict = {}
        out_docs = {}
        for dsha, norm in kept.items():
            nsha = _sha256(norm.encode("utf-8"))
            if nsha in seen:
                counts["deduped"] += 1       # whitespace-variant twin
                continue
            seen[nsha] = dsha
            out_docs[dsha] = norm
        return out_docs, entries

    def do_chunk():
        out_docs, entries = state["dedupe"]
        src_of = state["ingest"][0]
        records = []
        for dsha in sorted(out_docs):
            for i, piece in enumerate(chunk_text(out_docs[dsha],
                                                 max_chars, overlap)):
                records.append({"doc_sha": dsha, "chunk_id": i,
                                "text": piece,
                                "sources": sorted(src_of[dsha]["sources"])})
        counts["chunks"] = len(records)
        return records, entries

    def do_version():
        records, entries = state["chunk"]
        corpus_path = os.path.join(out_dir, CORPUS_NAME)
        tmp = corpus_path + ".tmp"
        h = hashlib.sha256()
        with open(tmp, "w", encoding="utf-8") as f:
            for rec in records:
                line = json.dumps(rec, ensure_ascii=False,
                                  sort_keys=True) + "\n"
                h.update(line.encode("utf-8"))
                f.write(line)
            f.flush()
            os.fsync(f.fileno())
        os.replace(tmp, corpus_path)
        # MANIFEST LAST (export discipline): a crash between the two is a
        # hash mismatch at check() time, never a mismatched pair served.
        manifest = {"schema": SCHEMA, "built_at": _iso(),
                    "corpus_hash": h.hexdigest(),
                    "chunks": len(records), "docs": counts["docs"],
                    "sources": [{"id": e["id"], "license": e["license"]}
                                for e in entries],
                    "counts": dict(counts), "max_chars": max_chars,
                    "overlap": overlap}
        _atomic_json(os.path.join(out_dir, MANIFEST_NAME), manifest)
        return manifest

    ok = (run("ingest", do_ingest)
          and run("clean", do_clean)
          and run("dedupe", do_dedupe)
          and run("chunk", do_chunk)
          and run("version", do_version))

    receipt["counts"] = dict(counts)
    receipt["finished_at"] = _iso()
    receipt["seconds"] = round(time.time() - t0, 2)
    if ok:
        receipt["ok"] = True
        receipt["stage"] = None
        receipt["corpus_hash"] = state["version"]["corpus_hash"]
    try:
        _atomic_json(os.path.join(out_dir, RECEIPT_NAME), receipt)
    except OSError as e:
        # A receipt we cannot write is not a failed build — say so.
        receipt["receipt_write_error"] = str(e)
    return receipt


def check(out_dir: str, max_age_days: int = 14) -> dict:
    """Watchdog: manifest + receipt, NO building (refresh.check law).
    An unreadable file counts as failed — garbage never reads as fine."""
    out_dir = os.path.abspath(out_dir)
    receipt_p = os.path.join(out_dir, RECEIPT_NAME)
    manifest_p = os.path.join(out_dir, MANIFEST_NAME)
    receipt = None
    if os.path.isfile(receipt_p):
        try:
            with open(receipt_p, encoding="utf-8") as f:
                receipt = json.load(f)
        except (OSError, ValueError):
            return {"ok": False, "reason": "unreadable",
                    "detail": f"{RECEIPT_NAME} unreadable — rerun "
                              "ml/data_refresh.py"}
    if receipt is not None and not receipt.get("ok"):
        return {"ok": False, "reason": "failed",
                "stage": receipt.get("stage"),
                "error": receipt.get("error"),
                "at": receipt.get("finished_at")}
    if not os.path.isfile(manifest_p):
        return {"ok": False, "reason": "absent",
                "detail": "no manifest — run ml/data_refresh.py"}
    try:
        with open(manifest_p, encoding="utf-8") as f:
            m = json.load(f)
    except (OSError, ValueError):
        return {"ok": False, "reason": "unreadable",
                "detail": f"{MANIFEST_NAME} unreadable — rerun "
                          "ml/data_refresh.py"}
    corpus_p = os.path.join(out_dir, CORPUS_NAME)
    if not os.path.isfile(corpus_p):
        return {"ok": False, "reason": "corrupt",
                "detail": f"{CORPUS_NAME} missing beside a manifest"}
    h = hashlib.sha256()
    with open(corpus_p, "rb") as f:
        for block in iter(lambda: f.read(1 << 20), b""):
            h.update(block)
    if h.hexdigest() != m.get("corpus_hash"):
        return {"ok": False, "reason": "corrupt",
                "detail": "corpus_hash mismatch — manifest does not match "
                          "the bytes (crash between writes?)"}
    try:
        age = (datetime.now() - datetime.fromisoformat(
            str(m.get("built_at")))).total_seconds() / 86400.0
    except ValueError:
        return {"ok": False, "reason": "unreadable",
                "detail": "built_at unparseable"}
    if age > max_age_days:
        return {"ok": False, "reason": "stale", "age_days": round(age, 2),
                "max_age_days": max_age_days,
                "detail": "run ml/data_refresh.py"}
    return {"ok": True, "reason": "fresh", "corpus_hash": m.get("corpus_hash"),
            "built_at": m.get("built_at"), "chunks": m.get("chunks"),
            "docs": m.get("docs"), "age_days": round(age, 3)}
