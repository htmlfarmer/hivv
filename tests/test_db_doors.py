#!/usr/bin/env python3
"""The database-backed doors must contain VALID SQL, not just plausible SQL.

THE BUG THIS GUARDS AGAINST (2026-12-02, mine, live on production)
-------------------------------------------------------------------
While adding a local-first guard to the public activity door I replaced a
block of server.js whose oldString included the line "FROM usage_logs u"
and whose newString did not. The result still LOOKED like a query:

    SELECT u.model, ..., p.display_name AS provider
    LEFT JOIN ai_providers p ON u.provider_id = p.id     <- no FROM

pool.query threw, the handler's catch returned 500 — and that catch had
NO console.error, so nothing appeared in the log either. The cockpit's
ticker and its activity feed were both dead on the live site, and the first
sign of it was someone running curl.

Two things let it through:

  1. the integration test only exercises the NO-DATABASE path, where the
     !pool guard short-circuits BEFORE the query — so the broken branch was
     never executed;
  2. the failure was silent — a catch that cannot fail loudly is a failure
     that stays.

So this file checks the SQL as TEXT: it runs on every platform with no
database and no gateway, and it would have caught this at commit time.
"""
import re
from pathlib import Path

REPO = Path(__file__).resolve().parents[1]
SRC = (REPO / "api" / "server.js").read_text(encoding="utf-8")
TICK = chr(96)   # a backtick, spelled out so nothing here can trip on it


def _backtick_queries(src):
    """Every pool.query( <backtick> ... <backtick> ) template — the shape the
    database-backed doors use."""
    pat = r"pool\.query\(\s*" + TICK + r"([^" + TICK + r"]*)" + TICK
    return [m.group(1) for m in re.finditer(pat, src, re.S)]


def test_we_are_actually_looking_at_the_doors():
    qs = _backtick_queries(SRC)
    assert len(qs) >= 10, "expected the doors' queries, found %d" % len(qs)


def _select_without_from(sql):
    s = " ".join(sql.split())
    return bool(re.match(r"^SELECT\b", s, re.I) and not re.search(r"\bFROM\b", s, re.I))


def test_every_select_names_a_table():
    """A SELECT with no FROM is not a query — it is a syntax error waiting to
    throw inside a catch that may not log. This is the check that would have
    caught the activity-door regression at commit time."""
    # Canary first: the detector must be able to go red, or a green run here
    # proves nothing about the file it reads.
    assert _select_without_from("SELECT u.model, p.name LEFT JOIN x ON y"), \
        "canary: a SELECT with no FROM must be flagged"
    assert not _select_without_from("SELECT u.model FROM usage_logs u LEFT JOIN x ON y"), \
        "canary: a SELECT with a FROM must pass"

    bad = []
    for raw in _backtick_queries(SRC):
        if _select_without_from(raw):
            bad.append(" ".join(raw.split())[:140])
    assert not bad, "SELECT without FROM (a string edit dropped the table): " + " || ".join(bad)


def test_the_activity_query_names_its_table_before_it_joins():
    """The exact query that broke, pinned by shape: FROM must come first, or
    the JOIN has nothing to join against.

    THE TABLE MOVED (2026-12-17): the feed now reads hivv_request_provenance,
    the request ledger, because usage_logs never sees traffic that bypasses the
    router (the dial shim) — a morning of real requests and a feed frozen on
    yesterday. The SHAPE law is unchanged and still pinned here."""
    i = SRC.index("app.get('/api/public/activity'")
    marker = "pool.query(" + TICK
    q = SRC.index(marker, i) + len(marker)
    sql = SRC[q:SRC.index(TICK, q)]
    assert "FROM hivv_request_provenance" in sql, "the activity door lost its table"
    # The feed needs no JOIN any more (provenance carries provider as text),
    # but if one ever comes back it must still come AFTER the FROM.
    if "JOIN" in sql:
        assert sql.index("FROM") < sql.index("JOIN"), "FROM must precede the JOIN"


def test_the_public_counters_read_the_same_ledger_as_the_feed():
    """/api/public/status must count today from the table /api/public/activity
    lists from. Two ledgers on one page is a page that disagrees with itself."""
    status = SRC[SRC.index("app.get('/api/public/status'"):SRC.index("app.get('/api/public/activity'")]
    for needle in ("WHERE created_at > CURRENT_DATE",
                   "WHERE created_at > NOW() - INTERVAL '1 hour'",
                   "WHERE created_at > NOW() - INTERVAL '5 minutes'"):
        q = status.index(needle)
        block = status[:q]
        table = block[block.rindex("FROM") + 4:].split()[0]
        assert table == "hivv_request_provenance", (
            f"{needle!r} counts from {table}, the activity feed lists from "
            "hivv_request_provenance — the card and the ticker will disagree")


def test_the_public_token_counts_are_input_plus_output():
    """provenance's total_tokens column carries INPUT ONLY (buildRow), so any
    public token figure built from it under-reports by the whole output side."""
    status = SRC[SRC.index("app.get('/api/public/status'"):SRC.index("app.get('/api/public/activity'")]
    assert "SUM(input_tokens + output_tokens)" in status, "status tokens must sum both sides"
    assert "SUM(total_tokens)" not in status, "total_tokens is input-only — do not publish it"
    act = SRC[SRC.index("app.get('/api/public/activity'"):][:4000]
    assert "(input_tokens + output_tokens) AS tokens" in act, "the feed must sum both sides"


def test_the_activity_catch_logs_its_failure():
    """It returned a bare 500 with nothing in the log, so the cockpit's two
    panels were dead and nobody could tell why from the gateway output."""
    i = SRC.index("app.get('/api/public/activity'")
    body = SRC[i:i + 3000]
    assert "console.error('[ACTIVITY]" in body, "the catch must say why it failed"
    assert "activity_unavailable" in body, "the client still gets the stable error"
