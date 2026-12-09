// api/tests/note-door.test.js — the TARGETED NOTE door.
//
// WHAT THIS PINS
// ──────────────
// A note is the one way to say a plain sentence to THE PERSON who runs a
// specific box ("your LAN ip has gone stale", "we stopped routing to you —
// run hivv balance"). Before it existed, an operator who spotted a problem
// with one bee had to find that human on chat or hope they ran a diagnostic.
//
// The door must stay exactly what it is: TEXT that gets stashed and printed.
// No signature, no ops allowlist, no execution — deliberately NOT the shape
// of the repair door beside it. If someone ever adds a handler that acts on
// a note's contents, that is the regression these tests exist to catch.
//
// Auth matters more here than on a GET: this door decides WHO gets told what,
// so it must sit behind the router.use() that gates every non-POST in this
// file — never be a public write.
//
// Run with:  cd api && node --test tests/note-door.test.js

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const REPO = path.resolve(__dirname, '..', '..');
const ROUTES = fs.readFileSync(path.join(REPO, 'api', 'routes', 'control-routes.js'), 'utf8');

// The source of one route, from its router.<method>( line to the next
// line that is exactly "});" at column 0. A string search, not a regex: the
// route path is full of characters (: / .) that need escaping, and getting
// that wrong once made every assertion below silently match nothing.
function routeSrc(method, name) {
  const head = "router." + method + "('" + name + "'";
  const start = ROUTES.indexOf(head);
  assert.ok(start >= 0, 'route ' + method + ' ' + name + ' must exist');
  const end = ROUTES.indexOf('\n});', start);
  assert.ok(end > start, 'route ' + method + ' ' + name + ' must terminate');
  return ROUTES.slice(start, end + 4);
}

describe('the note door exists and is shaped right', () => {
  const src = () => routeSrc('post', '/agents/:nodeId/note');

  test('is registered as a POST on a node inbox path', () => {
    assert.match(ROUTES, /router\.post\('\/agents\/:nodeId\/note'/);
  });

  test('requires text — an empty note is a 400, not a silent enqueue', () => {
    assert.match(src(), /text required/);
    assert.match(src(), /if \(!text\)/);
  });

  test('caps the length so one note cannot fill the inbox file', () => {
    assert.match(src(), /text too long/);
  });

  test('severity is a CLOSED vocabulary', () => {
    // A severity the CLI does not print would render as nothing — refuse it
    // at the door rather than silently dropping the message on the receiver.
    assert.match(src(), /\['info', 'warn', 'urgent'\]/);
    assert.match(src(), /severity must be info \| warn \| urgent/);
  });

  test('404s an unknown node instead of queueing into the void', () => {
    assert.match(src(), /Node not found/);
  });

  test('enqueues type "note" — the kind the CLI dispatches', () => {
    assert.match(src(), /type: 'note'/);
    assert.match(src(), /enqueueInbox/);
  });

  test('503s when the inbox is not wired, never a fake success', () => {
    assert.match(src(), /inbox not initialized/);
  });
});

describe('a note can NEVER become an instruction', () => {
  const src = () => routeSrc('post', '/agents/:nodeId/note');

  test('carries no ops allowlist, no signature, no plan field', () => {
    // The repair door beside it has all three ON PURPOSE. A note must not:
    // text that gets stashed is the entire capability.
    for (const forbidden of ['REPAIR_OPS', 'ops:', 'signature', 'plan_id',
                             'signed', 'sha256']) {
      assert.ok(!src().includes(forbidden),
        'the note door must not carry "' + forbidden + '" — a note is text, '
        + 'never an executable plan');
    }
  });

  test('has no handler body beyond building and enqueueing the message', () => {
    // Nothing should be dispatched, spawned or awaited here.
    for (const forbidden of ['child_process', 'exec(', 'spawn(', 'eval(',
                             'require(\x27../lib/sandbox', 'apply_repair']) {
      assert.ok(!src().includes(forbidden),
        'unexpected capability in the note door: ' + forbidden);
    }
  });
});

describe('auth — this door must never be a public write', () => {
  test('every non-GET in control-routes is behind requireControlAuth', () => {
    // The gate is the router.use() block, not per-route middleware: if it
    // were removed, EVERY write door here (including repair and update-all)
    // would open at once. Assert the block exists and still skips only GET.
    const gate = ROUTES.match(/router\.use\([\s\S]{0,400}?\}\);/);
    assert.ok(gate, 'the control-routes auth gate must exist');
    assert.match(gate[0], /req\.method === 'GET'/);
    assert.match(gate[0], /requireControlAuth/);
  });

  test('the note route is a POST, so the gate applies to it', () => {
    // GETs are public by design (the roster, the stats slice). A note decides
    // who gets told what, so it must be a write.
    assert.match(ROUTES, /router\.post\('\/agents\/:nodeId\/note'/);
  });
});

describe('the CLI side matches the door', () => {
  const CLI = fs.readFileSync(path.join(REPO, 'public_html', 'hivv-cli.py'), 'utf8');

  test('the CLI posts to the same path', () => {
    assert.match(CLI, /\/api\/control\/agents\/\{urllib\.parse\.quote\(node\)\}\/note/);
  });

  test('the CLI sends the closed severity set', () => {
    assert.match(CLI, /info", "warn", "urgent"/);
  });

  test('the agent dispatches kind "note" to the stash', () => {
    assert.match(CLI, /elif kind == "note":/);
    // The message id rides along: without it the stash cannot dedupe, and the
    // hub re-delivers an unacked note on every single poll.
    assert.match(CLI, /_notes_stash\(payload, str\(msg\.get\("id"\)/);
  });

  test('the stash is idempotent on id (the hub re-delivers every poll)', () => {
    const m = CLI.match(/def _notes_stash[\s\S]*?\n\ndef /);
    assert.ok(m, '_notes_stash must exist');
    assert.match(m[0], /r\.get\("id"\) != nid/);
  });

  test('the nudge prints BEFORE dispatch, to stderr, TTY-only', () => {
    // The three rules that keep it from breaking anything: before the command
    // (so it shows even if the command dies), on stderr (so --json stdout
    // stays one clean object), TTY-only (a nudge nobody can read is noise).
    const m = CLI.match(/COMMANDS\[cmd_name\]\(args\)/);
    assert.ok(m);
    const idx = CLI.lastIndexOf('COMMANDS[cmd_name](args)');
    const before = CLI.slice(Math.max(0, idx - 700), idx);
    assert.match(before, /_notes_nudge\(\)/, 'must be called before dispatch');
    const nudge = CLI.match(/def _notes_nudge[\s\S]*?\n\ndef /);
    assert.ok(nudge);
    assert.match(nudge[0], /sys\.stderr\.isatty\(\)/);
    assert.match(nudge[0], /file=sys\.stderr/);
  });

  test('the nudge can never break the command that was typed', () => {
    const nudge = CLI.match(/def _notes_nudge[\s\S]*?\n\ndef /);
    assert.match(nudge[0], /except Exception:/);
    // and it is excluded from re-entering itself
    assert.match(CLI, /if cmd_name not in \("notes", "help"\)/);
  });
});
