#!/usr/bin/env python3
"""Password reset — recovery codes, because this stack has no email pipe.

The design, pinned at every layer that could quietly break it:

  · registration shows a recovery CODE ONCE and stores only its sha256
  · POST /api/auth/reset-password: username + code + new password, ONE
    generic 401 for every wrong half (no user enumeration), rate-limited
    like login
  · a successful reset ROTATES the code and kills every session — a reset
    that left old sessions alive would not be a reset
  · POST /api/auth/recovery-code rotates your own, behind requireAuth
  · both UIs surface it: bee.html shows the code at register (+ rotate),
    the dashboard gate has the forgot-password form

Why source-shape pins rather than a live behavioral run: the endpoints sit
behind authLimiter (10 requests / 15 minutes, ONE shared counter across
login+register+reset) — a gate that spends that budget races every other
auth test in the suite, and a test that can only pass in one configuration
is a test waiting to block a deploy. The end-to-end path is smoke-checked
live after deploy instead.

Run: python3 -m pytest tests/test_password_reset.py -q
"""

from __future__ import annotations

from pathlib import Path

REPO = Path(__file__).resolve().parents[1]
SERVER = REPO / "api" / "server.js"


def _src() -> str:
    return SERVER.read_text(encoding="utf-8", errors="replace")


# ── the storage ────────────────────────────────────────────────────────────

def test_migration_adds_the_column():
    mig = REPO / "api" / "migrations" / "057_user_recovery_codes.sql"
    assert mig.exists(), "the recovery-code migration must exist"
    body = mig.read_text(encoding="utf-8")
    assert "ALTER TABLE users ADD COLUMN IF NOT EXISTS recovery_code_hash" in body
    # nullable on purpose — old accounts have no code until they rotate one
    assert "VARCHAR(256)" not in body and "recovery_code_hash VARCHAR(255)" in body


def test_register_stores_a_hash_and_returns_the_code_once():
    src = _src()
    assert "function _genRecoveryCode()" in src
    assert "function _hashRecoveryCode(" in src
    # sha256 only — the plaintext code never reaches the database
    assert "createHash('sha256')" in src.split("function _hashRecoveryCode(")[1][:300]
    # the INSERT carries the HASH, not the code
    register = src.split("app.post('/api/auth/register'")[1].split("app.post('/api/auth/login'")[0]
    assert "recovery_code_hash" in register, "register must store the hash"
    assert "_hashRecoveryCode(recoveryCode)" in register
    # and the RESPONSE carries the code — once, and only on success
    assert "recovery_code: recoveryCode" in register


# ── the reset door ─────────────────────────────────────────────────────────

def test_reset_endpoint_is_rate_limited_and_generic():
    src = _src()
    assert "app.post('/api/auth/reset-password'" in src
    assert "app.use('/api/auth/reset-password', authLimiter)" in src, (
        "the code is a credential — the brute-force guard must cover it"
    )
    reset = src.split("app.post('/api/auth/reset-password'")[1].split("app.post('/api/auth/recovery-code'")[0]
    # ONE message for no-user / no-code / wrong-code: no enumeration
    assert reset.count("invalid username or recovery code") == 1
    assert "username already" not in reset and "no such" not in reset
    # constant-time compare of the HASHES
    assert "timingSafeEqual" in reset
    # password rules match register's
    assert "password must be at least 6 characters" in reset


def test_a_reset_rotates_the_code_and_kills_every_session():
    reset = _src().split("app.post('/api/auth/reset-password'")[1].split("app.post('/api/auth/recovery-code'")[0]
    # the old code must not survive the reset (single-use by rotation)
    assert "_hashRecoveryCode(rotated)" in reset
    # sessions die WITH the old password — both layers: DB rows and the
    # in-memory cache that would otherwise keep serving them
    assert "DELETE FROM sessions WHERE user_id" in reset
    assert "sessionCache.delete" in reset, "the in-memory session cache must be purged too"
    # bcrypt, same cost as register
    assert "bcrypt.hash(String(new_password), 12)" in reset


def test_rotate_is_behind_auth():
    src = _src()
    rotate = src.split("app.post('/api/auth/recovery-code'")[1][:600]
    assert "requireAuth" in rotate.split("\n")[0], "rotating a credential needs a session"
    assert "_hashRecoveryCode(rotated)" in rotate
    # it is mounted on the limiter too
    assert "app.use('/api/auth/recovery-code', authLimiter)" in src


# ── the UIs ────────────────────────────────────────────────────────────────

def test_dashboard_gate_has_the_forgot_password_form():
    page = (REPO / "public_html" / "hivv-dashboard.html").read_text(encoding="utf-8", errors="replace")
    assert "showResetForm" in page and "doResetPassword" in page
    assert "/api/auth/reset-password" in page
    for field in ("reset-username", "reset-code", "reset-password"):
        assert field in page, field
    # the NEW code after a reset is written with textContent (data, not markup)
    ok_block = page.split("window.doResetPassword")[1][:2000]
    assert "textContent" in ok_block


def test_account_page_surfaces_the_code_at_register_and_allows_rotate():
    page = (REPO / "public_html" / "bee.html").read_text(encoding="utf-8", errors="replace")
    assert "data.recovery_code" in page, "register must show the code it just minted"
    assert "showRecoveryCode" in page
    assert "/api/auth/recovery-code" in page, "rotate must be reachable from the UI"
    # the code lands via textContent, never innerHTML
    box = page.split("function showRecoveryCode")[1][:400]
    assert "textContent" in box
