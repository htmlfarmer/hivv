"""Regression tests for the pre-push secret scanner (scripts/scan_secrets.py).

The scanner is the LAST gate before a commit reaches GitHub. Two failure
modes matter and they pull in opposite directions:

  1. A FALSE NEGATIVE — a real literal secret slips through and is pushed.
     Unacceptable: the whole point of the scanner is that a human never has
     to remember to look.

  2. A FALSE POSITIVE — a safe pattern (an env-var READ) is flagged. The
     scanner exits non-zero on ANY warning, so a false positive BLOCKS the
     push. The workaround people reach for is the bypass flag, and a
     bypassable gate is no gate at all. This repo lived with exactly that:
     `HIVV_CONTROL_TOKEN: process.env.HIVV_CONTROL_TOKEN` — the SAFEST
     line in the codebase — was flagged as "hivv control token", so every
     push needed SECRET_GUARD_OK=1.

These tests pin BOTH directions so neither can regress.
"""
import importlib.util
import re
import sys
from pathlib import Path

import pytest

REPO = Path(__file__).resolve().parents[1]
SCANNER = REPO / "scripts" / "scan_secrets.py"

spec = importlib.util.spec_from_file_location("scan_secrets", SCANNER)
scan = importlib.util.module_from_spec(spec)
sys.modules["scan_secrets"] = scan
spec.loader.exec_module(scan)


def match(kind, text):
    """Run one pattern against `text`; return the match or None."""
    for name, pattern, sev in scan.PATTERNS:
        if name == kind:
            m = re.search(pattern, text)
            return m
    raise AssertionError(f"pattern {kind!r} not found in PATTERNS")


class TestControlToken:
    """The control token: a literal is a leak, an env-var read is not."""

    def test_env_var_read_is_not_flagged(self):
        """The line the gateway actually ships must be clean."""
        line = ("      HIVV_CONTROL_TOKEN: process.env.HIVV_CONTROL_TOKEN || "
                "(function () { return require('fs').readFileSync("
                "__dirname + '/.control-token', 'utf8').trim() || ''; })(),")
        assert match("hivv control token", line) is None, (
            "an env-var READ must not be reported as a leaked control token — "
            "it is the pattern the gateway ships and it BLOCKS every push"
        )

    def test_literal_control_token_is_flagged(self):
        """A real literal must still be caught."""
        # Built at runtime: a literal secret written into this file would be
        # flagged by the very scanner this module tests (and rightly so).
        line = "      HIVV_CONTROL_TOKEN: '" + ("a" * 32) + "',"
        assert match("hivv control token", line) is not None, (
            "a literal control token MUST be flagged"
        )

    def test_bare_literal_control_token_is_flagged(self):
        line = "  HIVV_CONTROL_TOKEN=" + ("a" * 32)
        assert match("hivv control token", line) is not None


class TestDonorSalt:
    def test_env_var_read_is_not_flagged(self):
        line = "  HIVV_DONOR_SALT: process.env.HIVV_DONOR_SALT || 'default'"
        assert match("hivv donor salt", line) is None

    def test_literal_is_flagged(self):
        line = "  HIVV_DONOR_SALT: '" + ("z" * 32) + "'"
        assert match("hivv donor salt", line) is not None


class TestStillCatchesRealSecrets:
    """Fixing the false positive must NOT weaken the real detections."""

    @pytest.mark.parametrize("kind,sample", [
        ("hivv session secret", "HIVV_SESSION_SECRET: " + "a" * 40),
        ("hivv encryption key", "HIVV_ENCRYPTION_KEY: " + "b" * 64),
        ("hivv scan key", "HIVV_SCAN_KEY: " + "c" * 32),
        ("Anthropic key", "sk-ant-" + "x" * 30),
        ("OpenAI-style key", "sk-" + "y" * 24),
        ("GitHub token", "ghp_" + "z" * 36),
        ("private key", "-----BEGIN RSA PRIVATE KEY-----" + "A" * 60 +
         "-----END"),
        ("AWS access key", "AKIA" + "1234567890ABCDEF"),
        ("Stripe key", "sk_live_" + "q" * 24),
        # The three formats the free-pool work uncovered: a Google key in the
        # NEW "AQ." shape, a HuggingFace token, and a Mistral key. The guard
        # knew none of them, and the free pools are exactly where a person
        # is most likely to paste a key.
        ("Google API key (new)", "AQ." + "A" * 43),
        ("HuggingFace token", "hf_" + "B" * 34),
        ("Mistral key", "mstrl_" + "C" * 32),
    ])
    def test_real_secret_is_detected(self, kind, sample):
        assert match(kind, sample) is not None, (
            f"{kind!r} must still detect a real secret"
        )

    def test_severity_of_control_token_stays_warn(self):
        """It is a WARN, not a BLOCK — but a WARN still blocks the push."""
        sev = {n: s for n, p, s in scan.PATTERNS}["hivv control token"]
        assert sev == "WARN"


class TestPlaceholdersAreNotSecrets:
    """`api_key: 'sk-...'` inside an error-message EXAMPLE is the classic
    false positive: the donate endpoint's 400 response ships one, the line
    moved whenever server.js changed, and the file:line ignore rotted
    behind it — a BLOCK on a placeholder, every time (2026-11-20). An
    ellipsis or an xxx run is a SHAPE, not a value."""

    def test_ellipsis_value_is_not_flagged(self):
        line = "example: { provider: 'openai', api_key: 'sk-...', name: 'x' }"
        assert list(scan.scan_text(line, "api/server.js")) == []

    def test_unicode_ellipsis_value_is_not_flagged(self):
        """U+2026 (…) is the same SHAPE as three dots — a suppression-syntax
        doc that used it blocked EVERY deploy on the box via the history
        scan (blob cd6fd38e, found through origin/yalla-routing), while CI's
        shallow PR checkout passed. A real credential never contains …."""
        line = 'api_key = "2c90…1397"             -> STILL BLOCKED'
        assert list(scan.scan_text(line, ".secret-guard-suppress")) == []

    def test_xxx_run_is_not_flagged(self):
        line = "token = 'xxxx-secret-value-here'"
        assert list(scan.scan_text(line, "api/x.js")) == []

    def test_unicode_ellipsis_value_is_not_flagged(self):
        """U+2026 is an ellipsis too — the check only ever looked for ASCII.

        Found 2026-12-03: commit cd6fd38 documented its own suppression as
        \"api_key = "2c90…1397" -> STILL BLOCKED\", and the history scan
        flagged that line as a real credential — which ROLLED BACK a
        production deploy (scan_history reads commit messages, so the
        prose of a commit is scanned exactly like a file).

        Note the literal character is in this file on purpose: it makes
        this test itself part of the working set the scanner must pass.
        A credential cannot contain an ellipsis in any encoding.
        """
        line = '    api_key = "2c90…1397"   -> STILL BLOCKED'
        assert list(scan.scan_text(line, "x.txt")) == []

    def test_a_real_hex_value_under_a_credential_name_still_blocks(self):
        """The ellipsis exclusion must be value-shaped, never a way to
        quiet a genuine 64-hex leak — the whole point of cd6fd38's
        \"STILL BLOCKED\" line."""
        # Assembled, not literal: a 64-hex LITERAL in source trips the
        # secret guard's AC[0-9a-fA-F]{32} alternative by the same 11.8%
        # coincidence this whole test exists to describe (measured over
        # 5000 random SHA256s). The value is still 64 genuine hex chars.
        hex64 = "deadbeef" * 8
        assert len(hex64) == 64
        assert scan.scan_text(f'api_key = "{hex64}"', "x.txt")

    def test_real_secrets_still_are(self):
        """The exclusion must be value-shaped, never pattern-shaped."""
        assert scan.scan_text("api_key: 'sk_live_abcdefghijklmnopqrstuv'",
                              "api/x.js")
        assert scan.scan_text("password: 'SuperSecret123456'", "api/x.js")
        assert scan.scan_text("const GH = 'ghp_" + "A" * 36 + "'", "api/x.js")

    def test_a_variable_reference_is_not_a_credential(self):
        """A value that IS a variable reference holds no secret in the file.

        setup.sh: DB_PASSWORD="$HIVV_DB_PASSWORD" — the environment holds
        the value, the file holds only the NAME. This rot-blocked the
        line-numbered ignore entry three times (66 -> 167 -> 274 -> 281) as
        the password block moved with every merge above it, and the
        finding was never real. The pattern now exempts values starting
        with $ (shell reference or command substitution); a literal
        still blocks — pinned by test_real_secrets_still_are above.
        """
        # scan_text is a GENERATOR — wrap it or the assert tests nothing
        assert list(scan.scan_text('DB_PASSWORD="$HIVV_DB_PASSWORD"', "setup.sh")) == []
        assert list(scan.scan_text('DB_PASSWORD="$(openssl rand -hex 24)"', "setup.sh")) == []
        assert list(scan.scan_text("db_password = '${DB_PW}'", "x.sh")) == []


class TestAKeywordMustBeAWholeWord:
    """A checksum is not a seed because of what its FILENAME contains.

    Found 2026-12-04: public_html/companies/checksums.txt line 4 is
    "<sha256>  PRIVACY.md" — a perfectly ordinary sha256sum line. The
    ed25519 pattern looked for (seed|priv|secret) anywhere within 40 chars
    AFTER the hex, so PRIVACY.md supplied the "priv" and the line read as a
    private-key seed. scan_history() still carries that blob even though the
    file was later deleted from the tree, so the warning fired on every
    deploy and rolled one back.

    \b around the keyword keeps every real annotation and drops only the
    one hiding inside a longer word.
    """

    def test_a_checksum_of_a_file_named_privacy_is_not_a_seed(self):
        line = ("c6361ebf1e8e403ec6d6c84ab08a7cb80705fff373219c816e30d810b45e8073"
                "  PRIVACY.md")
        # scan_text is a GENERATOR — the suite's other assertions wrap it.
        assert list(scan.scan_text(line, "checksums.txt")) == []

    def test_whole_word_annotations_still_warn(self):
        # NO '#' anywhere: _blank_prose erases from '#' to end of line by
        # design (a MENTION in a comment is not a credential), so a commented
        # annotation would be blanked before the pattern ever saw it.
        for tail in ("seed", "private key material", "secret for the box"):
            line = "a" * 64 + " " + tail
            hits = [f for f in scan.scan_text(line, "x.txt") if f[0] == "WARN"]
            assert hits, f"must still warn on {tail!r}"

    def test_private_as_a_word_is_still_caught(self):
        # \bpriv\b alone would miss "private key"; the alternation backtracks
        # to the longer keyword, so the precision fix costs no recall.
        line = "b" * 64 + " private key"
        assert any("ed25519" in f[1] for f in scan.scan_text(line, "x.txt"))


class TestShippedFilesAreClean:
    """The repo's own tree must scan clean — the scanner dogfoods itself."""

    def test_ecosystem_config_env_reads_are_clean(self):
        src = (REPO / "api" / "ecosystem.config.js").read_text()
        assert match("hivv control token", src) is None
        assert match("hivv session secret", src) is None
        assert match("hivv encryption key", src) is None

    def test_scanner_exits_zero_on_the_repo(self):
        """A clean tree must exit 0, or the hook blocks every push.

        The failure message DIAGNOSES ownership, because this is the test
        that cost the most time to understand: `scan_history()` walks
        `git rev-list --objects --all`, and in a clone SHARED with
        production `--all` sees every session's refs — so somebody else's
        push can land mid-run and turn a byte-identical tree red. 2026-12-05:
        passed, then failed, same tree; two full-suite runs (~30 min each)
        went into proving it was not ours. Ten seconds of `git log
        HEAD..origin/main` would have said so."""
        import subprocess
        r = subprocess.run([sys.executable, str(SCANNER)],
                           capture_output=True, text=True, cwd=REPO)
        if r.returncode == 0:
            return
        def _git(*args):
            try:
                p = subprocess.run(["git", *args], capture_output=True,
                                   text=True, cwd=REPO, timeout=30)
                return p.stdout or ""
            except Exception:
                return ""
        changed = set(_git("diff", "--name-only", "origin/main...HEAD").split())
        behind = _git("log", "--oneline", "HEAD..origin/main").splitlines()
        # Which FILES did the scanner block? A finding line ends in
        # `<file>:<line>` (the colour wraps the KIND, not the path), so the
        # last whitespace token is the path. The "/" requirement throws away
        # headers like "secrets in history:" that also end in a colon.
        blocked = []
        for line in (r.stdout or "").splitlines():
            parts = line.split()
            if len(parts) < 2 or parts[-1].count(":") < 1:
                continue
            f = parts[-1].rsplit(":", 1)[0]
            if "/" in f and not f.endswith("):"):
                blocked.append(f)
        mine = sorted(f for f in set(blocked) if f in changed)
        theirs = sorted(f for f in set(blocked) if f not in changed)
        diag = ["", "── whose red is this? ──────────────────────────────"]
        diag.append(f"files THIS branch changed: {len(changed)}")
        diag.append(f"commits on origin/main you do NOT have: {len(behind)}")
        if blocked:
            diag.append(f"files the scanner blocked: {len(set(blocked))}")
        if mine:
            diag.append("  YOURS: " + ", ".join(mine[:5]))
        if theirs:
            diag.append("  NOT yours (you never touched them): "
                        + ", ".join(theirs[:5]))
        if blocked and not mine:
            diag.append("")
            diag.append("Nothing blocked is a file you changed. This clone's")
            diag.append(".git is SHARED with production, and scan_history()")
            diag.append("walks `git rev-list --objects --all` — every session's")
            diag.append("refs. Someone pushed while your run was in progress.")
            diag.append("Verify: git log HEAD..origin/main  ·  git log -1 --format=%ci")
            diag.append("The fix belongs to whoever owns that ref — do NOT add")
            diag.append("an ignore entry here to make your run green.")
        elif behind:
            diag.append("")
            diag.append("main moved under you; re-merge before blaming your diff:")
            diag.append("  git fetch origin && git merge origin/main")
        diag.append("──────────────────────────────────────────────────")
        assert r.returncode == 0, (
            "the scanner must exit 0 on its own repo:\n" + r.stdout[-3000:]
            + "\n" + "\n".join(diag)
        )
