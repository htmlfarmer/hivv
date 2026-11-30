"""Chat attachments — the laws, pinned.

Three bugs found live on hivv.org/chat/ (2026-11-29) and the fixes that
must not regress:

1. THE COMPOSER WAS CLIPPED. hivv-nav.js injects a ~52px site header into
   normal flow; the chat app said `height:100vh; overflow:hidden`, so the
   input row hung half below the fold (measured: .app bottom = 852px in an
   800px viewport). The nav now PUBLISHES its height as --hivv-nav-h and
   full-height pages subtract it.
2. EVERY MESSAGE WAS SENT TWICE. sendMessage() pushes the user turn onto
   conv.messages, and chatToAI() looped over ALL of conv.messages and then
   appended the same turn again as userContent — the live request body
   carried each user message twice.
3. IMAGES WENT EVERYWHERE. There was no vision routing at all: an image
   request could land on a text-only model, and the chat dropdown sent
   PROVIDER NAMES in the model field (model:"openai" → local pin matched
   nothing, cloud asked OpenAI for a model literally named "openai" → 404).

The spec itself lives in ONE place: model-kind.VISION_RE / isVisionModel —
capabilities CLAIMS it, the router ROUTES on it, /api/models PUBLISHES it.
"""
import json
import re
import subprocess
from pathlib import Path

import pytest

REPO = Path(__file__).resolve().parents[1]


def read(rel):
    return (REPO / rel).read_text(encoding="utf-8")


def node_eval(js):
    """Run a JS expression against a repo module (the house pattern)."""
    out = subprocess.run(
        ["node", "-e", js], cwd=REPO, capture_output=True, text=True, timeout=60
    )
    assert out.returncode == 0, f"node -e failed:\n{out.stdout}\n{out.stderr}"
    return out.stdout.strip()


# ── 1. THE VISION SPEC IS IN exactly ONE place ──────────────────────────────

def test_model_kind_exports_the_vision_spec():
    src = read("api/lib/model-kind.js")
    assert "const VISION_RE" in src, "model-kind.js must own VISION_RE"
    assert "isVisionModel" in src
    exports = re.search(r"module\.exports = \{([^}]+)\}", src).group(1)
    assert "VISION_RE" in exports and "isVisionModel" in exports


def test_capabilities_has_no_copy_of_the_vision_list():
    # capabilities CLAIMS vision from model-kind — a second local regex is
    # exactly how the two lists drift apart (the embedder lesson).
    src = read("api/lib/capabilities.js")
    assert "const VISION_RE" not in src, "capabilities.js must not keep its own VISION_RE"
    assert "isVisionModel" in src, "capabilities.js must import the shared predicate"


def test_isVisionModel_truth_table():
    out = node_eval("""
        const mk = require('./api/lib/model-kind');
        const cases = [
            ['gpt-4o', true], ['gpt-4-turbo', true], ['claude-sonnet-4-20250514', true],
            ['claude-3-5-sonnet-20241022', true], ['gemini-2.0-flash-exp', true],
            ['llava:7b', true], ['qwen2.5-vl-7b', true], ['moondream', true],
            ['gpt-3.5-turbo', false], ['deepseek-chat', false],
            ['llama-3.3-70b-versatile', false], ['mistral-large-2411', false],
            ['nomic-embed-text:latest', false],
            ['gemini-embed-001', false],   // embedder guard: 'gemini' must not claim sight
            ['', false], [null, false],
        ];
        const bad = cases.filter(([n, want]) => mk.isVisionModel(n) !== want)
                         .map(([n, want]) => n + ' expected ' + want);
        if (bad.length) { console.error('MISMATCH: ' + bad.join('; ')); process.exit(1); }
        console.log('ok ' + cases.length);
    """)
    assert out.startswith("ok")


# ── 2. THE ROUTER DETECTS, FILTERS, AND FAILS OPEN ──────────────────────────

def test_router_detects_image_requests():
    out = node_eval("""
        const AIRouter = require('./api/lib/router');
        const img = [{role:'user', content:[{type:'text',text:'hi'},{type:'image_url',image_url:{url:'data:image/png;base64,AA'}}]}];
        const anthropicImg = [{role:'user', content:[{type:'text',text:'hi'},{type:'image',source:{type:'base64',media_type:'image/png',data:'AA'}}]}];
        const txt = [{role:'user', content:'hello'}];
        const txtParts = [{role:'user', content:[{type:'text',text:'hello'}]}];
        const checks = [
            [AIRouter.messagesNeedVision(img), true, 'openai image_url'],
            [AIRouter.messagesNeedVision(anthropicImg), true, 'anthropic image'],
            [AIRouter.messagesNeedVision(txt), false, 'string content'],
            [AIRouter.messagesNeedVision(txtParts), false, 'text-only parts'],
            [AIRouter.messagesNeedVision(undefined), false, 'no messages'],
        ];
        const bad = checks.filter(([got, want]) => got !== want).map(c => c[2]);
        if (bad.length) { console.error('FAIL: ' + bad.join(', ')); process.exit(1); }
        console.log('ok ' + checks.length);
    """)
    assert out.startswith("ok")


def test_vision_filter_prefers_capable_and_fails_open():
    out = node_eval("""
        const AIRouter = require('./api/lib/router');
        const vision = { url:'http://localhost:8080', name:'llava', model:'llava:7b' };
        const text   = { url:'http://localhost:8090', name:'gemma', model:'gemma-4-E2B-it-Q4_K_M.gguf' };
        const unknown= { url:'http://localhost:8081', name:'discovered' };  // no model yet
        const cases = [
            // mixed → only vision-capable survives (unknown also stays eligible? NO:
            // unknown has no model → _visionCapable returns true by law — check below)
            [AIRouter._visionFilter([text, vision]).length, 1, 'mixed keeps the vision one'],
            // all text → fail-open keeps the ORIGINAL list (never route nowhere)
            [AIRouter._visionFilter([text]).length, 1, 'all-text fails open'],
            // empty input → empty out
            [AIRouter._visionFilter([]).length, 0, 'empty stays empty'],
            // unknown model name → eligible (cannot prove it cannot)
            [AIRouter._visionCapable(unknown), true, 'unknown model eligible'],
            [AIRouter._visionCapable(vision), true, 'vision model eligible'],
            [AIRouter._visionCapable(text), false, 'text model excluded'],
        ];
        const bad = cases.filter(([got, want]) => got !== want).map(c => c[2] + ' got ' + c[0]);
        if (bad.length) { console.error('FAIL: ' + bad.join('; ')); process.exit(1); }
        console.log('ok ' + cases.length);
    """)
    # the fail-open log also writes to stdout — match the verdict line, not byte 0
    assert re.search(r"(?m)^ok \d+$", out), out


def test_router_source_wires_the_vision_flag():
    src = read("api/lib/router.js")
    # detection at the single choke point every entry point flows through
    assert "options.vision == null" in src and "messagesNeedVision(messages)" in src
    # the local path and the relay path both receive it
    assert "vision: options.vision" in src, "tryLocalAI options literal must carry vision"
    # the filter itself, with the fail-open log
    assert "AIRouter._visionFilter(targets)" in src
    assert "no vision-capable candidate known" in src
    # the honest error instead of a misleading 503
    assert "cannot view images" in src


def test_policy_gate_uses_vision_capability_for_images():
    src = read("api/lib/router.js")
    assert "'vision'" in src and "gateCap" in src
    # both capabilities are allow/compute — the fast path must not change
    pol = read("api/lib/policy.js")
    assert "compute: 1" in pol, "vision shares reasoning's compute tier — ASK_THRESHOLD is 3"


# ── 3. PROVIDER DEFAULTS cannot drift from the catalog ─────────────────────

def test_provider_defaults_match_catalog_first_entries():
    prov_src = read("api/lib/providers.js")
    cat_src = read("api/server.js")
    # PROVIDER_DEFAULTS: 'name': { ... model: 'x' ... }
    # (one brace level allowed: google's URL contains a literal {model})
    defaults = dict(re.findall(
        r"'([a-z]+)': \{(?:[^{}]|\{[^}]*\})*?\bmodel: '([^']+)'", prov_src, re.S))
    # MODEL_CATALOG rows: { id: "x", provider: "y", ... } — first per provider
    first = {}
    for pid, prov in re.findall(r'id: "([^"]+)",\s*provider: "([^"]+)"', cat_src):
        first.setdefault(prov, pid)
    shared = set(defaults) & set(first)
    assert shared, "no shared providers found — the regexes stopped matching"
    drift = {p: (defaults[p], first[p]) for p in shared if defaults[p] != first[p]}
    assert not drift, f"PROVIDER_DEFAULTS.model drifted from MODEL_CATALOG: {drift}"
    # every catalog provider with a default must be listed
    assert "openai" in shared and "anthropic" in shared and "google" in shared


def test_resolve_model_and_vision_helpers():
    out = node_eval("""
        const { resolveModel, providerVisionOk, PROVIDER_DEFAULTS } = require('./api/lib/providers');
        const checks = [
            [resolveModel('gpt-4o-mini', null, 'gpt-4o'), 'gpt-4o-mini', 'explicit wins'],
            [resolveModel('auto', 'claude-3-5-haiku-20241022', 'x'), 'claude-3-5-haiku-20241022', 'key beats default'],
            [resolveModel('auto', null, 'gpt-4o'), 'gpt-4o', 'provider default'],
            [resolveModel('auto', '*', 'gpt-4o'), 'gpt-4o', 'wildcard key skipped'],
            [resolveModel('auto', null, null), null, 'nothing configured → null (never the string auto)'],
            [providerVisionOk('openai', 'auto'), true, 'openai default sees images'],
            [providerVisionOk('anthropic', 'auto'), true, 'anthropic default sees images'],
            [providerVisionOk('deepseek', 'auto'), false, 'deepseek-chat is text-only'],
            [providerVisionOk('deepseek', 'deepseek-vl2'), true, 'explicit vision model wins'],
            [providerVisionOk('unknown-prov', 'auto'), true, 'unknown provider fails open'],
        ];
        const bad = checks.filter(([got, want]) => got !== want).map(c => c[2] + ' got ' + JSON.stringify(c[0]));
        if (bad.length) { console.error('FAIL: ' + bad.join('; ')); process.exit(1); }
        console.log('ok ' + checks.length);
    """)
    assert out.startswith("ok")


def test_makeRequest_rejects_auto_and_text_only_images():
    src = read("api/lib/providers.js")
    assert "effModel" in src, "makeRequest must resolve the model before sending"
    assert "no model configured for provider" in src, "honest error when nothing is configured"
    assert "visionBlocked" in src, "text-only model on an image request must fail fast"


# ── 4. THE CHAT UI ──────────────────────────────────────────────────────────

def test_chat_ui_does_not_duplicate_messages():
    src = read("public_html/chat/app.js")
    # history = everything BEFORE this turn; the current turn goes out once as userContent
    assert "conv.messages.slice(0, -1)" in src, "history must exclude the current turn"
    # the old double-append pattern must be gone
    assert not re.search(r"for \(const m of conv\.messages\) \{\s*\n\s*apiMessages\.push", src),         "looping over ALL conv.messages re-sends the current turn"


def test_chat_ui_maps_dropdown_to_provider_not_model():
    src = read("public_html/chat/app.js")
    assert "body.provider = sel" in src, "provider names must go in provider, not model"
    assert "body.route = { privacy: 'localhost' }" in src, "Local must pin privacy, not model"
    # and the model field must never carry a provider name again
    assert "model: modelSelect.value" not in src


def test_chat_ui_surfaces_server_errors_and_resizes_images():
    src = read("public_html/chat/app.js")
    # the honest message behind the status code
    assert "const m = j && ((j.error && (j.error.message || j.error)) || j.message)" in src
    # images are downscaled before they enter the 10mb JSON body
    assert "blobToSizedDataUrl" in src and "IMG_MAX_EDGE" in src
    assert "MAX_HISTORY_IMAGES" in src, "past images must be budgeted — unbounded re-send blows the body limit"
    # localStorage quota must not kill the send
    assert "Could not persist conversations" in src or "could not persist conversations" in src


# ── 5. VOICE REPLIES SOUND SPOKEN, NOT WRITTEN ─────────────────────────────

def test_voice_style_follows_the_audio_state():
    """The reply is SPOKEN (short, plain, no markdown) whenever it will be
    HEARD — mic open OR 🔊 sound on (the default, TTS reads every reply).
    Mute 🔇 AND mic closed → the normal written "reading a book" reply."""
    src = read("public_html/chat/app.js")
    assert "SPOKEN_REPLY_PROMPT" in src, "voice style needs its own instruction"
    # conditioned on BOTH voice states — either one makes it a spoken exchange
    assert re.search(r"isVoiceMode \|\| !isMuted", src), \
        "style must follow the mic AND the sound state"
    # conditional prepend, not an unconditional rewrite of the persona
    assert re.search(r"\? SPOKEN_REPLY_PROMPT \+", src), \
        "spoken rules must be prepended only in voice state"
    # the instruction itself: heard-not-read, short, and no markdown
    block = src.split("SPOKEN_REPLY_PROMPT =")[1].split("].join")[0]
    assert "not reading" in block, "must say the user is listening, not reading"
    assert "sentence" in block, "must cap the length like speech"
    assert "NO markdown" in block, "markdown must be forbidden while speaking"


# ── 6. THE COMPOSER GEOMETRY ────────────────────────────────────────────────

def test_nav_publishes_its_height():
    src = read("public_html/js/hivv-nav.js")
    assert "'--hivv-nav-h'" in src, "nav must publish its height for full-height pages"
    assert "ResizeObserver" in src or "resize" in src


def test_full_height_pages_subtract_the_nav():
    css = read("public_html/chat/styles.css")
    assert "var(--hivv-nav-h, 0px)" in css, "chat .app must subtract the injected nav"
    # fallback line first: old browsers get the old behavior, not a broken page
    assert "height: 100vh;" in css
    for rel in ("public_html/chat.html", "public_html/command-center.html", "public_html/control.html"):
        src = read(rel)
        assert "var(--hivv-nav-h" in src, f"{rel} is a full-height page and must subtract the nav"


def test_chat_index_loads_the_nav_and_the_styles():
    html = read("public_html/chat/index.html")
    assert "/js/hivv-nav.js" in html, "the chat page must load the nav (the var source)"
    assert 'href="styles.css"' in html


# ── 7. THE SEND BUTTON PASSES A MESSAGE, NEVER AN EVENT ─────────────────────

def test_send_button_never_passes_the_click_event():
    """Live report (mobile, 2026-11-30): the FIRST send worked, then
    updateSendButton() rebound the button to the BARE sendMessage after the
    first reply — so the second tap handed it the click's PointerEvent and
    the bubble rendered "[object PointerEvent]" (escHtml stringifies it).
    Desktop never tripped it: Enter goes through handleKeyDown ->
    sendMessage() with no args. Both chat surfaces must wrap, and the
    handler itself must refuse anything that is not a string."""
    for rel in ("public_html/chat/app.js", "public_html/chat.html"):
        src = read(rel)
        assert re.search(r":\s*\(\)\s*=>\s*sendMessage\(\)", src), \
            f"{rel}: the send-button rebind must be an arrow, not the bare function"
        assert ": sendMessage;" not in src, \
            f"{rel}: bare 'sendMessage' binding still present - it receives the PointerEvent"
        assert "typeof text === 'string'" in src, \
            f"{rel}: sendMessage must accept only strings (event objects mean 'send the box')"
    # the inline attribute was always safe (parenthesized) and must stay so
    html = read("public_html/chat/index.html")
    assert 'onclick="sendMessage()"' in html, "inline handler must keep its parentheses"
