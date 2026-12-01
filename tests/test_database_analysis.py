"""Database analysis — the laws, pinned where the deploy gate can see them.

WHAT BROKE (2026-11-30, reported by a human reading /database.html):

    problems          page said 0   count(*) said 8
    tasks             page said 0   count(*) said 7
    contributions     page said 0   count(*) said 10
    votes             page said 0   count(*) said 2
    problem_activity  page said 0   count(*) said 8

The page rendered pg_stat_user_tables.n_live_tup — a VACUUM/ANALYZE estimate
— as if it were a count. All five tables have last_analyze / last_autoanalyze
/ last_vacuum / last_autovacuum NULL: never maintained, under autovacuum's
50-row analyze threshold, no writes since their relation counters last
zeroed. The estimate therefore reads 0 forever while real rows sit there.
database-routes.js also had `row_count: counts[n] ?? 0`, which turns a
MISSING statistic into a confident zero — the same sin in one more place.

THE LAWS:

  1. NO DATA IS NOT ZERO. A count that was not measured is null WITH A
     REASON, in the engine, in the route and in the markup.
  2. EVERY NUMBER SAYS HOW IT WAS MADE (kind: exact | estimate | null).
  3. IDENTIFIERS CANNOT BE INJECTED — the whitelist is the policy,
     assertIdentifier() is the belt.
  4. THE ANALYSIS IS READ-ONLY AND CATALOG-BASED — the only statement that
     reads a table is the counting one, and it is size-gated.
  5. LOCAL-FIRST: no Postgres is a valid configuration, so the doors say so
     instead of throwing on a null pool.

Run: python3 -m pytest tests/test_database_analysis.py -q
"""
import json
import re
import subprocess
from pathlib import Path

REPO = Path(__file__).resolve().parents[1]
ROUTE = REPO / "api" / "routes" / "database-routes.js"
LIB = REPO / "api" / "lib" / "db-analysis.js"
PAGE = REPO / "public_html" / "database.html"


def read(p):
    return Path(p).read_text(encoding="utf-8")


def node_raw(js):
    out = subprocess.run(["node", "-e", js], cwd=str(REPO),
                         capture_output=True, text=True, timeout=60)
    return out.returncode, out.stdout + out.stderr


def node(js):
    """Run a JS expression against the zero-dependency engine (house pattern)."""
    rc, msg = node_raw(js)
    assert rc == 0, "node -e failed:\n%s" % msg
    return msg.strip()


def expect_refusal(js):
    """The builder must REJECT this — and for the documented reason, not by
    crashing for whatever else happened to be wrong (a test that passes on
    any failure is not a test)."""
    rc, msg = node_raw(js)
    assert rc != 0, "accepted input that should have been refused: %s" % js
    assert "refusing SQL for a non-identifier" in msg, msg


def code_only(src):
    """Executable lines — never the comments.

    The comment-vs-test trap has bitten this repo FOUR times (PUSHLOG): a test
    matching its own explanation, or a test failing on a comment that DESCRIBES
    the very rule it enforces. Assert against code only. Only used on files
    whose string literals contain no '//'.
    """
    out = []
    for ln in src.splitlines():
        s = ln.strip()
        if s.startswith("//") or s.startswith("*") or s.startswith("/*"):
            continue
        if "//" in ln:
            ln = ln.split("//", 1)[0]
        out.append(ln)
    return "\n".join(out)


def engine(expr):
    js = "const d = require('./api/lib/db-analysis.js'); console.log(JSON.stringify(%s));" % expr
    return json.loads(node(js))


# ── 1. THE BUG ITSELF: an unmeasured count must never become 0 ─────────────

def test_the_reported_bug_now_comes_back_null_not_zero():
    """size 32 kB, estimate 0, never analyzed — the exact state those five
    tables were in. It used to print 0; it must now say unknown."""
    r = engine("d.decideRows({sizeBytes:32000, exact:null, estimate:0, "
               "everMaintained:false})")
    assert r["value"] is None, "an unmeasured count came back as %r — that IS the bug" % r["value"]
    assert r["kind"] is None
    assert r["stats_stale"] is True
    assert r["reason"], "an unknown must come with a reason, not just a null"


def test_a_measured_count_is_reported_as_exact():
    r = engine("d.decideRows({sizeBytes:32000, exact:8, estimate:0, "
               "everMaintained:false})")
    assert r["value"] == 8 and r["kind"] == "exact"


def test_a_refreshed_estimate_is_labelled_an_estimate():
    r = engine("d.decideRows({sizeBytes:500*1024*1024, exact:null, estimate:999, "
               "everMaintained:true})")
    assert r["value"] == 999 and r["kind"] == "estimate", \
        "a big maintained table may report an estimate, but it must be LABELLED"


def test_a_too_large_table_with_stale_stats_is_unknown():
    r = engine("d.decideRows({sizeBytes: 400*1024*1024, exact:null, estimate:0, "
               "everMaintained:false})")
    assert r["value"] is None and r["stats_stale"] is True


def test_number_null_is_not_zero():
    """Number(null) === 0 in JS. num() is what stops a missing statistic
    becoming a confident count."""
    assert engine("d.num(null)") is None
    assert engine("d.num(undefined)") is None
    assert engine("d.num('')") is None
    assert engine("d.num('0')") == 0
    assert engine("d.num('42')") == 42
    assert engine("d.num('257644')") == 257644, "bigint strings from pg must survive"


# ── 2. THE HEALTH FLAGS ARE MEASURED CLAIMS ────────────────────────────────

def test_never_analyzed_is_flagged():
    flags = engine("d.healthFlags({rows:{value:8,kind:'exact'}, stats:{"
                   "last_analyze:null,last_autoanalyze:null,"
                   "last_vacuum:null,last_autovacuum:null,n_live_tup:0,"
                   "n_dead_tup:0,seq_scan:0,idx_scan:0}})")
    codes = [f["code"] for f in flags]
    assert "never_analyzed" in codes, codes


def test_a_measured_empty_table_is_empty_not_unknown():
    flags = engine("d.healthFlags({rows:{value:0,kind:'exact'}, stats:{"
                   "last_analyze:'2026-01-01', last_autoanalyze:null,"
                   "last_vacuum:'2026-01-01', last_autovacuum:null,"
                   "n_live_tup:0,n_dead_tup:0,seq_scan:0,idx_scan:0}})")
    codes = [f["code"] for f in flags]
    assert "empty" in codes and "rows_unknown" not in codes, codes


def test_a_healthy_table_says_so():
    flags = engine("d.healthFlags({rows:{value:9000,kind:'exact'}, stats:{"
                   "last_analyze:'2026-01-01', last_autoanalyze:null,"
                   "last_vacuum:'2026-01-01', last_autovacuum:null,"
                   "n_live_tup:9000,n_dead_tup:10,seq_scan:5,idx_scan:500}})")
    assert [f["code"] for f in flags] == ["healthy"], flags


def test_dead_tuple_pressure_is_flagged_with_its_numbers():
    flags = engine("d.healthFlags({rows:{value:5000,kind:'exact'}, stats:{"
                   "last_analyze:'2026-01-01', last_autoanalyze:null,"
                   "last_vacuum:null, last_autovacuum:null,"
                   "n_live_tup:4000,n_dead_tup:2000,seq_scan:5,idx_scan:500}})")
    bloat = [f for f in flags if f["code"] == "bloat_risk"]
    assert bloat, [f["code"] for f in flags]
    assert "2000" in bloat[0]["message"], bloat[0]


def test_every_flag_carries_a_human_message():
    flags = engine("d.healthFlags({rows:{value:null,kind:null,stats_stale:true,"
                   "reason:'never analyzed'}, stats:{}})")
    assert flags, "a table with a problem produced no flags at all"
    for f in flags:
        assert f["message"].strip(), f
        assert f["level"] in ("ok", "info", "warn"), f


def test_freshness_age_of_nothing_is_null_not_zero():
    assert engine("d.ageDays(null)") is None, \
        "no measured timestamp must not read '0 days ago' (= modified today)"
    assert engine("d.ageDays(Date.now()/1000 - 45*86400)") == 45


# ── 3. IDENTIFIERS CANNOT BE INJECTED ──────────────────────────────────────

def test_sql_builders_refuse_non_identifiers():
    for bad in ["problems; DROP TABLE users",
                "hivv_incidents WHERE true",
                'x") OR 1=1--',
                "",
                "hivv-events"]:
        q = json.dumps(bad)
        expect_refusal("require('./api/lib/db-analysis.js').assertIdentifier(%s)" % q)
        expect_refusal("require('./api/lib/db-analysis.js').sizeStatsSQL([%s])" % q)
        expect_refusal("require('./api/lib/db-analysis.js').activitySQL([%s], {})" % q)


def test_the_time_column_is_checked_too():
    expect_refusal("require('./api/lib/db-analysis.js')"
                   ".activitySQL(['problems'], {'problems': 'created_at; DROP TABLE x'})")


def test_real_identifiers_are_accepted():
    engine("d.assertIdentifiers(['problems','hivv_honey_events','votes'])")


# ── 4. THE QUERIES ARE CATALOG-ONLY, AND COUNTING IS GATED ─────────────────

def _fn_body(src, fn):
    return src.split("function " + fn + "(", 1)[1].split("\nfunction ", 1)[0]


def test_only_activity_reads_tables_and_it_is_size_gated():
    src = read(LIB)
    assert "COUNT_EXACT_MAX_BYTES" in src
    # the four catalog builders must never read a table — only count() may.
    for fn in ("sizeStatsSQL", "columnsSQL", "pkSQL", "indexesSQL"):
        # comments included: the NEXT function's leading comment is part of a
        # naive body split, and it talks about count(*) all day.
        assert "count(" not in code_only(_fn_body(src, fn)), fn + " must not read table data"
    assert "count(*)" in code_only(_fn_body(src, "activitySQL")), \
        "the activity query must count rows"


def test_every_parameterised_query_passes_names_as_a_bound_array():
    src = read(LIB)
    for fn in ("sizeStatsSQL", "columnsSQL", "pkSQL", "indexesSQL"):
        body = src.split("function " + fn + "(", 1)[1].split("\nfunction ", 1)[0]
        assert "ANY($1::text[])" in code_only(body), \
            fn + " must bind names, not interpolate them"


def test_activity_sql_only_names_whitelisted_tables():
    sql = engine("d.activitySQL(['problems','votes'], "
                 "{'problems':'created_at','votes':'created_at'})")
    assert sql.count("count(*)") == 2
    assert "FROM problems" in sql and "FROM votes" in sql
    assert "$1" not in sql, "interpolated identifiers are checked, not bound"


def test_the_count_is_one_pass_with_the_freshness_span():
    """Two scans of a 47 MB table would be waste; one pass asks both."""
    sql = engine("d.activitySQL(['hivv_honey_events'], "
                 "{'hivv_honey_events':'created_at'})")
    assert sql.count("count(*)") == 1 and sql.count("max(") >= 1


def test_column_types_are_rendered_for_humans():
    assert engine("d.formatColumnType({data_type:'character varying',"
                  " character_maximum_length:255})") == "character varying(255)"
    assert engine("d.formatColumnType({data_type:'ARRAY', udt_name:'_int4'})") == "int4[]"
    assert engine("d.formatColumnType({data_type:'numeric', numeric_precision:10,"
                  " numeric_scale:2})") == "numeric(10,2)"
    assert engine("d.formatColumnType({data_type:'jsonb'})") == "jsonb"


# ── 5. THE ROUTE: same law, plus ordering and local-first ──────────────────

def test_the_route_never_falls_back_to_zero():
    src = code_only(read(ROUTE))
    assert "?? 0" not in src, "row_count: counts[n] ?? 0 is the bug, in one line"
    assert re.search(r"row_count:\s*t\.rows\.value", src), \
        "row_count must come straight from the measured decision"
    assert "count_kind" in src and "stats_stale" in src, \
        "a number must still say HOW it was measured"


def test_analysis_is_registered_before_the_catch_all():
    """router.get('/:table') would swallow '/analysis' and answer 403."""
    src = code_only(read(ROUTE))
    i_analysis = src.index("router.get('/analysis'")
    i_table = src.index("router.get('/:table'")
    i_tables = src.index("router.get('/tables'")
    assert i_analysis < i_table and i_tables < i_table, \
        "/analysis and /tables must be declared before the :table catch-all"


def test_every_door_is_local_first():
    """A clone with no PostgreSQL is a VALID install — say so, do not 500."""
    src = code_only(read(ROUTE))
    assert "noDatabase" in src
    assert src.count("if (!pool)") >= 3, \
        "every door must guard the null pool before it queries"
    assert "no_database: true" in src


def test_private_tables_stay_out_of_the_whitelist():
    src = code_only(read(ROUTE))
    for private in ("hivv_request_provenance", "hivv_review_registry",
                    "ai_keys", "usage_logs", "gateway_config"):
        assert private not in src, private + " must never reach the browser"


def test_the_whitelist_covers_the_time_columns_it_claims():
    src = code_only(read(ROUTE))
    block = src.split("const PUBLIC_TABLES", 1)[1].split("};", 1)[0]
    entries = re.findall(r"^\s*(\w+):\s*\{([^}]*)\}", block, re.M)
    assert entries, "the whitelist parsed as empty — the regex or the shape moved"
    for name, body in entries:
        assert "time:" in body, name + " declares no freshness column"
        assert "order:" in body and "desc:" in body


def test_the_analysis_is_read_only():
    src = code_only(read(ROUTE))
    for verb in ("INSERT ", "UPDATE ", "DELETE ", "DROP ", "TRUNCATE ", "ALTER "):
        assert verb not in src, "the browser must not be able to %s" % verb.strip()


# ── 6. THE TWO BUGS FOUND IN THIS FEATURE, PINNED ──────────────────────────

def test_hidden_counts_the_whitelist_not_the_public_schema():
    """The first draft called count(*) over the 'public' SCHEMA "public
    tables" and reported hidden = 0 while 83 tables were out of reach."""
    assert engine("d.hiddenCount(94, 11)") == 83
    assert engine("d.hiddenCount(11, 11)") == 0
    assert engine("d.hiddenCount(null, 11)") is None, "unknown total must not read as 0 hidden"
    assert engine("d.hiddenCount(94, null)") is None, \
        "an unknown whitelist must not manufacture a hidden count"


def test_the_db_summary_counts_user_tables_only():
    body = code_only(_fn_body(read(LIB), "dbSummarySQL"))
    assert "tables_total" in body
    assert "nspname = 'public'" not in body, \
        "counting the public SCHEMA is not counting the whitelist"


def test_the_route_anchors_public_to_the_whitelist():
    src = code_only(read(ROUTE))
    assert re.search(r"pubCount\s*=\s*names\.length", src), \
        "'public' must mean whitelisted, by construction"
    assert re.search(r"tables_public:\s*pubCount", src), \
        "the wire field must carry that number, not a schema count"


def test_the_page_asks_for_the_analysis():
    src = read(PAGE)
    assert "/api/database/analysis" in src
    assert "loadAnalysis" in src
