"""Inline handlers — the repo-wide guard, after database.html broke twice.

WHAT HAPPENED (2026-11-30)

  database.html:1 Uncaught SyntaxError: Unexpected end of input   x4

The page built its tiles as HTML strings and concatenated a handler into the
attribute, which produced:

    <div ... onclick="selectTable("problems")">

The attribute value stops at the SECOND quote, so V8 compiled the bare
"selectTable(" — an unterminated call. Inline handlers compile with the PAGE
as their source, which is why the console blamed line 1 instead of the tile,
and because the compile failed every table tile was INERT. The feature was
dead; the console made it look like a warning.

TWO GUARDS, because the two halves fail differently:

  1. COMPILE THEM ALL. Every on*="..." attribute in every page is handed to
     V8 for a syntax check. A truncated handler is caught whether it was
     written by hand or generated — before a user clicks it.
  2. NEVER BUILD ONE BY CONCATENATION. The signature of the bug is an inline
     handler attribute on a line that also carries an escaped quote. The fix
     is data-* attributes plus ONE delegated listener, which is what
     database.html does now.

Both scan EXECUTABLE lines only. The comment-vs-test trap has bitten this
repo four times: a test that trips on a comment describing the rule it
enforces blocks a deploy for no reason at all.
"""
import json
import re
import subprocess
import tempfile
from pathlib import Path

REPO = Path(__file__).resolve().parents[1]
PUBLIC = REPO / "public_html"

# data-onchange and friends are attributes, not handlers.
HANDLER_RE = re.compile(r"(?<![\w-])on[a-z]+\s*=\s*\"([^\"]*)\"")
HANDLER_RE_SQ = re.compile(r"(?<![\w-])on[a-z]+\s*=\s*'([^']*)'")
# The exact shape of the bug: an inline handler attribute built in code that
# also carries an escaped quote, so the value it emits is cut short.
CONCAT_RE = re.compile(r"(?<![\w-])on[a-z]+\s*=\s*\"")


def html_files():
    return sorted(PUBLIC.rglob("*.html"))


def builder_files():
    out = sorted(PUBLIC.rglob("*.html"))
    out += sorted(PUBLIC.rglob("*.js"))
    return out


def is_comment(line):
    s = line.strip()
    return (s.startswith("//") or s.startswith("*") or s.startswith("/*")
            or s.startswith("<!--") or s.startswith("#"))


def unescape(s):
    """Browsers decode entities in attribute values BEFORE compiling them,
    so the guard must too — otherwise a handler that is fine in a browser
    looks broken here."""
    s = s.replace("&quot;", '"').replace("&#34;", '"')
    s = s.replace("&apos;", "'").replace("&#39;", "'")
    s = s.replace("&lt;", "<").replace("&gt;", ">")
    s = s.replace("&amp;", "&")
    return re.sub(r"\s+", " ", s).strip()


def collect_handlers():
    found = []
    for path in html_files():
        text = path.read_text(encoding="utf-8", errors="replace")
        for i, line in enumerate(text.splitlines(), 1):
            if is_comment(line):
                continue
            for rx in (HANDLER_RE, HANDLER_RE_SQ):
                for m in rx.finditer(line):
                    src = unescape(m.group(1))
                    if src:
                        found.append({
                            "where": "%s:%d %s" % (path.relative_to(REPO), i, m.group(0)[:60]),
                            "src": src,
                        })
    return found


# These pages BUILD markup inside JS template literals, so a raw scan meets
# an onclick whose argument is a dollar-brace placeholder BEFORE JavaScript
# has substituted it. The browser only ever compiles the substituted text, so
# the guard substitutes too — one plain token — and still checks everything
# around it. Truncation is what we hunt; placeholders never caused it.
PLACEHOLDER_RE = re.compile(r"\$\{[^{}]*\}")


def for_compile(src):
    out = PLACEHOLDER_RE.sub("0", src)
    return out.replace("$" + "{", "0")


def compile_all(items):
    """Hand every handler to V8 — syntax only, never executed."""
    for it in items:
        it["src"] = for_compile(it["src"])
    js = ("const items = " + json.dumps(items) + ";\n"
          "const bad = [];\n"
          "for (const it of items) {\n"
          "  try { new Function('event', it.src); }\n"
          "  catch (e) { bad.push({where: it.where, src: it.src, err: String(e.message)}); }\n"
          "}\n"
          "console.log(JSON.stringify(bad));\n")
    with tempfile.NamedTemporaryFile("w", suffix=".js", delete=False) as fh:
        fh.write(js)
        path = fh.name
    out = subprocess.run(["node", path], capture_output=True, text=True, timeout=120)
    Path(path).unlink(missing_ok=True)
    assert out.returncode == 0, "node failed:\n%s\n%s" % (out.stdout, out.stderr)
    return json.loads(out.stdout.strip().splitlines()[-1])


# ── 1. EVERY INLINE HANDLER ON THE SITE MUST COMPILE ───────────────────────

def test_every_inline_handler_compiles():
    items = collect_handlers()
    assert len(items) >= 3, (
        "only %d handlers found — the extractor is almost certainly broken, "
        "and a guard that matches nothing passes forever" % len(items)
    )
    bad = compile_all(items)
    assert not bad, "\n".join(
        "%s -> %s: %s" % (b["where"], b["err"], b["src"]) for b in bad
    )


def test_a_truncated_handler_is_actually_caught():
    """Canary: prove the guard can fail. If this passes while the guard is
    broken, the guard is decoration."""
    bad = compile_all([{"where": "canary", "src": "selectTable("}])
    assert bad and "canary" in bad[0]["where"], \
        "the compiler accepted an unterminated call — the guard is blind"


# ── 2. NO HANDLER MAY BE BUILT BY STRING CONCATENATION ─────────────────────

def test_no_handler_is_built_by_concatenation():
    """The database.html bug, generalised: a line that opens an inline handler
    attribute AND carries an escaped quote emits a truncated value."""
    hits = []
    for path in builder_files():
        text = path.read_text(encoding="utf-8", errors="replace")
        for i, line in enumerate(text.splitlines(), 1):
            if is_comment(line):
                continue
            if CONCAT_RE.search(line) and '\\"' in line:
                hits.append("%s:%d  %s" % (path.relative_to(REPO), i, line.strip()[:120]))
    assert not hits, (
        "handlers built by concatenating quotes into an attribute — they emit "
        "a value cut short at the first embedded quote (the database.html "
        "dead-tile bug). Use data-* attributes and one delegated listener:\n"
        + "\n".join(hits)
    )


def _flagged(line):
    return bool(CONCAT_RE.search(line) and '\\"' in line)


def test_the_scan_would_have_caught_database_html():
    """Canary for guard 2 — the shape database.html actually shipped."""
    dq, bs, sq = chr(34), chr(92), chr(39)
    old = ('      return ' + sq + '<div class="stat-box" style="border-left-color: " + c + ";'
           '" onclick=' + dq + sq
           + ' + (isProtected ? ' + sq + 'alert(' + bs + dq + 'no' + bs + dq + ')' + sq
           + ' : ' + sq + 'selectTable(' + bs + dq + sq + ' + t.name + ' + sq + bs + dq
           + ')' + sq + ') + ' + sq + '>' + sq)
    assert _flagged(old), "the signature no longer matches the line that shipped"


def test_the_scan_does_not_flag_a_hand_written_handler():
    """The other half of a canary: if this were flagged, every page on the
    site would be blocked by its own guard."""
    assert not _flagged('      <button class="btn" onclick="refreshTable()">Refresh</button>')
    assert not _flagged('    return \'<div onclick="\' + fn + \'">\';')


def test_database_html_now_uses_delegation_not_attributes():
    """The fix, pinned: the page's tiles publish data and ONE listener clicks."""
    text = (PUBLIC / "database.html").read_text(encoding="utf-8")
    assert "addEventListener('click'" in text, \
        "database.html must keep its delegated listeners"
    assert "data-table=" in text
