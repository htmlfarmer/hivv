#!/usr/bin/env python3
"""tests/test_feedback_triage.py — THE FEEDBACK WATCHER.

`hivv submit` writes a row into hivv_feedback and used to STOP there. For
three weeks nothing read that table: thirty reports sat at status='open' —
a production outage, two open SECURITY findings, every deploy-hazard report —
because the only thing that could move a row was a human remembering to
PATCH it. The queue was invisible to humans too (the public door only ever
showed a caller their own rows).

This file pins the half that now exists:

  · the module: the queue view, the sweep, the strict verdict parser
  · law L1 — a machine may OPEN a report's status (open → reviewed) and
    never past it. The sweep writes `reviewed`, never `resolved`/`dismissed`.
  · law L2 — NO DATA IS NOT DATA: an unreadable board leaves the report alone
  · law L4 — the sweep is budgeted and never throws into a request
  · the server: the three doors are mounted, and the queue door is
    OPERATOR-GATED (deleting the gate check fails only this)
  · the CLI: hivv feedback --all / --reply / --triage / --stats

No network, no $HOME writes.
"""
import json
import os
import re
import subprocess
import sys
import unittest
from pathlib import Path

REPO = Path(__file__).resolve().parent.parent
API = REPO / "api"
CLI = REPO / "public_html" / "hivv-cli.py"
SERVER = API / "server.js"
MODULE = API / "lib" / "feedback-triage.js"


def _node(script: str, timeout=60):
    """Run a node script (cwd=api) and return its parsed JSON output."""
    env = dict(os.environ)
    # a fresh worktree has no node_modules — borrow the gateway's
    gw_nm = "/var/www/vhosts/hivv.org/api/node_modules"
    if not (API / "node_modules").exists() and os.path.isdir(gw_nm):
        env["NODE_PATH"] = gw_nm
    proc = subprocess.run(
        ["node", "-e", script],
        cwd=str(API), capture_output=True, text=True,
        timeout=timeout, env=env,
    )
    if proc.returncode != 0:
        raise AssertionError(f"node failed ({proc.returncode}): {proc.stderr[-3000:]}")
    out = proc.stdout.strip()
    if not out:
        raise AssertionError("node produced no output")
    try:
        return json.loads(out)
    except Exception:
        return out


class TestWatcherModule(unittest.TestCase):
    """The engine and its laws."""

    def test_the_module_exists_and_exports_the_doors(self):
        self.assertTrue(MODULE.exists(), "api/lib/feedback-triage.js is missing")
        out = _node(
            "const t=require('./lib/feedback-triage');"
            "console.log(JSON.stringify(Object.keys(t).sort()));"
        )
        for fn in ("queue", "sweep", "state", "inject", "start", "parseTriage", "composeReply"):
            self.assertIn(fn, out, f"the watcher does not export {fn}")

    def test_the_verdict_parser_is_strict(self):
        """L2: an answer we cannot read is NOT a verdict."""
        out = _node(
            "const t=require('./lib/feedback-triage');"
            "console.log(JSON.stringify({"
            "  garbage: t.parseTriage('probably fine'),"
            "  banana: t.parseTriage('CLASS: banana'),"
            "  empty: t.parseTriage(''),"
            "  good: t.parseTriage('CLASS: code-fix\\nSEVERITY: high\\nWHY: w\\nNEXT: n')"
            "}));"
        )
        self.assertIsNone(out["garbage"])
        self.assertIsNone(out["banana"])
        self.assertIsNone(out["empty"])
        self.assertEqual(out["good"]["cls"], "code-fix")
        self.assertEqual(out["good"]["severity"], "high")

    def test_the_closed_vocabulary(self):
        """A class outside the set is not a class."""
        out = _node(
            "const t=require('./lib/feedback-triage');"
            "console.log(JSON.stringify(t.TRIAGE_CLASSES));"
        )
        for cls in ("duplicate", "known", "code-fix", "needs-human", "question", "noise"):
            self.assertIn(cls, out)

    def test_every_class_gets_a_reply_a_human_can_read(self):
        out = _node(
            "const t=require('./lib/feedback-triage');"
            "const r={};"
            "for (const c of t.TRIAGE_CLASSES) r[c]=t.composeReply("
            "  {klass:c,severity:'high',why:'because',next:'do this'});"
            "r.dup=t.composeReply({duplicateOf:12});"
            "r.prop=t.composeReply({proposalId:'prop_x'});"
            "console.log(JSON.stringify(r));"
        )
        for cls in ("duplicate", "known", "code-fix", "needs-human", "question", "noise"):
            self.assertGreater(len(str(out.get(cls, ""))), 20,
                               f"class {cls} produced no usable reply")
        self.assertIn("#12", out["dup"])
        self.assertIn("prop_x", out["prop"])

    def test_law_l1_the_sweep_never_closes_a_report(self):
        """A machine may move open → reviewed. Never past it."""
        script = """
        const t = require('./lib/feedback-triage');
        const sqls = [];
        const row = {id: 7, type: 'bug', subject: 's', message: 'm', status: 'open',
                     created_at: new Date(Date.now() - 3600000).toISOString(), metadata: {}};
        const pool = { query: async (sql) => {
            sqls.push(String(sql));
            if (String(sql).includes('created_at <= NOW()')) return {rows: [row]};
            if (String(sql).includes("status IN ('open'")) return {rows: []};
            if (String(sql).includes('FROM hivv_proposals')) return {rows: []};
            return {rows: []};
        }};
        const router = { chatCompletion: async () => ({ ok: true, servedModel: 'm',
            data: {choices: [{message: {content: 'CLASS: code-fix\\nSEVERITY: high\\nWHY: w\\nNEXT: n'}}]} }) };
        t.inject({ pool, router });
        t.sweep({ reason: 'test' }).then((out) => {
            const upd = sqls.find(s => s.includes("SET status = 'reviewed'")) || '';
            console.log(JSON.stringify({
                swept: out.swept,
                wrote_reviewed: upd.includes("SET status = 'reviewed'"),
                wrote_resolved: /status\\s*=\\s*'resolved'/.test(upd),
                wrote_dismissed: /status\\s*=\\s*'dismissed'/.test(upd),
                errors: out.errors || [],
            }));
        });
        """
        out = _node(script)
        self.assertEqual(out["swept"], 1, "the sweep never triaged the report")
        self.assertTrue(out["wrote_reviewed"], "the sweep never wrote the reply")
        self.assertFalse(out["wrote_resolved"], "the sweep CLOSED a report — law L1")
        self.assertFalse(out["wrote_dismissed"], "the sweep DISMISSED a report — law L1")
        self.assertEqual(out["errors"], [])

    def test_law_l2_no_board_no_verdict_leaves_the_report_alone(self):
        script = """
        const t = require('./lib/feedback-triage');
        const sqls = [];
        const row = {id: 7, type: 'bug', subject: 's', message: 'm', status: 'open',
                     created_at: new Date(Date.now() - 3600000).toISOString(), metadata: {}};
        const pool = { query: async (sql) => {
            sqls.push(String(sql));
            if (String(sql).includes('created_at <= NOW()')) return {rows: [row]};
            if (String(sql).includes("status IN ('open'")) return {rows: []};
            if (String(sql).includes('FROM hivv_proposals')) return {rows: []};
            return {rows: []};
        }};
        const router = { chatCompletion: async () => ({ ok: false, error: 'no route' }) };
        t.inject({ pool, router });
        t.sweep({ reason: 'test' }).then((out) => {
            console.log(JSON.stringify({
                swept: out.swept,
                action: (out.rows[0] || {}).action,
                wrote_reviewed: sqls.some(s => s.includes("SET status = 'reviewed'")),
                recorded_attempt: sqls.some(s => s.includes('SET metadata = COALESCE')),
            }));
        });
        """
        out = _node(script)
        self.assertEqual(out["swept"], 0, "a board that could not answer still triaged")
        self.assertEqual(out["action"], "no-verdict")
        self.assertFalse(out["wrote_reviewed"], "the sweep wrote a verdict nobody gave")
        self.assertTrue(out["recorded_attempt"], "the failed attempt was not recorded")

    def test_law_l4_the_sweep_is_budgeted(self):
        out = _node(
            "const t=require('./lib/feedback-triage');"
            "console.log(JSON.stringify({"
            "  max: t.CFG.maxPerSweep, hour: t.CFG.maxPerHour,"
            "  enabled: t.CFG.enabled, board: t.CFG.boardSize"
            "}));"
        )
        self.assertGreater(out["max"], 0)
        self.assertGreater(out["hour"], 0)
        self.assertLessEqual(out["max"], out["hour"])
        self.assertTrue(out["enabled"], "the watcher ships disabled — the queue stays unread")

    def test_law_l6_local_first(self):
        """No database, no model — and the receipt says so instead of pretending."""
        out = _node(
            "const t=require('./lib/feedback-triage');"
            "t.inject({pool:null,router:null});"
            "t.sweep({reason:'test'}).then(o=>console.log(JSON.stringify(o)));"
        )
        self.assertEqual(out.get("skipped"), "no database")
        self.assertEqual(out.get("swept"), 0)

    def test_the_queue_door_reports_what_is_waiting(self):
        out = _node(
            "const t=require('./lib/feedback-triage');"
            "const pool={query:async(sql)=>{"
            "  const s=String(sql);"
            "  if(s.includes('GROUP BY 1, 2')) return {rows:[{status:'open',type:'bug',n:2}]};"
            "  if(s.includes(\"metadata->'triage'->>'cls' IS NULL\")&&s.includes('count(*)')) return {rows:[{n:2}]};"
            "  if(s.includes('LIMIT $4 OFFSET $5')) return {rows:[{id:1,type:'bug',status:'open',created_at:new Date().toISOString()}]};"
            "  return {rows:[]};"
            "}};"
            "t.inject({pool,router:null});"
            "t.queue({}).then(q=>console.log(JSON.stringify({ok:q.ok,waiting:q.waiting,items:q.items.length,summary:q.summary})));"
        )
        self.assertTrue(out["ok"])
        self.assertEqual(out["waiting"], 2)
        self.assertEqual(out["summary"]["by_status"]["open"], 2)
        self.assertEqual(out["items"], 1)


class TestServerWiring(unittest.TestCase):
    """The doors are mounted — and the queue door is operator-gated."""

    def test_the_server_mounts_the_three_doors(self):
        src = SERVER.read_text(encoding="utf-8", errors="replace")
        for door in ("app.get('/api/feedback/queue'",
                     "app.get('/api/feedback/triage'",
                     "app.post('/api/feedback/triage/run'"):
            self.assertIn(door, src, f"the server does not mount {door}")

    def test_the_queue_door_is_operator_gated(self):
        """Deleting the gate check must fail only this."""
        src = SERVER.read_text(encoding="utf-8", errors="replace")
        start = src.index("app.get('/api/feedback/queue'")
        block = src[start:start + 700]
        self.assertIn("_canModerateFeedback", block,
                      "the queue door is not gated — every report is public")
        self.assertIn("403", block)

    def test_the_sweep_trigger_is_stricter_than_the_read_doors(self):
        """It spends model calls: loopback or control token, never a session."""
        src = SERVER.read_text(encoding="utf-8", errors="replace")
        start = src.index("app.post('/api/feedback/triage/run'")
        block = src[start:start + 600]
        self.assertIn("isAdminRequest", block,
                      "a page in an admin's browser could make the hive spend")

    def test_the_watcher_is_injected_and_started(self):
        src = SERVER.read_text(encoding="utf-8", errors="replace")
        self.assertIn("feedbackTriage.inject(", src)
        self.assertIn("feedbackTriage.start()", src,
                      "the watcher is never started — the queue stays unread")

    def test_the_visitor_door_still_returns_the_reply(self):
        """The existing contract must not regress."""
        src = SERVER.read_text(encoding="utf-8", errors="replace")
        start = src.index("app.get('/api/feedback'")
        block = src[start:start + 900]
        self.assertIn("FROM hivv_feedback", block)
        select = block[block.index("SELECT"):block.index("FROM hivv_feedback")]
        self.assertIn("review_notes", select)
        self.assertIn("updated_at", select)


class TestCliRenders(unittest.TestCase):
    """The operator view must RENDER.

    The first version of `hivv feedback --all` had a format string with ten
    placeholders and nine arguments — so the command CRASHED with a
    TypeError instead of showing the queue. Rendering is behaviour, and a
    crash is a bug nobody sees until a human runs it.
    """

    def _run(self, argv, http_stub):
        import importlib.util
        spec = importlib.util.spec_from_file_location("hivv_cli_render", CLI)
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)
        mod.http = http_stub
        import io
        import contextlib
        buf = io.StringIO()
        with contextlib.redirect_stdout(buf):
            try:
                mod.COMMANDS["feedback"](type("A", (), {"all": True, "reply_id": None,
                                                     "triage": False, "stats": False,
                                                     "q": None, "limit": 0})())
            except SystemExit:
                pass
        return buf.getvalue()

    def test_the_queue_view_renders_without_crashing(self):
        payload = {
            "total": 1, "waiting": 0,
            "summary": {"by_status": {"reviewed": 1}, "by_type": {"bug": 1}},
            "items": [{"id": 7, "type": "bug", "status": "reviewed",
                       "subject": "a subject", "message": "a message",
                       "review_notes": "a reply", "age_days": 1,
                       "triage": {"cls": "code-fix", "severity": "high"}}],
        }
        calls = []

        def stub(method, path, **kw):
            calls.append((method, path))
            return 200, payload

        out = self._run(None, stub)
        self.assertIn("feedback queue", out)
        self.assertIn("a subject", out)
        self.assertIn("a reply", out)
        self.assertTrue(calls, "the operator view never asked for the queue")

class TestCli(unittest.TestCase):
    """`hivv feedback` — the same command the submitters use."""

    def test_the_operator_doors_exist(self):
        src = CLI.read_text(encoding="utf-8", errors="replace")
        for flag in ('"--all"', '"--reply"', '"--note"', '"--triage"', '"--stats"'):
            self.assertIn(flag, src, f"the CLI has no {flag} door")

    def test_the_operator_path_is_reachable(self):
        src = CLI.read_text(encoding="utf-8", errors="replace")
        self.assertIn("def _feedback_operator(args)", src)
        # and cmd_help hands over to it
        idx = src.index("def cmd_help(args)")
        block = src[idx:idx + 3000]
        self.assertIn("_feedback_operator", block,
                      "the operator doors are unreachable")

    def test_the_operator_path_calls_the_real_doors(self):
        src = CLI.read_text(encoding="utf-8", errors="replace")
        start = src.index("def _feedback_operator(args)")
        block = src[start:start + 6000]
        self.assertIn("/api/feedback/queue", block)
        self.assertIn("/api/feedback/triage", block)
        self.assertIn("/api/feedback/triage/run", block)

    def test_the_visitor_path_is_untouched(self):
        """`hivv feedback` with no flags still lists YOUR reports."""
        src = CLI.read_text(encoding="utf-8", errors="replace")
        idx = src.index("def cmd_help(args)")
        block = src[idx:idx + 4000]
        self.assertIn('http("GET", "/api/feedback"', block)




class TestTheIntake(unittest.TestCase):
    """One queue, one write path — and the doors that reach it."""

    def test_the_migration_exists_and_is_idempotent(self):
        mig = API / "migrations" / "054_hivv_feedback_ledger.sql"
        self.assertTrue(mig.exists(), "the feedback ledger migration is missing")
        src = mig.read_text(encoding="utf-8", errors="replace")
        self.assertIn("CREATE TABLE IF NOT EXISTS hivv_feedback_events", src)
        self.assertIn("feedback.report", src)
        self.assertIn("ON CONFLICT", src, "the migration is not idempotent")

    def test_the_capability_row_matches_the_js_mirror(self):
        """The lockstep law: SQL <-> BUILTIN_CAPABILITIES <-> TOOL_CAPS <-> snapshot.py."""
        mig = (API / "migrations" / "054_hivv_feedback_ledger.sql").read_text(
            encoding="utf-8", errors="replace")
        self.assertIn("'feedback.report'", mig)
        caps_src = (API / "lib" / "capabilities.js").read_text(
            encoding="utf-8", errors="replace")
        self.assertIn("key: 'feedback.report'", caps_src,
                      "feedback.report is missing from BUILTIN_CAPABILITIES")
        self.assertIn("default_verdict: 'allow'",
                      caps_src.split("key: 'feedback.report'")[1][:200])
        js = _node("console.log(JSON.stringify(require('./lib/capabilities').toolToCap('feedback')))")
        self.assertEqual(js, "feedback.report")
        # and the python mirror agrees
        sys.path.insert(0, str(REPO / "ml"))
        try:
            from hivv_net import snapshot
            self.assertEqual(snapshot.TOOL_CAPS.get("feedback"), "feedback.report")
        finally:
            sys.path.pop(0)

    def test_the_toolkit_has_a_feedback_tool(self):
        out = _node(
            "const t=require('./lib/toolkit');const c=require('./lib/capabilities');"
            "const tool=t.resolveTool('feedback');"
            "console.log(JSON.stringify({name:tool&&tool.name,cap:tool&&tool.capability,"
            " mapped:c.toolToCap('feedback'),acts:tool&&tool.parameters.properties.action.enum}));"
        )
        self.assertEqual(out["name"], "feedback")
        self.assertEqual(out["cap"], "feedback.report")
        self.assertEqual(out["mapped"], out["cap"])
        self.assertEqual(sorted(out["acts"]), ["list", "submit"])

    def test_one_write_path(self):
        """The HTTP door and the MCP tool both file through the ledger."""
        src = SERVER.read_text(encoding="utf-8", errors="replace")
        start = src.index("app.post('/api/feedback'")
        block = src[start:start + 2500]
        self.assertIn("feedbackLedger.submit(", block,
                      "the HTTP door writes its own row — the queue has two write paths")
        self.assertNotIn("INSERT INTO hivv_feedback", block)
        mcp = (API / "routes" / "mcp-routes.js").read_text(encoding="utf-8", errors="replace")
        start = mcp.index("async function _toolFeedback")
        block = mcp[start:start + 4000]
        self.assertIn("feedbackLedger.submit(", block)

    def test_the_second_intake_forwards_instead_of_splitting(self):
        src = SERVER.read_text(encoding="utf-8", errors="replace")
        start = src.index("app.post('/api/problems/submit'")
        block = src[start:start + 1600]
        self.assertIn("feedbackLedger.submit(", block,
                      "the old door still writes its own table — two truths")
        self.assertNotIn("INSERT INTO problems", block)

    def test_a_browser_has_a_door(self):
        """A person must be able to file from a page."""
        bugs = (REPO / "public_html" / "bugs" / "index.html").read_text(
            encoding="utf-8", errors="replace")
        self.assertIn("/api/feedback", bugs, "no browser form files a report")
        page = REPO / "public_html" / "feedback" / "index.html"
        self.assertTrue(page.exists(), "the operator's queue page is missing")
        js = (REPO / "public_html" / "js" / "feedback-queue.js").read_text(
            encoding="utf-8", errors="replace")
        # the console law: ask whether you may see it BEFORE asking for it
        self.assertIn("/api/feedback/access", js)
        self.assertLess(js.index("/api/feedback/access"), js.index("/api/feedback/queue"))
        nav = (REPO / "public_html" / "js" / "hivv-nav.js").read_text(
            encoding="utf-8", errors="replace")
        self.assertIn("'/feedback/'", nav, "the queue page is not in the nav")

if __name__ == "__main__":
    unittest.main()
