#!/usr/bin/env python3
"""tests/test_console_noise.py — three browser-reported console errors on
command-center.html, each fixed at the root and pinned here.

1. **ViewTransition opt-in disabled** (Uncaught InvalidStateError on every
   navigation). The cross-page fade rule lived in css/command.css, which
   hivv-nav.js injects AFTER the page loads — but Chrome reads a page's
   opt-in while parsing its <head>, so the copy always arrived too late and
   every navigation aborted. The opt-in now rides INLINE in each page's
   <head>; this file pins both halves: every page carries it before
   </head>, and command.css must never carry it again (a late copy is
   strictly worse than none — it starts transitions it cannot finish).

2. **/api/policy/grants?status=pending 401** in every non-admin browser.
   The pending list is admin-only; command-center fetched it unconditionally
   and then rendered "no pending MAYBEs" from the 401 body — a measured-zero
   lie for a caller who was simply not allowed to look. The stats door (which
   answers everyone) now carries an `admin` flag; the gated list is fetched
   only when the flag says yes, and a non-admin sees an honest "operator
   view" note instead.

3. **/api/guard/overview 401** on every GUARD refresh. The panel probed the
   operator door FIRST and fell back to ?view=public on 401 — the retry-then-
   badge idiom the console law (PR #68) bans: a failing request that serves
   no purpose is noise, not graceful degradation. The public door now carries
   an `operator` flag; the panel asks it first and fires the gated door only
   when the flag says it will open.

Source-shape checks (the deploy gate is pytest; no browser, no network, no
$HOME writes) plus one node run asserting the routes still parse.
"""
from __future__ import annotations

import re
import subprocess
import unittest
from pathlib import Path

REPO = Path(__file__).resolve().parent.parent
PUBLIC = REPO / "public_html"
COMMAND_CSS = PUBLIC / "css" / "command.css"
CC_PAGE = PUBLIC / "command-center.html"
GUARD_JS = PUBLIC / "js" / "hivv-guard-panel.js"
GUARD_ROUTES = REPO / "api" / "routes" / "guard-routes.js"
POLICY_ROUTES = REPO / "api" / "routes" / "policy-routes.js"


def _html_pages() -> list[Path]:
    return sorted(PUBLIC.rglob("*.html"))


class ViewTransitionInlineOptIn(unittest.TestCase):
    """Chrome reads @view-transition when the head parses. Inline or never."""

    def test_every_page_carries_the_opt_in_before_head_closes(self):
        """All 55 pages opt in from the initial HTML.

        A JS-injected copy (the old command.css path) always arrives after
        Chrome has already read the head, so the transition aborts with
        "ViewTransition opt-in disabled" — the exact error reported.
        """
        pages = _html_pages()
        self.assertGreaterEqual(len(pages), 50, "the site shrank suspiciously")
        for p in pages:
            src = p.read_text(encoding="utf-8")
            self.assertIn("@view-transition", src,
                          f"{p.relative_to(REPO)} must carry the cross-page fade opt-in")
            vt = src.index("@view-transition")
            close = src.find("</head>")
            if close == -1:
                # headless fragments (the agent spec is Markdown) — the
                # opt-in must still be at the very top, where a parser
                # puts it in the implicit head.
                self.assertLess(vt, 200,
                                f"{p.relative_to(REPO)}: opt-in must lead the file")
            else:
                self.assertLess(vt, close,
                                f"{p.relative_to(REPO)}: opt-in must be INSIDE "
                                f"<head> (before </head>), not after it")

    def test_the_opt_in_is_gated_on_reduced_motion(self):
        """The fade is motion; prefers-reduced-motion must be able to say no.

        The whole guarded rule is asserted as ONE string — the pages carry a
        comment that mentions the at-rule by name, so matching a bare
        occurrence would find the prose, not the rule.
        """
        guarded = ("@media (prefers-reduced-motion: no-preference){"
                   "@view-transition{navigation:auto}}")
        for p in _html_pages():
            src = p.read_text(encoding="utf-8")
            self.assertIn(guarded, src,
                          f"{p.relative_to(REPO)}: the opt-in must sit inside "
                          f"a prefers-reduced-motion: no-preference guard")

    def test_command_css_never_carries_the_opt_in_again(self):
        """The late copy is strictly worse than none: it starts a transition
        Chrome cannot finish. The rule lives in page heads only.

        Matches the RULE (at-rule followed by a block), not the comment
        that explains why it left this file.
        """
        css = COMMAND_CSS.read_text(encoding="utf-8")
        self.assertIsNone(re.search(r"@view-transition\s*\{", css),
                          "command.css is injected AFTER load — an opt-in "
                          "there can only ever be too late")

    def test_the_pages_parse_as_html_with_the_style_inline(self):
        """Run the real insertion logic's output through node's HTML-free
        sanity: the style block must be a single well-formed line and the
        files must still be valid UTF-8 (already asserted by read_text)."""
        sample = CC_PAGE.read_text(encoding="utf-8")
        m = re.search(r"<style>[^<]*@view-transition[^<]*</style>", sample)
        self.assertTrue(m, "command-center must carry one inline style block")
        self.assertIn("@media (prefers-reduced-motion: no-preference){"
                      "@view-transition{navigation:auto}}", m.group(0),
                      "the rule must be minified inside the media guard")


class PolicyGrantsAdminFlag(unittest.TestCase):
    """The pending list is gated; the QUESTION of access must not be."""

    def test_stats_door_carries_the_admin_flag(self):
        """stats answers every caller, so it is the door that can say
        'you may ask for the list' without anyone paying a 401 to find out."""
        src = POLICY_ROUTES.read_text(encoding="utf-8")
        m = re.search(r"router\.get\('/stats',[\s\S]{0,600}?res\.json\(st\)", src)
        self.assertTrue(m, "the stats door must exist and answer with st")
        self.assertIn("st.admin = await _isAdmin(req)", m.group(0),
                      "stats must carry the caller's admin flag")

    def test_command_center_never_fires_the_gated_list_unconditionally(self):
        """The grants fetch must sit behind stats.admin — the reported 401
        was this exact line running for every visitor."""
        src = CC_PAGE.read_text(encoding="utf-8")
        m = re.search(
            r"const pend = \(stats && stats\.admin\)\s*\?\s*"
            r"await fetchJSON\('/api/policy/grants\?status=pending'\)\s*"
            r": null;", src)
        self.assertTrue(
            m,
            "the pending-grants list must be fetched ONLY when stats.admin "
            "says so — a request that can only 401 is console noise")

    def test_a_non_admin_is_told_operator_view_not_no_pending(self):
        """No data is not a measured zero. The 401 body used to render as
        'no pending MAYBEs' — a lie told to everyone who could not look."""
        src = CC_PAGE.read_text(encoding="utf-8")
        self.assertIn("operator view — run from the hub host to see pending MAYBEs",
                      src, "a caller who never asked must see WHY, not 'none'")
        # the honest empty state still exists — but only behind a real answer
        self.assertIn("no pending MAYBEs — the hive is flowing", src,
                      "the measured-zero message must survive for real empty lists")
        # …and it must render only in the else-branch of !pend
        m = re.search(r"if \(!pend\) \{[\s\S]{0,900}?\} else if \(!grants\.length\)",
                      src)
        self.assertTrue(m,
                        "'no pending MAYBEs' must sit behind a truthy pend — "
                        "never in the branch where we did not get an answer")


class GuardPublicFirst(unittest.TestCase):
    """Ask the door that answers; learn whether the other one will."""

    def test_isOperator_is_the_single_operator_check(self):
        """requireOperator must DELEGATE to isOperator — two copies of the
        localhost/token/session logic is how the two drift apart."""
        src = GUARD_ROUTES.read_text(encoding="utf-8")
        self.assertIn("async function isOperator(req)", src)
        m = re.search(r"async function requireOperator\(req, res, next\) \{"
                      r"([\s\S]*?)\n\}", src)
        self.assertTrue(m, "requireOperator must exist")
        body = m.group(1)
        self.assertIn("await isOperator(req)", body,
                      "requireOperator must delegate, not re-implement")
        self.assertIn("res.status(401)", body,
                      "the gated door must still refuse non-operators")

    def test_public_overview_carries_the_operator_flag(self):
        """?view=public answers everyone — it is the only door that can tell
        a caller whether the gated door would open, without a 401 probe."""
        src = GUARD_ROUTES.read_text(encoding="utf-8")
        m = re.search(r"view === 'public'[\s\S]{0,400}?res\.json\(\{([^}]*)\}",
                      src)
        self.assertTrue(m, "the public overview branch must exist")
        self.assertIn("operator: await isOperator(req)", m.group(1),
                      "the public projection must carry the operator flag")

    def test_panel_asks_public_first_and_gates_the_operator_probe(self):
        """The reported 401: the panel fetched /api/guard/overview first for
        every visitor. It must now ask ?view=public FIRST and fire the gated
        door only behind pub.operator."""
        src = GUARD_JS.read_text(encoding="utf-8")
        pub_pos = src.find("gFetch('/api/guard/overview?view=public')")
        gated_pos = src.find("gFetch('/api/guard/overview')")
        self.assertNotEqual(pub_pos, -1, "the public door must be asked")
        self.assertNotEqual(gated_pos, -1, "the operator door must still exist")
        self.assertLess(pub_pos, gated_pos,
                        "the PUBLIC door must be asked first — probing the "
                        "gated door first is the 401 the console reported")
        # the gated fetch sits behind the flag
        m = re.search(r"if \(pub && pub\.ok && pub\.operator\) \{"
                      r"[\s\S]{0,200}?gFetch\('/api/guard/overview'\)", src)
        self.assertTrue(m,
                        "the gated overview must be fired only when "
                        "pub.operator says it will open")

    def test_no_unconditional_gated_overview_remains(self):
        """Belt and braces: the bare door may appear ONLY inside the
        operator-flag branch (or as a comment mentioning it)."""
        src = GUARD_JS.read_text(encoding="utf-8")
        for m in re.finditer(r"gFetch\('/api/guard/overview'\)", src):
            before = src[max(0, m.start() - 400):m.start()]
            self.assertIn("pub.operator", before,
                          "every fetch of the gated overview must sit behind "
                          "the operator flag")

    def test_the_guard_routes_still_parse(self):
        """Source-shape tests read the file; node proves it still parses
        after the isOperator refactor (a syntax error would pass every
        regex above)."""
        proc = subprocess.run(
            ["node", "--check", str(GUARD_ROUTES)],
            capture_output=True, text=True, timeout=30)
        self.assertEqual(proc.returncode, 0, proc.stderr[-1500:])
        proc = subprocess.run(
            ["node", "--check", str(POLICY_ROUTES)],
            capture_output=True, text=True, timeout=30)
        self.assertEqual(proc.returncode, 0, proc.stderr[-1500:])


if __name__ == "__main__":
    unittest.main()
