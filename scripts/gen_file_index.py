#!/usr/bin/env python3
"""gen_file_index.py — the map of every file, and the shareable hivv.zip.

Two artefacts, one source of truth (git's own file list):

  FILE_INDEX.md   one line per file: what it is and what it does — written
                  for BOTH a human skimming it and an AI that just received
                  the zip. Grouped by directory, a blurb per directory, and
                  a 60-second tour up top.

  hivv.zip        the code bundle to hand to Gemini / ChatGPT / Claude /
                  z.ai: every tracked file EXCEPT logs, database dumps,
                  vendored minified libraries and binary images. Every
                  exclusion is NAMED in the index, so nothing vanishes
                  silently — the index is the zip's manifest.

Usage:
  python3 scripts/gen_file_index.py             # regenerate FILE_INDEX.md
  python3 scripts/gen_file_index.py --check     # fail if it is stale (the test)
  python3 scripts/gen_file_index.py --zip       # regenerate + write ./hivv.zip
  python3 scripts/gen_file_index.py --zip /path/to/hivv.zip
  add --no-scan to skip the secret scan before zipping

Freshness is enforced by tests/test_file_index.py byte-for-byte, the way
tests/test_testmap.py guards the test map: the index rots loudly or not at
all. Descriptions come from each file's OWN header (docstring / leading
comment), so a header edit refreshes the index on the next run; files that
do not describe themselves are curated in EXTRA below — add new ones there,
never hand-edit FILE_INDEX.md (the test would go red).
"""
from __future__ import annotations

import argparse
import fnmatch
import re
import subprocess
import sys
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
INDEX = ROOT / "FILE_INDEX.md"

# ── what never goes into the zip (pattern, human-readable reason) ──────────
# The index lists these too, tagged *(not in hivv.zip: reason)*, so an AI that
# reads the index knows the file exists even though the bundle skips it.
ZIP_EXCLUDES: list[tuple[str, str]] = [
    ("nohup.out", "old process log"),
    ("backups/*", "database dumps — data, not code"),
    ("*.dump", "database dump — data, not code"),
    ("public_html/lib/*", "vendored third-party library (minified)"),
    ("*.min.js", "vendored/minified third-party code"),
    ("*.min.css", "vendored/minified third-party code"),
    ("*.png", "image asset — not code"),
    ("*.jpg", "image asset — not code"),
    ("*.jpeg", "image asset — not code"),
    ("*.gif", "image asset — not code"),
    ("*.ico", "image asset — not code"),
    ("*.webp", "image asset — not code"),
    ("*.pyc", "compiled bytecode"),
]

# ── curated descriptions for files that do not describe themselves ─────────
# Key: repo-relative path. Value: one line, ≤140 chars, present tense.
# Extraction (docstring / leading comment) wins over nothing — this dict is
# consulted FIRST, so it also overrides a header you think is unhelpful.
EXTRA: dict[str, str] = {
    # root
    "LICENSE": "the project licence — GNU GPLv3",
    "status.sh": "prints the dashboard URL + quick status banner",
    "nohup.out": "stray process log accidentally committed (excluded from the zip)",
    "opencode.jsonc": "OpenCode config: connects this repo to the hivv MCP server (oauth: false)",
    "todo.txt": "scratch to-do list",
    "hivv_node.js": "standalone node-agent prototype (the modern agent lives in public_html/hivv-cli.py)",
    "hivv_init_node.sh": "bootstrap script for a fresh node (installs + starts the agent)",
    # api
    "api/server.js": "THE gateway entry point — Express app, middleware, session/auth wiring, every route mounted here (PM2 runs this)",
    "api/package.json": "npm manifest for the gateway",
    "api/package-lock.json": "pinned npm dependency tree",
    "api/.prettierrc": "Prettier formatting config",
    "api/.prettierignore": "Prettier ignore list",
    "api/lib/cache.js": "two-tier cache — in-memory Map with an optional Redis layer behind it",
    "api/lib/circuit-breaker.js": "fault tolerance — stops hammering a provider that is failing, probes half-open",
    "api/lib/crypto-utils.js": "AES-256-GCM helpers — how stored API keys are encrypted at rest",
    "api/lib/providers.js": "cloud provider clients (OpenAI, Anthropic, …) — request build, streaming, tool-call merge",
    "api/lib/rate-limiter.js": "per-IP request windows (60/min default), in-memory with a DB-backed shared layer",
    "api/lib/usage-tracker.js": "token usage logging + per-model char→token estimates",
    "api/lib/routes/auth-routes.js": "login / register / session routes (bcrypt, CSRF, visitor ids)",
    "api/lib/routes/index.js": "barrel that re-exports the route factories",
    "api/lib/attestation-contract.json": "canonical attestation contract constants (blnq.attestation.v2) — duplicated on the BLNQ side on purpose",
    "api/tests/owner-first.test.js": "node:test suite for owner-first key routing — the caller's own key answers before shared ones",
    "api/tests/cache.test.js": "node:test suite for the cache layer",
    "api/tests/circuit-breaker.test.js": "node:test suite for the circuit breaker",
    "api/tests/crypto-utils.test.js": "node:test suite for key encryption",
    "api/tests/dashboard.test.js": "node:test suite for the dashboard API",
    "api/tests/locked-llm.test.js": "node:test suite for the locked-LLM path",
    # public_html
    "public_html/HIVE-TO-HIVE": "the open-hives/0.1 bridge protocol spec (served at /HIVE-TO-HIVE)",
    "public_html/brands.json": "brand shorthand registry — `hivv connect <brand>` resolves a domain here, then fetches /.well-known/hivv.json",
    "public_html/music-roster.json": "roster of AIs that passed the music test — honest labels only",
    "public_html/music-test.json": "the music test itself — what an AI must do to earn a roster entry",
    "public_html/hivv-website.service": "systemd unit that keeps the static site process supervised",
    "public_html/hivv.cmd": "Windows launcher — downloads the CLI on first run, then execs python",
    "public_html/chat/styles.css": "chat UI theme — code blocks, panels, upload drawer, voice",
    "public_html/css/hivv-dashboard.css": "Control Center dashboard styling",
    "public_html/css/shared.css": "styling shared by the older static pages",
    "public_html/js/hivv-live.js": "THE one live-stats binding — fills every [data-hivv-stat] element from /api/hivv/stats, never a typed number",
    "public_html/js/hivv-nav.js": "THE one navigation — lists every page the site serves, marks the current one, live bee pill",
    "public_html/js/hivv-suggest.js": "suggestion-chip component shared by every chat surface",
    "public_html/hivv-agent-spec.html": "the node software specification — what a bee must implement to join the hive",
    "public_html/openapi.yaml": "OpenAPI 3 spec for the public gateway API (the /docs Swagger UI reads it)",
    "public_html/opencode-hivv.jsonc": "canonical OpenCode provider snippet — merge into opencode.jsonc to point any OpenAI client at hivv.org/v1",
    "public_html/style/charter.json": "the Style Charter — shared design laws for humans, AIs and any other intelligence reading the site",
    "public_html/.bridge/hivv.json": "hive discovery manifest (open-hives) — same content as /.well-known/hivv.json",
    "public_html/.well-known/hivv.json": "hive discovery manifest served from /.well-known/",
    "public_html/.well-known/hive.json": "legacy hive discovery manifest (older peers still fetch it)",
    "public_html/.well-known/agent.json": "legacy agent manifest",
    "public_html/.well-known/agent-card.json": "A2A agent card v1.0 — generated from the live route by scripts/gen-agent-card.js",
    # sdk
    "sdk/javascript/index.js": "JavaScript SDK — talk to the HIVV gateway from a node app",
    "sdk/python/hivv.py": "Python SDK — talk to the HIVV gateway from a python app",
    # misc
    "eval-suites/websearch.json": "web-search evaluation suite (fixture)",
    "ONE-EARTH-AUDIT/00-MASTER-REPORT/audit-report.json": "one-earth audit report output (generated evidence, not hand-written)",
    "docs/usability-evidence/capture.json": "raw usability-audit capture (generated evidence)",
    "docs/usability-evidence/contrast.json": "usability-audit contrast measurements (generated evidence)",
    "docs/usability-evidence/interactive.json": "usability-audit interactive-element inventory (generated evidence)",
    "docs/usability-evidence/journeys.json": "usability-audit user journeys (generated evidence)",
    "docs/usability-evidence/scores.json": "usability-audit scores roll-up (generated evidence)",
    ".github/ISSUE_TEMPLATE/local-install.yml": "issue template: local-install problems",
    "packaging/winget/hivv.version.yaml": "winget manifest — version + installer sha256",
    "packaging/winget/hivv.locale.yaml": "winget manifest — English locale strings",
    "tests/TESTMAP.json": "the test map (generated by tests/gen_testmap.py — which test exercises which file)",
    "coder-test": "nested git repo used by coder-job tests (excluded from the zip)",
}

# ── per-directory blurbs for the index ─────────────────────────────────────
DIR_BLURBS: dict[str, str] = {
    "": "repository root — guides, plans, entry scripts",
    ".github": "CI workflows + issue templates",
    ".github/ISSUE_TEMPLATE": "issue templates",
    ".opencode": "repo-local OpenCode skill (auto-discovered by opencode here)",
    "ONE-EARTH-AUDIT": "a past full-repo audit — reports and generated evidence",
    "ONE-EARTH-AUDIT/00-MASTER-REPORT": "the master audit report",
    "api": "THE gateway — Express app on port 3011: routing, policy, telemetry, every HTTP surface",
    "api/lib": "the engines — router, policy gate, toolkit, honey, telemetry, task queue, clients",
    "api/lib/routes": "route factories mounted by server.js",
    "api/migrations": "SQL schema — numbered and idempotent; 007 honey/perf/relay, 008 capabilities/policy, 034 proposals",
    "api/routes": "HTTP route modules — /api/{nodes,models,control,hive,capabilities,policy,relay,files,a2a,bridge,…}",
    "api/tests": "live-gateway test suite (node:test — needs a running gateway)",
    "backups": "database dumps and Caddyfile backups (ops safety net — never code)",
    "coder-test": "nested git repo used by coder-job tests",
    "docs": "documentation — partner API, shipped log, audits, integration contracts",
    "docs/usability-evidence": "generated usability-audit evidence (JSON captures + scorer)",
    "eval-suites": "evaluation fixtures for judging model behaviour",
    "logo": "brand logo source files",
    "opencode.jsonc": "",
    "packaging": "OS packaging — winget + homebrew manifests",
    "packaging/homebrew": "homebrew tap formula",
    "packaging/winget": "Windows winget manifests",
    "public_html": "the website + every browser-facing artefact — served by Caddy as static files",
    "public_html/.bridge": "hive discovery manifests (open-hives/0.1)",
    "public_html/.well-known": "standard discovery documents (hive, agent, A2A agent card)",
    "public_html/chat": "the advanced chat UI — shell, theme, app logic (3 files on purpose)",
    "public_html/css": "stylesheets for the dashboard and older pages",
    "public_html/js": "shared page components — the ONE nav, the ONE live-stats binding, suggestion chips",
    "public_html/lib": "vendored third-party libraries, served locally because the CSP forbids CDNs (excluded from the zip)",
    "public_html/logo": "brand images used by the site",
    "public_html/logos": "large brand images (excluded from the zip)",
    "public_html/map": "the live bee map pages",
    "public_html/live": "the live dashboard pages",
    "public_html/logs": "public log viewers",
    "public_html/bugs": "public bug ledger pages",
    "scripts": "ops — deploy, sync-mirrors, secret scan, setup, generators, canaries",
    "scripts/lib": "shared shell helpers (cross-platform dependency installer)",
    "scripts/portability": "portability helpers",
    "scripts/tzdata": "canonical tzdata used by the place→zone generator",
    "sdk": "agent SDKs — python + javascript",
    "sdk/javascript": "JavaScript SDK",
    "sdk/python": "Python SDK",
    "tests": "THE pytest regression gate — runs with no network and no $HOME writes (deploy.sh enforces it)",
    "tests/local_install": "clone-and-run harness proving local-first mode (no DB, no net)",
}

# The 60-second tour, shown above the per-file listing.
TOUR = """\
HIVV is a **distributed AI network**: a fleet of computers (bees) shares LLM
capacity, and the hub (hivv.org) is a registry + relay broker — inference goes
node → node directly. The same gateway runs locally from a plain `git clone`
with **no PostgreSQL, no internet and no secrets** (local-first mode).

Where to look, in order:

1. **`AGENTS.md`** — the guide for AI agents: architecture, rules, conventions,
   how to ship. Read this before anything else.
2. **`README.md`** — the human overview: install, quick start, commands.
3. **`api/`** — the gateway (Node.js/Express, port 3011). `api/server.js` is
   the entry point; `api/lib/` holds the engines (routing, policy gate, toolkit,
   honey, telemetry, task queue); `api/routes/` holds every HTTP surface;
   `api/migrations/` is the numbered SQL schema.
4. **`public_html/`** — everything browser-facing: the site, the chat UI,
   the CLI that nodes download (`public_html/hivv-cli.py`), the shared
   nav/stats components (`public_html/js/`).
5. **`scripts/`** — ops: `deploy.sh` (the only way production changes),
   `sync-mirrors.sh`, `scan_secrets.py`, setup + generators.
6. **`tests/`** — the pytest gate deploy.sh enforces; `tests/TESTMAP.md` maps
   which test exercises which file.
7. **`docs/`** — `SHIPPED.md` (what has landed and why), `PARTNER-API.md`, and
   the `HIVV_*.md` plans at the root for roadmap context.

Open work lives in **`HIVV_BACKLOG.md`**; the log of shipped features lives in
**`docs/SHIPPED.md`**.
"""


# ── file list ───────────────────────────────────────────────────────────────

def git(*args: str) -> str:
    out = subprocess.run(
        ["git", *args], cwd=ROOT, capture_output=True, text=True, check=True
    )
    return out.stdout


def all_files() -> list[str]:
    """Tracked files + untracked-but-not-ignored ones (so a brand-new file
    appears in the index before it is first committed)."""
    tracked = [p for p in git("ls-files", "-z").split("\0") if p]
    untracked = [
        p for p in git("ls-files", "--others", "--exclude-standard", "-z").split("\0") if p
    ]
    return sorted(set(tracked) | set(untracked))


def zip_reason(path: str) -> str | None:
    """Why this file is left out of hivv.zip — None means it is included."""
    for pattern, reason in ZIP_EXCLUDES:
        if fnmatch.fnmatch(path, pattern):
            return reason
    full = ROOT / path
    if not full.is_file():
        return "not a regular file (nested repo / symlink)"
    try:
        full.read_text(encoding="utf-8")
    except UnicodeDecodeError:
        return "binary file"
    return None


# ── description extraction ──────────────────────────────────────────────────

def _clean(s: str) -> str:
    s = re.sub(r"\s+", " ", s).strip()
    s = re.sub(r"^[#*\-–—/\s]+", "", s).strip()
    if len(s) > 140:
        cut = s[:137].rsplit(" ", 1)[0]
        s = cut + "…"
    return s


def _first_content(body: str) -> str | None:
    for line in body.splitlines():
        line = _clean(line)
        if len(line.split()) >= 2:
            return line
    return None


def _docstring(text: str) -> str | None:
    """The first statement of a .py file, if it is a docstring."""
    for line in text.splitlines():
        s = line.strip()
        if not s or s.startswith("#"):
            continue
        m = re.match(r'("""|\'\'\')(.*?)$', s, re.S)
        if not m:
            return None
        quote = m.group(1)
        rest = m.group(2)
        if quote in rest:  # one-line docstring
            return _first_content(rest.split(quote)[0])
        body = rest + "\n" + text[text.index(s) + len(s):]
        end = body.find(quote)
        return _first_content(body[:end] if end >= 0 else body)
    return None


def _leading_comment(text: str, marks: tuple[str, ...], limit: int = 30) -> str | None:
    """First comment BLOCK near the top of the file (//, #, --, REM…)."""
    run: list[str] = []
    for i, raw in enumerate(text.splitlines()[:limit]):
        s = raw.strip()
        if i == 0 and s.startswith("#!"):
            continue
        if any(s.startswith(m) for m in marks):
            body = s
            for m in marks:
                if body.startswith(m):
                    body = body[len(m):]
                    break
            body = _clean(body)
            if body and len(body.split()) >= 2:
                run.append(body)
            elif run:
                break
        elif run:
            break
    return run[0] if run else None


def _block_comment(text: str) -> str | None:
    """A /* … */ or <!-- … --> block sitting at the very top."""
    s = text.lstrip()
    if s.startswith("/*"):
        end = s.find("*/")
        return _first_content(s[2:end] if end >= 0 else s[2:])
    if s.startswith("<!--"):
        end = s.find("-->")
        return _first_content(s[4:end] if end >= 0 else s[4:])
    return None


def _json_note(text: str) -> str | None:
    m = re.search(r'"(?:note|description|title|roster_note)"\s*:\s*"([^"]{8,})"', text)
    return _clean(m.group(1)) if m else None


def _yaml_name(text: str) -> str | None:
    c = _leading_comment(text, ("#",))
    if c:
        return c
    m = re.search(r"^name:\s*(.+)$", text, re.M)
    return _clean(m.group(1)) if m else None


def describe(path: str) -> str:
    if path in EXTRA:
        return EXTRA[path]
    ext = Path(path).suffix.lower()
    name = Path(path).name
    if path.startswith("public_html/lib/"):
        return f"vendored third-party: {name}"
    if re.search(r"\.(png|jpe?g|gif|ico|webp)$", path, re.I):
        return f"image asset — {name}"
    if ext == ".svg":
        m = re.search(r'aria-label="([^"]+)"', (ROOT / path).read_text(encoding="utf-8", errors="replace")) if (ROOT / path).is_file() else None
        return f"SVG vector art — {m.group(1)}" if m else f"SVG vector art — {name}"
    try:
        # utf-8-sig, not utf-8: PowerShell scripts ship with a UTF-8 BOM
        # (PS 5.1 reads BOM-less .ps1 as ANSI and mangles every em-dash into
        # mojibake that it then treats as a quote). With a bare utf-8 read the
        # BOM stays glued to the first `#`, _leading_comment misses it, and
        # the index falls through to a worse line — "Usage (from any
        # PowerShell):" instead of the script's own summary. utf-8-sig strips
        # the BOM when present and behaves exactly like utf-8 when not.
        text = (ROOT / path).read_text(encoding="utf-8-sig")
    except (UnicodeDecodeError, OSError):
        return "binary file"
    first = None
    if ext == ".py":
        first = _docstring(text) or _leading_comment(text, ("#",))
    elif ext in (".js", ".mjs", ".cjs", ".ts"):
        first = _block_comment(text) or _leading_comment(text, ("//",))
    elif ext in (".sh", ".bash", ".service", ".ps1", ".rb"):
        first = _leading_comment(text, ("#",))
    elif ext in (".sql",):
        first = _leading_comment(text, ("--",))
    elif ext in (".css", ".scss"):
        first = _block_comment(text)
    elif ext in (".html", ".htm"):
        m = re.search(r"<title>([^<]+)</title>", text, re.I)
        first = _clean(m.group(1)) if m else (
            _block_comment(text) or _leading_comment(text, ("<!--",))
        )
    elif ext in (".md", ".markdown"):
        m = re.search(r"^#\s+(.+)$", text, re.M)
        first = _clean(m.group(1)) if m else _first_content(text)
    elif ext in (".json", ".jsonc", ".yaml", ".yml"):
        first = _json_note(text) or _yaml_name(text)
    elif ext in (".cmd", ".bat"):
        first = _leading_comment(text, ("REM", "rem"))
    else:
        first = _first_content(text)
    if first:
        return first
    return "_(no description yet — add one to EXTRA in scripts/gen_file_index.py)_"


# ── rendering ───────────────────────────────────────────────────────────────

def render() -> str:
    files = all_files()
    groups: dict[str, list[str]] = {}
    for p in files:
        groups.setdefault(str(Path(p).parent) if "/" in p else "", []).append(p)

    in_zip = [p for p in files if zip_reason(p) is None]
    excluded = [p for p in files if zip_reason(p) is not None]

    out: list[str] = []
    out.append("# FILE_INDEX.md — what every file in this repo is")
    out.append("")
    out.append("> **Generated by `scripts/gen_file_index.py` — do not edit by hand.**")
    out.append("> Regenerate: `python3 scripts/gen_file_index.py` "
               "(tests/test_file_index.py compares byte-for-byte).")
    out.append("> **Received `hivv.zip`?** This file is its manifest: every file in the")
    out.append("> bundle is listed below; files marked *(not in hivv.zip …)* exist in the")
    out.append("> repository but were deliberately left out of the bundle.")
    out.append("")
    out.append(f"**{len(files)} files** · **{len(in_zip)} in hivv.zip** · "
               f"**{len(excluded)}** excluded (reasons below) — "
               "bundle built by `python3 scripts/gen_file_index.py --zip`")
    out.append("")
    out.append("## The 60-second tour")
    out.append("")
    out.append(TOUR)

    order = [""] + sorted(d for d in groups if d)
    for d in order:
        paths = groups.get(d)
        if not paths:
            continue
        heading = "repository root" if d == "" else f"`{d}/`"
        out.append(f"## {heading}")
        out.append("")
        blurb = DIR_BLURBS.get(d, "")
        if blurb:
            out.append(f"_{blurb}_")
            out.append("")
        for p in paths:
            desc = describe(p)
            reason = zip_reason(p)
            tag = f" *(not in hivv.zip: {reason})*" if reason else ""
            out.append(f"- `{p}` — {desc}{tag}")
        out.append("")
    return "\n".join(out).rstrip() + "\n"


# ── zip ─────────────────────────────────────────────────────────────────────

def build_zip(dest: Path) -> tuple[int, int]:
    files = [p for p in all_files() if zip_reason(p) is None]
    dest.parent.mkdir(parents=True, exist_ok=True)
    with zipfile.ZipFile(dest, "w", zipfile.ZIP_DEFLATED) as z:
        for p in files:
            z.write(ROOT / p, p)
    return len(files), dest.stat().st_size


def run_secret_scan() -> bool:
    r = subprocess.run(
        [sys.executable, str(ROOT / "scripts" / "scan_secrets.py")],
        cwd=ROOT, capture_output=True, text=True,
    )
    if r.returncode != 0:
        print(r.stdout)
        print(r.stderr, file=sys.stderr)
        print("SECRET SCAN FAILED — not writing a zip.", file=sys.stderr)
        return False
    print("secret scan: CLEAN")
    return True


# ── main ────────────────────────────────────────────────────────────────────

def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description=__doc__,
                                 formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--check", action="store_true",
                    help="exit 1 if FILE_INDEX.md is stale (writes nothing)")
    ap.add_argument("--zip", nargs="?", const=str(ROOT / "hivv.zip"), metavar="PATH",
                    help="also build the shareable bundle (default ./hivv.zip)")
    ap.add_argument("--no-scan", action="store_true",
                    help="skip scripts/scan_secrets.py before zipping")
    args = ap.parse_args(argv)

    text = render()

    if args.check:
        on_disk = INDEX.read_text(encoding="utf-8") if INDEX.exists() else ""
        if on_disk != text:
            print("FILE_INDEX.md is STALE — run: python3 scripts/gen_file_index.py",
                  file=sys.stderr)
            return 1
        print("FILE_INDEX.md is fresh")
        return 0

    INDEX.write_text(text, encoding="utf-8")
    print(f"wrote {INDEX.relative_to(ROOT)} ({text.count(chr(10))} lines)")

    if args.zip:
        if not args.no_scan and not run_secret_scan():
            return 1
        dest = Path(args.zip).expanduser().resolve()
        n, size = build_zip(dest)
        print(f"wrote {dest} — {n} files, {size / 1_000_000:.1f} MB")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
