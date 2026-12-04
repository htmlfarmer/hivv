"""S7 — donor spend controls (HIVV_BACKLOG §S7): pins for what the node
tests cannot see from outside.

"Nobody donates a key they cannot cap." Before S7 a donor had hour + day
caps (K2) but no MONTH ceiling, no model deny-list, and no way to watch
the spend. The node tests (api/tests/key-spend.test.js) prove the math and
the gate; these pins prove the wiring: the migration, the donate door, the
usage door, and that the deny survives the K1 model-pin fallback.
"""
from __future__ import annotations

from pathlib import Path

REPO = Path(__file__).resolve().parents[1]
MIG = REPO / "api" / "migrations" / "053_ai_key_spend_controls.sql"
SERVER = REPO / "api" / "server.js"
DONATION = REPO / "api" / "lib" / "key-donation.js"
PROVIDERS = REPO / "api" / "lib" / "providers.js"
ROUTER = REPO / "api" / "lib" / "router.js"


# ── the migration ──────────────────────────────────────────────────────────

def test_migration_053_exists_and_is_the_next_free_number():
    nums = sorted(int(p.name.split("_", 1)[0]) for p in
                  (REPO / "api" / "migrations").glob("*.sql"))
    assert 53 not in nums[:-1] or nums.count(53) <= 1, "053 must not collide"
    assert MIG.is_file(), "migration 053 is the S7 schema half"
    # every migration number appears at most once (the 015 lesson) — 053 is
    # claimed by THIS file or by nothing
    assert nums.count(53) == 1, f"053 claimed {nums.count(53)} times"


def test_migration_053_is_idempotent():
    # deploy re-runs CHANGED migrations (K4.2 lesson) — everything guarded
    src = MIG.read_text(encoding="utf-8")
    for col in ("max_tokens_per_month", "model_deny", "usage_token"):
        assert f"ADD COLUMN IF NOT EXISTS {col}" in src, col
    assert "CREATE UNIQUE INDEX IF NOT EXISTS idx_ai_keys_usage_token" in src
    # partial index: rows WITHOUT a token must not collide on NULL... the
    # WHERE clause is what makes many NULLs legal under a unique index
    assert "WHERE usage_token IS NOT NULL" in src


# ── the donate door ────────────────────────────────────────────────────────

def test_donate_passes_the_new_caps_through():
    src = SERVER.read_text(encoding="utf-8")
    assert "max_tokens_per_month, model_deny } = req.body" in src
    assert "max_tokens_per_day, max_tokens_per_month, model_deny }" in src, (
        "validateDonation must receive the new fields or they are dead params")
    assert "max_tokens_per_month, model_deny, usage_token)" in src, (
        "the INSERT must persist the new columns")
    assert "usage_token: usageToken" in src
    assert "usage_url:" in src, "the donor is told WHERE to look"


def test_usage_door_is_read_only_and_token_shaped():
    src = SERVER.read_text(encoding="utf-8")
    start = src.index("app.get('/api/keys/usage'")
    end = src.index("app.post('/api/keys/deactivate'")
    door = src[start:end]
    assert "app.post" not in door, "the usage door must never write"
    assert "isUsageToken(token)" in door, "shape-check before the query"
    assert "WHERE k.usage_token = $1" in door, "parameterised — the token is never interpolated"
    assert "key_value" not in door, "no key material in the response"
    assert "keyDonation.keyWindowSnapshot" in door, "live windows ride along"
    assert "no database (local install)" in door, "local-first: pool null must not throw"


def test_donate_mints_the_token_and_returns_it_once():
    src = SERVER.read_text(encoding="utf-8")
    assert "const usageToken = keyDonation.newUsageToken();" in src
    donate = src[src.index("app.post('/api/keys/donate'"):]
    # the token rides the SUCCESS response, not the log line
    assert "usage_token" in donate.split("res.json", 1)[1][:600]
    assert "console.log(`[KEYS]" not in donate.split("res.json", 1)[1][:600], (
        "the token must never be logged")


# ── the enforcement wiring ─────────────────────────────────────────────────

def test_key_candidates_denies_in_the_fallback_too():
    """THE K1 TRAP: the fallback relaxes the model PIN. If it did not also
    re-apply the deny, a denied model would be served the moment the pin
    fell away — the gate would be decorative."""
    src = ROUTER.read_text(encoding="utf-8")
    assert "const denied = (k) => keyDonation.keyDeniedModel(k.key, preferredModel);" in src
    assert "if (denied(k)) {return false;}" in src, "primary filter"
    assert "!denied(k));" in src, "fallback filter — the one that matters"
    # and the fallback's comment must say so, so nobody 'simplifies' it away
    assert "never relaxes a deny" in src or "never relaxes a deny." in src


def test_aikey_maps_the_new_columns():
    src = PROVIDERS.read_text(encoding="utf-8")
    assert "this.maxTokensPerMonth = config.max_tokens_per_month;" in src
    assert "this.modelDeny = String(config.model_deny" in src
    assert "this.usageToken = config.usage_token || null;" in src


def test_key_denied_compares_lowercased():
    src = DONATION.read_text(encoding="utf-8")
    assert "key.modelDeny.includes(String(model).toLowerCase())" in src
    assert "MAX_DENY_ENTRIES" in src
