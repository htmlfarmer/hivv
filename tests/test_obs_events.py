#!/usr/bin/env python3
"""tests/test_obs_events.py — HIVV-OBSERVATORY Phase 1 (plan §8, tasks 1–3).

The canonical event schema (`api/lib/obs-event.js`), the shared
observability service (`api/lib/obs-store.js`) and migration 043.

WHAT THIS PINS

  1  AN ID FORMAT IS DESCRIPTIVE, NOT ASPIRATIONAL. Every format the schema
     validates is one a subsystem ALREADY writes — trace = W3C 32-hex
     (telemetry), task = tsk_+20-hex (task-queue), home = local_+16-hex
     (local-mode), request = uuid-v4 (provenance). A "prettier" format
     would orphan every existing row, so the test asserts real values from
     the wild validate, and that minting reproduces the same shape.
  2  UNKNOWN IS REFUSED, NOT GUESSED. `mint('nonsense')` throws;
     `mint('node')` throws (it comes from the world, never from us).
  3  THE ATTRIBUTE BOUNDARY IS CODE. Attrs pass telemetry's LABEL_ALLOW —
     one allow-list, not two, because two would drift.
  4  LOCAL-FIRST. The store answers from the ring with pool === null, and
     `total` is null (no data), never 0.
  5  BOUNDED. The ring has a hard cap; a flood cannot eat the box.
  6  VALIDATE AT THE DOOR. A malformed event is refused, not stored as a
     slightly-wrong row no query will ever match.
  7  THE MIGRATION AND THE CODE AGREE. ensureSchema() and
     043_hivv_events.sql describe the same table — a drift here means the
     self-heal creates one shape and the migration another.

No network, no browser, no $HOME writes. The JS assertions run under
`node -e` because pytest is the deploy gate.
"""
from __future__ import annotations

import json
import os
import re
import subprocess
import unittest
from pathlib import Path

REPO = Path(__file__).resolve().parent.parent
EVENTS = REPO / "api" / "lib" / "obs-event.js"
STORE = REPO / "api" / "lib" / "obs-store.js"
MIGRATION = REPO / "api" / "migrations" / "043_hivv_events.sql"
TELEMETRY = REPO / "api" / "lib" / "telemetry.js"


def _run(js: str) -> str:
    """Run a node snippet against the real modules and return stdout."""
    env = dict(os.environ)
    env["HIVV_DB_REQUIRED"] = "0"          # local-first: never touch a gateway
    proc = subprocess.run(["node", "-e", js], capture_output=True, text=True,
                          timeout=90, env=env, cwd=str(REPO / "api"))
    assert proc.returncode == 0, proc.stderr[-2000:]
    return proc.stdout.strip()


class EventSchema(unittest.TestCase):
    def test_module_exports_the_contract(self):
        src = EVENTS.read_text(encoding="utf-8")
        for name in ("mint", "isId", "makeEvent", "isEvent", "describe",
                     "CORRELATION_IDS", "SEVERITIES", "OUTCOMES"):
            self.assertIn(name, src, f"obs-event must export {name}")
        self.assertIn("'hivv.event.v1'", src, "the envelope must be versioned")

    def test_every_minted_id_validates_and_matches_the_wild_format(self):
        """law 1: minting must reproduce the shape existing rows already use."""
        out = _run(r"""
        const assert = require('assert');
        const o = require('./lib/obs-event');
        const rows = {
          trace:   'a'.repeat(32),                        // telemetry _hex(16)
          span:    'b'.repeat(16),                        // telemetry _hex(8)
          request: '123e4567-e89b-12d3-a456-426614174000',// provenance UUID
          task:    'tsk_0123456789abcdef0123',            // task-queue _id()
          home:    'local_0123456789abcdef',             // local-mode instanceId()
          agent:   'agt_0123456789abcdef',
          node:    'masjid',                             // a bee's hostname
          domain:  'kwaai.ai',
        };
        for (const [k, v] of Object.entries(rows)) assert(o.isId(k, v), k);
        for (const k of ['trace','span','request','task','home','agent']) {
          const m = o.mint(k);
          assert(o.isId(k, m), k + ' minted an unrecognised value: ' + m);
        }
        console.log('ok');
        """)
        self.assertEqual(out, "ok")

    def test_malformed_ids_are_rejected(self):
        out = _run(r"""
        const assert = require('assert');
        const o = require('./lib/obs-event');
        const bad = [['task','tsk_short'], ['trace','zz'.repeat(16)],
                     ['node','has spaces!'], ['domain','not a domain'],
                     ['request','123e4567-e89b-12d3-a456-426614174000x']];
        for (const [k,v] of bad) assert(!o.isId(k,v), k + ' accepted ' + v);
        console.log('ok');
        """)
        self.assertEqual(out, "ok")

    def test_unknown_kinds_refuse_rather_than_guess(self):
        """law 2: minting a kind with no rule, or one that comes from the
        world, must throw — a guess here is a wrong id in a database."""
        out = _run(r"""
        const assert = require('assert');
        const o = require('./lib/obs-event');
        assert.throws(() => o.mint('nonsense'), /unknown id kind/);
        assert.throws(() => o.mint('node'), /validated, not minted/);
        assert.throws(() => o.mint('domain'), /validated, not minted/);
        assert.throws(() => o.mint(''), /unknown id kind/);
        console.log('ok');
        """)
        self.assertEqual(out, "ok")

    def test_attribute_boundary_is_telemetrys_single_allow_list(self):
        """law 3: ONE allow-list. A second one would drift, and the whole
        point of this file is that there is exactly one dictionary."""
        self.assertTrue(TELEMETRY.exists())
        telem = TELEMETRY.read_text(encoding="utf-8")
        self.assertIn("LABEL_ALLOW", telem, "telemetry owns the boundary")
        src = EVENTS.read_text(encoding="utf-8")
        self.assertIn("require('./telemetry').LABEL_ALLOW", src,
                      "obs-event must READ telemetry's list, not define its own")
        # …and it must not quietly define a competing one
        self.assertNotRegex(src, r"const\s+LABEL_ALLOW\s*=\s*new Set",
                            "a second allow-list would drift from the first")

    def test_a_secret_attr_never_lands_and_the_drop_is_counted(self):
        out = _run(r"""
        const assert = require('assert');
        const o = require('./lib/obs-event');
        const e = o.makeEvent({ kind: 'x.y', source: 'probe',
          attrs: { endpoint: '/ok', raw_prompt: 'a secret' } });
        assert(e.attrs.endpoint === '/ok');
        assert(e.attrs.raw_prompt === undefined, 'the secret landed');
        assert.strictEqual(e.attrs_dropped, 1, 'a silent drop is a lost signal');
        console.log('ok');
        """)
        self.assertEqual(out, "ok")

    def test_closed_vocabularies_are_enforced(self):
        out = _run(r"""
        const assert = require('assert');
        const o = require('./lib/obs-event');
        assert.throws(() => o.makeEvent({kind:'a.b',source:'x',severity:'catastrophic'}), /severity/);
        assert.throws(() => o.makeEvent({kind:'a.b',source:'x',outcome:'meh'}), /outcome/);
        assert.throws(() => o.makeEvent({kind:'notdotted',source:'x'}), /kind/);
        assert.throws(() => o.makeEvent({kind:'a.b',source:'BAD'}), /source/);
        console.log('ok');
        """)
        self.assertEqual(out, "ok")

    def test_an_event_carries_no_data_as_absence_not_empty_string(self):
        """A correlation id that is unknown is ABSENT — 'correlated with
        nothing' and 'not correlated' must be distinguishable."""
        out = _run(r"""
        const assert = require('assert');
        const o = require('./lib/obs-event');
        const e = o.makeEvent({kind:'a.b', source:'probe',
                               ids:{trace_id:'not-a-trace'}});
        assert(!('trace_id' in e.ids), 'a bad id must not be stored as ""');
        assert.deepStrictEqual(e.ids, {});
        console.log('ok');
        """)
        self.assertEqual(out, "ok")

    def test_describe_is_machine_readable(self):
        """An agent must be able to learn the contract without the code."""
        out = _run(r"""
        const o = require('./lib/obs-event');
        const d = o.describe();
        if (d.schema !== 'hivv.event.v1') throw new Error('schema');
        if (!d.correlation_ids.includes('trace_id')) throw new Error('ids');
        if (!d.severities.includes('critical')) throw new Error('severities');
        console.log('ok');
        """)
        self.assertEqual(out, "ok")


class EventStore(unittest.TestCase):
    def test_module_is_read_only_surface(self):
        """law: this service observes. It has no delete, update or patch."""
        src = STORE.read_text(encoding="utf-8")
        self.assertIn("function emit", src)
        self.assertIn("function query", src)
        for verb in ("function remove", "function update", "function patch",
                     "function delete", "DELETE FROM", "UPDATE hivv_observatory_events"):
            self.assertNotIn(verb, src, f"obs-store must not offer {verb}")

    def test_local_first_ring_answers_without_a_database(self):
        """law 4: pool === null is a supported configuration, and total is
        null (no data) — never 0, which would claim a measured zero."""
        out = _run(r"""
        const assert = require('assert');
        const s = require('./lib/obs-store');
        const o = require('./lib/obs-event');
        s.init(null); s._reset();
        (async () => {
          const t = o.mint('trace');
          await s.emit({kind:'task.started', source:'task-queue',
                        ids:{trace_id:t}, attrs:{endpoint:'/api/chat'}});
          const q = await s.query({trace_id:t});
          assert.strictEqual(q.events.length, 1, 'the ring must answer');
          assert.strictEqual(q.from, 'ring');
          const st = await s.stats();
          assert.strictEqual(st.total, null, 'total must be null, not 0');
          assert.strictEqual(st.persisted, 'ring');
          console.log('ok');
        })().catch(e => { console.error(e); process.exit(1); });
        """)
        self.assertEqual(out, "ok")

    def test_the_ring_is_bounded(self):
        """law 5: an observability service that grows without limit is a
        denial of service with extra steps."""
        out = _run(r"""
        const assert = require('assert');
        const s = require('./lib/obs-store');
        s.init(null); s._reset();
        (async () => {
          for (let i = 0; i < s.RING_MAX + 200; i++)
            await s.emit({kind:'flood.test', source:'probe'});
          const st = await s.stats();
          assert(st.ring_size <= s.RING_MAX, 'ring grew past its cap: ' + st.ring_size);
          console.log('ok');
        })().catch(e => { console.error(e); process.exit(1); });
        """)
        self.assertEqual(out, "ok")

    def test_a_malformed_event_is_refused_not_stored(self):
        """law 6: a slightly-wrong row is a row no query will ever match."""
        out = _run(r"""
        const assert = require('assert');
        const s = require('./lib/obs-store');
        s.init(null); s._reset();
        (async () => {
          const bad = await s.emit({kind:'notdotted', source:'x'});
          assert.strictEqual(bad.ok, false, 'a malformed event must be refused');
          assert.match(bad.error, /kind must be dotted/);
          const st = await s.stats();
          assert.strictEqual(st.ring_size, 0, 'the refused event was stored anyway');
          console.log('ok');
        })().catch(e => { console.error(e); process.exit(1); });
        """)
        self.assertEqual(out, "ok")

    def test_a_bad_id_destroys_nothing_else(self):
        out = _run(r"""
        const assert = require('assert');
        const s = require('./lib/obs-store');
        s.init(null); s._reset();
        (async () => {
          const r = await s.emit({kind:'request.completed', source:'router',
                                  ids:{task_id:'tsk_SHORT'}});
          assert.strictEqual(r.ok, true, 'a mangled id must not lose the event');
          assert(!('task_id' in r.event.ids), 'the bad id was kept?');
          console.log('ok');
        })().catch(e => { console.error(e); process.exit(1); });
        """)
        self.assertEqual(out, "ok")

    def test_a_failing_source_never_throws_at_the_caller(self):
        """Emitting happens on hot paths — a caller must not be able to take
        a request down because a label was the wrong shape."""
        out = _run(r"""
        const assert = require('assert');
        const s = require('./lib/obs-store');
        s.init(null); s._reset();
        (async () => {
          for (const bad of [null, undefined, {}, {kind:'a.b'},
                             {kind:'a.b', source:'x', ts:'soon'}]) {
            const r = await s.emit(bad);
            assert.strictEqual(r.ok, false, JSON.stringify(bad));
            assert(typeof r.error === 'string' && r.error.length > 0);
          }
          console.log('ok');
        })().catch(e => { console.error(e); process.exit(1); });
        """)
        self.assertEqual(out, "ok")

    def test_an_unknown_filter_returns_nothing_not_everything(self):
        out = _run(r"""
        const assert = require('assert');
        const s = require('./lib/obs-store');
        const o = require('./lib/obs-event');
        s.init(null); s._reset();
        (async () => {
          await s.emit({kind:'a.b', source:'probe'});
          const q = await s.query({trace_id: o.mint('trace')});
          assert.strictEqual(q.events.length, 0, 'a wrong key must not match all');
          console.log('ok');
        })().catch(e => { console.error(e); process.exit(1); });
        """)
        self.assertEqual(out, "ok")


class MigrationAgreesWithCode(unittest.TestCase):
    """law 7: ensureSchema() and the migration must describe ONE table."""

    def test_the_table_name_does_not_collide_with_a_pre_existing_one(self):
        """THE BUG THIS TEST EXISTS FOR (found live, 2026-11-30).

        The migration was first written as `hivv_events` — and
        `hivv_events` ALREADY EXISTED: the agent-fleet audit table, a
        different shape entirely (event_type with a 40-value vocabulary,
        agent_id/authorized_by FKs, perspective, payload, is_demo, rows
        since 2026-09-07) and still read by hivv-routes, dashboard-routes
        and agent-routes.

        `CREATE TABLE IF NOT EXISTS` then silently did NOTHING, every
        CREATE INDEX and ALTER failed on columns that were not there, and
        the store's INSERT errored — while the deploy reported OK, because
        nobody re-ran a migration git already considered present.

        A CREATE TABLE IF NOT EXISTS whose name you did not check for is
        not idempotent, it is INVISIBLE. So: the name must be one this
        repo does not already use, and the store must write the same name
        the migration creates.
        """
        mig = MIGRATION.read_text(encoding="utf-8")
        store = STORE.read_text(encoding="utf-8")
        # Only EXECUTABLE lines — this file's own prose explains the bug and
        # contains the phrase, and the first draft of this check matched the
        # word "whose" out of a comment.
        sql = "\n".join(ln for ln in mig.splitlines() if not ln.strip().startswith("--"))
        created = re.search(r"CREATE TABLE IF NOT EXISTS\s+(\w+)", sql)
        self.assertIsNotNone(created, "the migration creates no table")
        table = created.group(1)
        self.assertEqual(table, "hivv_observatory_events",
                         "the canonical store owns its own namespace")
        # …and it must not be a name anything else already claims
        self.assertNotEqual(table, "hivv_events",
                            "hivv_events is the agent-fleet audit table — "
                            "CREATE TABLE IF NOT EXISTS would no-op and the "
                            "whole migration would silently not land")
        # the store writes exactly this name (INSERT, SELECT, count)
        self.assertIn(f"INSERT INTO {table}", store)
        self.assertIn(f"FROM {table}", store)
        # every index the migration creates must be the one ensureSchema asks
        # for — two names for one index is how they quietly duplicate
        for idx in re.findall(r"CREATE INDEX IF NOT EXISTS\s+(\w+)", sql):
            self.assertIn(idx, store, f"ensureSchema never creates {idx}")

    def test_migration_exists_and_is_the_next_number(self):
        self.assertTrue(MIGRATION.exists(), "043_hivv_events.sql is missing")
        # The 037/039 lesson: numbers must stay contiguous. If another
        # session has taken 043, whoever lands second renumbers.
        nums = sorted(int(p.name.split("_")[0])
                      for p in (REPO / "api" / "migrations").glob("*.sql")
                      if p.name.split("_")[0].isdigit())
        self.assertIn(43, nums, "043 must exist")
        # 043 is no longer the NEWEST migration (HIVV FREE POOLS took 044),
        # so this test now pins the law that actually matters: the numbers
        # stay CONTIGUOUS. The contiguity check is the same one
        # tests/test_location_independence.py makes — a gap means a session
        # picked a number that was already spoken for.
        present = set(nums)
        gaps = [n for n in range(min(present), max(present) + 1) if n not in present]
        self.assertEqual(gaps, [],
                         f"migration numbers have gaps: {gaps} — a session "
                         f"probably picked a number that was already taken")

    def test_the_code_and_the_migration_describe_the_same_columns(self):
        mig = MIGRATION.read_text(encoding="utf-8")
        store = STORE.read_text(encoding="utf-8")
        cols = ["id", "ts", "kind", "source", "outcome", "severity",
                "trace_id", "span_id", "request_id", "task_id",
                "home_id", "agent_id", "node_id", "duration_ms",
                "attrs", "attrs_dropped"]
        for c in cols:
            self.assertRegex(mig, rf"\b{c}\b",
                             f"migration does not define column {c}")
        # the INSERT in the store must cover the same set
        for c in ["trace_id", "task_id", "home_id", "attrs_dropped"]:
            self.assertIn(c, store, f"obs-store never writes {c}")

    def test_closed_vocabularies_match_between_code_and_sql(self):
        """A CHECK that disagrees with the JS vocabulary is a row the door
        accepts and the database rejects — or worse, the reverse."""
        mig = MIGRATION.read_text(encoding="utf-8")
        src = EVENTS.read_text(encoding="utf-8")
        js_out = re.search(r"OUTCOMES\s*=\s*\[([^\]]+)\]", src).group(1)
        js_sev = re.search(r"SEVERITIES\s*=\s*\[([^\]]+)\]", src).group(1)
        for word in re.findall(r"'([^']+)'", js_out):
            self.assertIn(f"'{word}'", mig, f"outcome '{word}' missing from CHECK")
        for word in re.findall(r"'([^']+)'", js_sev):
            self.assertIn(f"'{word}'", mig, f"severity '{word}' missing from CHECK")

    def test_partial_indexes_exist_for_the_correlation_keys(self):
        mig = MIGRATION.read_text(encoding="utf-8")
        for key in ("trace_id", "task_id", "home_id"):
            self.assertRegex(mig, rf"ON hivv_observatory_events \({key}\)",
                             f"no index for {key} — 'everything on this "
                             f"trace' would be a sequential scan")

    def test_no_eval_and_no_secret_in_the_new_modules(self):
        for f in (EVENTS, STORE):
            src = f.read_text(encoding="utf-8")
            self.assertNotIn("eval(", src, f"{f.name} must not eval")
            self.assertNotRegex(src, r"(api[_-]?key|password|secret)\s*=\s*['\"]",
                                f"{f.name} must not carry a literal credential")


if __name__ == "__main__":
    unittest.main()
