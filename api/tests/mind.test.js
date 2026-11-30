// api/tests/mind.test.js — HIVV-MIND unit suite (no gateway, no DB).
// Pins the LAWS of api/lib/mind.js (HIVV_MIND_PLAN.md §0/§4/§5):
//   law 1  a card is an advertisement — any other field is REFUSED at the
//          door and never reaches the store (or anything else)
//   law 2  opt-in; nothing seeded; retract always free
//   law 5  visibility on EVERY read path — a hive card is 404 (not 403)
//          to an anonymous reader, in list, get, search AND similar
//   law 6  fingerprints are query-only, both sides opt in
// plus the engine integration: one index, one IDF space, immediate
// invalidation on publish/retract.

const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');

const mind = require('../lib/mind');
const match = require('../lib/match');

beforeEach(() => {
  mind._reset();
  match._reset();
  mind.init(null);          // local-first: the whole suite runs with no DB
  mind.setNodeSource(null);
});

const PUB = 'visitor:test-publisher';

async function pub(over = {}, principal = PUB) {
  const body = {
    title: 'Distributed lease recovery for relays',
    abstract: 'How a volunteer node reclaims an inference lease after NAT timeout.',
    ...over,
  };
  const out = await mind.publish(body, { principal });
  assert.ok(!out.error, `publish failed: ${JSON.stringify(out)}`);
  return out.card;
}

// ── law 1: the sanitizer refuses, loudly ───────────────────────────────────
test('law 1: every non-contract field is refused — 400 refused_field', () => {
  const smugglers = ['documents', 'content', 'files', 'file', 'text', 'body',
    'path', 'embedding', 'embeddings', 'vector', 'value', 'data', 'payload',
    'principal', 'card_id', 'concepts', 'node_id', 'visibility_override'];
  for (const field of smugglers) {
    const out = mind.sanitize({ title: 't', abstract: 'a', [field]: ['x'] });
    assert.equal(out.error, 'refused_field', `field ${field} must be refused`);
    assert.equal(out.field, field);
  }
});

test('law 1: a refused body never reaches the store', async () => {
  const out = await mind.publish(
    { title: 't', abstract: 'a', documents: ['secret.pdf'] }, { principal: PUB });
  assert.equal(out.error, 'refused_field');
  assert.equal(mind._mem().cards.length, 0);
  assert.equal(mind._mem().fps.size, 0);
  // and the match log never saw it either (nothing invalidated, nothing scored)
  assert.equal(match._memLog().length, 0);
});

test('law 1: server-computed fields cannot be forged by the caller', () => {
  for (const field of ['card_id', 'principal', 'concepts', 'created_at']) {
    assert.equal(mind.sanitize({ title: 't', abstract: 'a', [field]: 'x' }).error,
      'refused_field');
  }
});

test('caps: title/abstract/tags/url/doc_count bounds are enforced at the door', () => {
  assert.equal(mind.sanitize({ title: '', abstract: 'a' }).error, 'invalid');
  assert.equal(mind.sanitize({ title: 'x'.repeat(201), abstract: 'a' }).field, 'title');
  assert.equal(mind.sanitize({ title: 't', abstract: '' }).field, 'abstract');
  assert.equal(mind.sanitize({ title: 't', abstract: 'x'.repeat(1001) }).field, 'abstract');
  assert.equal(mind.sanitize({ title: 't', abstract: 'a', kind: 'diary' }).field, 'kind');
  assert.equal(mind.sanitize({ title: 't', abstract: 'a', visibility: 'secret' }).field, 'visibility');
  assert.equal(mind.sanitize({ title: 't', abstract: 'a', tags: Array(11).fill('ok') }).field, 'tags');
  assert.equal(mind.sanitize({ title: 't', abstract: 'a', tags: ['x'.repeat(41)] }).field, 'tags');
  assert.equal(mind.sanitize({ title: 't', abstract: 'a', url: 'ftp://x' }).field, 'url');
  assert.equal(mind.sanitize({ title: 't', abstract: 'a', doc_count: -1 }).field, 'doc_count');
  assert.equal(mind.sanitize({ title: 't', abstract: 'a', doc_count: 1.5 }).field, 'doc_count');
});

test('a valid card sanitizes: defaults are CONSERVATIVE (hive), tags dedupe', () => {
  const s = mind.sanitize({ title: '  T  ', abstract: ' A ', tags: ['b', 'b', ' a '] });
  assert.ok(!s.error);
  assert.equal(s.card.visibility, 'hive');   // world-visibility is a choice
  assert.equal(s.card.kind, 'research');
  assert.equal(s.card.title, 'T');
  assert.deepEqual(s.card.tags, ['b', 'a']);
  assert.equal(s.fingerprint, null);
});

// ── fingerprints: opt-in, query-only (law 6) ───────────────────────────────
test('law 6: a fingerprint demands dedupe:true — the oracle is explicit', async () => {
  const fp = 'a'.repeat(64);
  const out = await mind.publish(
    { title: 't', abstract: 'a', fingerprint: fp }, { principal: PUB });
  assert.equal(out.error, 'dedupe_opt_in_required');
  assert.equal(mind._mem().cards.length, 0);

  const noFp = mind.sanitize({ title: 't', abstract: 'a', dedupe: true });
  assert.equal(noFp.error, 'invalid');
  assert.equal(noFp.field, 'dedupe');

  assert.equal(mind.sanitize({ title: 't', abstract: 'a', fingerprint: 'nothex' }).field,
    'fingerprint');
});

test('law 6: a PLAIN digest is refused — fingerprints must be OPRF outputs', async () => {
  // PSI upgrade (v2): raw sha256 is a membership oracle for everyone;
  // an OPRF output is opaque to everyone except the key holder
  const out = await mind.publish(
    { title: 't', abstract: 'a', fingerprint: 'd'.repeat(64), dedupe: true },
    { principal: PUB });
  assert.equal(out.error, 'invalid');
  assert.equal(out.field, 'fingerprint_algo');
  assert.match(out.hint, /OPRF/);
  assert.equal(mind._mem().cards.length, 0, 'the refused body never reaches the store');

  // the sanctioned shape still publishes
  const ok = await mind.publish(
    { title: 't2', abstract: 'a', fingerprint: 'e'.repeat(64),
      dedupe: true, fingerprint_algo: 'oprf-v1' }, { principal: PUB });
  assert.ok(ok.ok, JSON.stringify(ok));
});

test('law 6: fingerprints are query-only — never in a card, list or index dump', async () => {
  const fp = 'b'.repeat(64);
  const card = await pub({ title: 'Paper X', fingerprint: fp,
    dedupe: true, fingerprint_algo: 'oprf-v1' });
  assert.equal(JSON.stringify(card).includes(fp), false);

  const listed = await mind.list({ scopes: [PUB] });
  assert.equal(JSON.stringify(listed).includes(fp), false);

  const got = await mind.get(card.card_id, { scopes: [PUB] });
  assert.equal(JSON.stringify(got).includes(fp), false);
});

test('law 6: dedupe — anon gets the COUNT, a signed identity gets HOLDERS', async () => {
  const fp = 'c'.repeat(64);
  await pub({ title: 'Paper Y', fingerprint: fp,
    dedupe: true, fingerprint_algo: 'oprf-v1' });

  const anon = await mind.dedupe([fp], { scopes: [] });
  assert.equal(anon.matches[0].count, 1);
  assert.equal(anon.matches[0].holders, undefined, 'anon must not get the roster');
  assert.equal(anon.identified, false);

  const identified = await mind.dedupe([fp], { scopes: ['visitor:someone'] });
  assert.equal(identified.matches[0].count, 1);
  assert.equal(identified.matches[0].holders.length, 1);
  assert.equal(identified.matches[0].holders[0].card_id, anon.matches[0].fp && identified.matches[0].holders[0].card_id);
  assert.ok(identified.matches[0].holders[0].card_id);
});

test('law 6: dedupe input hygiene — junk dropped, batch capped, empty refused', async () => {
  const out = await mind.dedupe(['zz', '', null], { scopes: [] });
  assert.equal(out.error, 'invalid');
  const many = await mind.dedupe(Array.from({ length: 80 }, (_, i) => i.toString(16).padStart(64, '0')),
    { scopes: [] });
  assert.equal(many.matches.length, 50, 'capped at 50 per call');
});

// ── law 5: visibility on EVERY read path ───────────────────────────────────
test('law 5: a hive card is 404 to an anonymous reader — never 403', async () => {
  const card = await pub({ title: 'Hive-only finding' });   // default visibility=hive
  const anon = await mind.get(card.card_id, { scopes: [] });
  assert.equal(anon.error, 'not_found');                    // existence itself is protected
  const signed = await mind.get(card.card_id, { scopes: ['visitor:x'] });
  assert.ok(signed.card);
  const operator = await mind.get(card.card_id, { scopes: [], admin: true });
  assert.ok(operator.card);
});

test('law 5: list filters by visibility for anonymous, not for signed', async () => {
  await pub({ title: 'Public knowledge', visibility: 'public' });
  await pub({ title: 'Hive knowledge' });

  const anon = await mind.list({ scopes: [] });
  assert.equal(anon.cards.length, 1);
  assert.equal(anon.cards[0].visibility, 'public');
  assert.equal(anon.identified, false);

  const signed = await mind.list({ scopes: ['node:ashy'] });
  assert.equal(signed.cards.length, 2);
  assert.equal(signed.identified, true);
});

test('law 5: search never surfaces a hive card to an anonymous caller', async () => {
  await pub({ title: 'Satellite crop classification via relay leases',
    visibility: 'public' });
  await pub({ title: 'Hive-only satellite annotation study' });

  const anon = await mind.search('satellite imagery classification', { scopes: [] });
  const anonLabels = anon.results.map((r) => r.label);
  assert.equal(anonLabels.includes('Hive-only satellite annotation study'), false,
    'hive card leaked into an anonymous search');
  assert.ok(anonLabels.includes('Satellite crop classification via relay leases'));

  const signed = await mind.search('satellite imagery classification',
    { scopes: ['visitor:x'] });
  assert.ok(signed.results.some((r) => r.label === 'Hive-only satellite annotation study'),
    'a signed identity must see hive cards');
});

test('law 5: similar hides hive cards from anonymous callers too', async () => {
  // the SOURCE must be public for an anonymous caller to reach it at all —
  // a hive source is 404 to anon (pinned below), visibility all the way down
  const a = await pub({ title: 'Relay lease recovery over NAT',
    abstract: 'Reclaiming inference leases when a volunteer drops behind NAT.',
    visibility: 'public' });
  await pub({ title: 'Relay lease protocol extensions',
    abstract: 'Extending relay lease recovery with grace periods.' });
  const hidden = await pub({ title: 'Relay lease patterns in private',
    abstract: 'Lease recovery patterns kept inside the hive.' });

  const signed = await mind.similar(a.card_id, { scopes: ['visitor:x'] });
  assert.ok(signed.results.some((r) => r.id === hidden.card_id));

  const anon = await mind.similar(a.card_id, { scopes: [] });
  assert.equal(anon.results.some((r) => r.id === hidden.card_id), false);

  // and a hive SOURCE is simply not found for an anonymous caller
  const hiveSource = await pub({ title: 'Relay hive source' });
  const anonHive = await mind.similar(hiveSource.card_id, { scopes: [] });
  assert.equal(anonHive.error, 'not_found');
});

// ── engine integration: one index, one IDF space ───────────────────────────
test('publish invalidates the shared index immediately (no 60s TTL wait)', async () => {
  const before = await match.ensureIndex([]);
  assert.equal(before.docs.some((d) => d.kind === 'card'), false);

  await pub({ title: 'Freshly advertised graph embedding note' });
  const after = await match.ensureIndex([]);
  assert.ok(after.docs.some((d) => d.kind === 'card'),
    'the new card must be indexable at once');
});

test('search and similar share the SAME engine and IDF space', async () => {
  const a = await pub({ title: 'Knowledge graph embeddings for homes',
    abstract: 'Embedding card relations into one space.' });
  await pub({ title: 'Knitting graphs for sweaters', abstract: 'Loops and purls.' });

  const found = await mind.search('knowledge graph embeddings', { scopes: [PUB] });
  const hit = found.results.find((r) => r.id === a.card_id);
  assert.ok(hit, 'the card must be findable by search');
  assert.ok(hit.components && typeof hit.components.semantic === 'number');

  const sim = await mind.similar(a.card_id, { scopes: [PUB] });
  assert.ok(Array.isArray(sim.results));
  // ties break on label — stable output for tests and humans
  const again = await mind.similar(a.card_id, { scopes: [PUB] });
  assert.deepEqual(sim.results.map((r) => [r.id, r.score]),
    again.results.map((r) => [r.id, r.score]));
});

test('card docs carry visibility + card_kind into match results', async () => {
  await pub({ title: 'Solved: relay double-delivery', kind: 'solution', visibility: 'public' });
  const out = await mind.search('relay double-delivery', { scopes: [] });
  const r = out.results[0];
  assert.ok(r);
  assert.equal(r.kind, 'card');
  assert.equal(r.card_kind, 'solution');
  assert.equal(r.visibility, 'public');
});

// ── links ──────────────────────────────────────────────────────────────────
test('links: exactly one target, no self-links, own cards only', async () => {
  // A is PUBLIC so a stranger may be told "not yours" without us admitting
  // that a HIVE card exists (law 5 — pinned in the next assertion)
  const a = await pub({ title: 'Card A', visibility: 'public' });
  const b = await pub({ title: 'Card B' });

  assert.equal((await mind.addLink({ src: a.card_id, dst: 'neither' }, PUB)).error, 'invalid');
  assert.equal((await mind.addLink({ src: a.card_id, dst: a.card_id }, PUB)).error, 'invalid');
  assert.equal((await mind.addLink(
    { src: a.card_id, dst: b.card_id, kind: 'made-up' }, PUB)).error, 'invalid');

  // not the owner of a PUBLIC card → refused with the friendly truth
  const other = await mind.addLink({ src: a.card_id, dst: b.card_id }, 'visitor:intruder');
  assert.equal(other.error, 'not_owner');

  // not the owner of a HIVE card → not_found: existence must not leak
  const hive = await pub({ title: 'Hidden hive card' });
  const probe = await mind.addLink({ src: hive.card_id, dst: b.card_id }, 'visitor:intruder');
  assert.equal(probe.error, 'not_found');

  const ok = await mind.addLink({ src: a.card_id, dst: b.card_id, kind: 'cites' }, PUB);
  assert.ok(ok.ok);
  // idempotent — the same declared relation twice is one link
  await mind.addLink({ src: a.card_id, dst: b.card_id, kind: 'cites' }, PUB);
  const links = await mind.linksOf(a.card_id, { scopes: [PUB] });
  assert.equal(links.outgoing.length, 1);

  // an external research url is a legal target
  const url = await mind.addLink(
    { src: a.card_id, dst: 'https://arxiv.org/abs/1234.5678', kind: 'related' }, PUB);
  assert.ok(url.ok);
});

test('links: a nonexistent target is 404, and retract cleans incoming links', async () => {
  const a = await pub({ title: 'Card A' });
  const b = await pub({ title: 'Card B' });
  await mind.addLink({ src: a.card_id, dst: b.card_id, kind: 'related' }, PUB);

  const ghost = await mind.addLink(
    { src: a.card_id, dst: '11111111-2222-3333-4444-555555555555' }, PUB);
  assert.equal(ghost.error, 'not_found');

  await mind.retract(b.card_id, PUB);
  const links = await mind.linksOf(a.card_id, { scopes: [PUB] });
  assert.equal(links.outgoing.length, 0, 'incoming links die with the target');
});

// ── retract (law 2) ────────────────────────────────────────────────────────
test('law 2: retract is the publisher\'s, an operator\'s, or nobody\'s', async () => {
  const card = await pub({ title: 'Take me down' });
  const stranger = await mind.retract(card.card_id, 'visitor:stranger');
  assert.equal(stranger.error, 'not_found');          // no existence admission
  const anon = await mind.retract(card.card_id, '');
  assert.equal(anon.error, 'not_found');

  const byOperator = await mind.retract(card.card_id, 'visitor:stranger', { admin: true });
  assert.ok(byOperator.ok);
  assert.equal(mind._mem().cards.length, 0);
});

test('law 2: retract drops the card from search IMMEDIATELY', async () => {
  const card = await pub({ title: 'Vanishing qubit calibration study', visibility: 'public' });
  const before = await mind.search('qubit calibration', { scopes: [] });
  assert.ok(before.results.some((r) => r.id === card.card_id));

  await mind.retract(card.card_id, PUB);
  const after = await mind.search('qubit calibration', { scopes: [] });
  assert.equal(after.results.some((r) => r.id === card.card_id), false);
});

// ── topics ─────────────────────────────────────────────────────────────────
test('topics: counts concepts across VISIBLE cards, with distinct homes', async () => {
  await pub({ title: 'Satellite imagery pipelines', visibility: 'public' });
  await pub({ title: 'Satellite crop classification', visibility: 'public' });
  await pub({ title: 'Hive-only satellite notes' });          // invisible to anon

  const anon = await mind.topics({ scopes: [] });
  const sat = anon.topics.find((t) => t.concept === 'geospatial');
  assert.ok(sat, `geospatial missing from ${JSON.stringify(anon.topics)}`);
  assert.equal(sat.cards, 2, 'anonymous topics must not count hive cards');
  assert.equal(sat.homes, 1);

  const signed = await mind.topics({ scopes: ['node:ashy'] });
  const sat2 = signed.topics.find((t) => t.concept === 'geospatial');
  assert.equal(sat2.cards, 3);
});

// ── P2: previously solved problems ─────────────────────────────────────────
test('P2: solutionsFor returns declared solves-links, visibility-filtered', async () => {
  const problem = await pub({ title: 'Relay double-delivery under NAT',
    abstract: 'Volunteers answer the same inference job twice after timeout.',
    visibility: 'public' });
  const solA = await pub({ title: 'Solution: single-flight lease tokens',
    abstract: 'Lease tokens make double delivery impossible.', kind: 'solution',
    visibility: 'public' });
  const solB = await pub({ title: 'Solution: hive-side dedupe ledger',
    abstract: 'The hub dedupes by job digest before dispatch.', kind: 'solution' });
  const solC = await pub({ title: 'Lease token expiry windows',
    abstract: 'Expiry windows prevent double delivery of leases.', kind: 'solution',
    visibility: 'public' });
  await mind.addLink({ src: solA.card_id, dst: problem.card_id, kind: 'solves' }, PUB);
  await mind.addLink({ src: solB.card_id, dst: problem.card_id, kind: 'solves' }, PUB);

  // anonymous: the HIVE solution must stay invisible even though it is linked
  const anon = await mind.solutionsFor(problem.card_id, { scopes: [] });
  assert.ok(!anon.error, JSON.stringify(anon));
  assert.deepEqual(anon.linked.map((c) => c.card_id), [solA.card_id],
    'anon sees only the public declared solution');
  assert.ok(anon.similar.some((r) => r.id === solC.card_id),
    'an unlinked but on-point solution still surfaces');
  assert.equal(anon.similar.some((r) => r.id === solA.card_id), false,
    'declared solutions are not repeated in similar');
  assert.equal(anon.similar.some((r) => r.id === solB.card_id), false,
    'a hive solution never reaches an anonymous caller');

  // signed: both declared solutions, hive one included
  const signed = await mind.solutionsFor(problem.card_id, { scopes: ['visitor:x'] });
  assert.deepEqual(signed.linked.map((c) => c.card_id).sort(),
    [solA.card_id, solB.card_id].sort());

  // an invisible problem is simply not found
  const hiveProblem = await pub({ title: 'Hidden relay problem' });
  const probe = await mind.solutionsFor(hiveProblem.card_id, { scopes: [] });
  assert.equal(probe.error, 'not_found');
});

test('P2: search card_kinds narrows to solutions only', async () => {
  await pub({ title: 'Lease recovery research notes',
    abstract: 'A study of lease recovery behaviours.', visibility: 'public' });
  await pub({ title: 'Lease recovery recipe',
    abstract: 'The fix that ends lease recovery failures.', kind: 'solution',
    visibility: 'public' });

  const all = await mind.search('lease recovery', { scopes: [] });
  assert.ok(all.results.length >= 2, 'unfiltered search sees both cards');

  const sols = await mind.search('lease recovery',
    { scopes: [], cardKinds: ['solution'] });
  assert.ok(sols.results.length >= 1);
  for (const r of sols.results) {
    assert.equal(r.card_kind, 'solution', 'card_kinds must narrow, not widen');
  }
});

// ── P2: related technical expertise ────────────────────────────────────────
test('P2: expertise groups per home and never leaks hive holders', async () => {
  await pub({ title: 'Satellite pipeline A',
    abstract: 'Geospatial pipelines for crop imagery.', kind: 'expertise',
    visibility: 'public' });
  await pub({ title: 'Satellite pipeline B',
    abstract: 'More geospatial crop imagery work.', kind: 'expertise',
    visibility: 'public' });
  // a SECOND home, holding only a hive card — grouping is per home, and
  // an anonymous reader must never learn that home exists
  const other = await mind.publish(
    { title: 'Hive-only satellite work',
      abstract: 'Geospatial work kept in the hive.', kind: 'expertise' },
    { principal: 'visitor:other-home', node_id: 'yalla' });
  assert.ok(!other.error, JSON.stringify(other));

  const anon = await mind.expertise({ concept: 'geospatial', scopes: [] });
  assert.equal(anon.identified, false);
  assert.equal(anon.expertise.length, 1, 'anon sees only the public holder');
  assert.equal(anon.expertise[0].cards, 2);
  assert.equal(anon.expertise[0].node_id, null);
  assert.equal(anon.expertise.some((h) => h.principal === 'visitor:other-home'), false,
    'the hive-only home must not leak into an anonymous rollup');

  const signed = await mind.expertise({ concept: 'geospatial', scopes: ['node:ashy'] });
  const cards = signed.expertise.reduce((n, h) => n + h.cards, 0);
  assert.equal(cards, 3, 'a signed caller sees every holder');
  const otherHome = signed.expertise.find((h) => h.principal === 'visitor:other-home');
  assert.ok(otherHome && otherHome.cards === 1 && otherHome.node_id === 'yalla',
    'per-home grouping keeps the second home whole and named');

  // wrong concept → honest empty, never a partial lie
  const none = await mind.expertise({ concept: 'knitting', scopes: ['node:ashy'] });
  assert.equal(none.expertise.length, 0);
});

// ── P3: emerging ideas ─────────────────────────────────────────────────────
function _backdate(title, days) {
  const c = mind._mem().cards.find((x) => x.title === title);
  assert.ok(c, `card not found: ${title}`);
  c.created_at = new Date(Date.now() - days * 86400000).toISOString();
}

test('P3: rise flags ≥2 homes up-vs-prior — one home is never a trend', async () => {
  // current window: two homes on geospatial, one home on translation
  await pub({ title: 'Sat A', abstract: 'Satellite imagery crop work',
    visibility: 'public' });
  await mind.publish(
    { title: 'Sat B', abstract: 'Satellite imagery ndvi work', visibility: 'public' },
    { principal: 'visitor:home2' });
  await pub({ title: 'Trans one', abstract: 'Translation notes for documents',
    visibility: 'public' });
  // prior window: home1 already had a geospatial card 8 days ago
  await pub({ title: 'Sat old', abstract: 'Satellite imagery archive',
    visibility: 'public' });
  _backdate('Sat old', 8);

  const out = await mind.emerging({ scopes: [] });
  assert.equal(out.rise.observed, true);
  const geo = out.rise.concepts.find((r) => r.concept === 'geospatial');
  assert.ok(geo, `geospatial missing from ${JSON.stringify(out.rise.concepts)}`);
  assert.equal(geo.cards, 2, 'current window counts only the current window');
  assert.equal(geo.cards_prev, 1, 'prior window is measured, not assumed');
  assert.equal(geo.homes, 2);
  assert.equal(geo.rising, true);
  assert.equal(geo.emerging, true);
  assert.ok(out.rise.emerging.some((r) => r.concept === 'geospatial'));

  const tr = out.rise.concepts.find((r) => r.concept === 'translation');
  if (tr) {
    assert.equal(tr.homes, 1, 'a second home must actually exist');
    assert.equal(tr.emerging, false,
      "one home's diary is not a trend — homes >= 2 is the gate");
  }
});

test('P3: no cards in the window → null, never zero (the null law)', async () => {
  const out = await mind.emerging({ scopes: [] });
  assert.equal(out.rise.observed, false);
  assert.equal(out.rise.concepts, null, 'no data reports null, never 0');
  assert.equal(out.rise.emerging, null);
  assert.equal(out.novelty.state, 'insufficient_data');
  assert.equal(out.novelty.cards, null);
});

test('P3: law 5 — a hive home never makes an anonymous trend', async () => {
  await pub({ title: 'Pub satellite', abstract: 'Satellite imagery public work',
    visibility: 'public' });
  await mind.publish(
    { title: 'Hive satellite', abstract: 'Satellite imagery hidden work' },
    { principal: 'visitor:home2' });   // hive (default)

  const anon = await mind.emerging({ scopes: [] });
  const anonGeo = (anon.rise.concepts || []).find((r) => r.concept === 'geospatial');
  assert.ok(anonGeo);
  assert.equal(anonGeo.homes, 1, 'the hive home must not count for anon');
  assert.equal(anonGeo.emerging, false, 'anon must not see a phantom trend');

  const signed = await mind.emerging({ scopes: ['node:ashy'] });
  const sigGeo = (signed.rise.concepts || []).find((r) => r.concept === 'geospatial');
  assert.equal(sigGeo.homes, 2, 'a signed caller sees both homes');
  assert.equal(sigGeo.emerging, true);
});

test('P3: novelty — linear AE scores only above the data floor, deterministically', async () => {
  // below the floor → honest refusal
  await pub({ title: 'One lonely card', abstract: 'Satellite imagery work',
    visibility: 'public' });
  const poor = await mind.emerging({ scopes: [] });
  assert.equal(poor.novelty.state, 'insufficient_data');
  assert.equal(poor.novelty.cards, null, 'never a fabricated score');
  assert.equal(poor.novelty.need.cards, 10);

  // above the floor: ≥10 cards, ≥3 concept dims
  mind._reset();
  const seeds = [
    'Satellite imagery crop classification', 'Satellite ndvi terrain work',
    'Translation of technical documents', 'Translation memory for manuals',
    'Code generation for parsers', 'Programming test suites',
    'Satellite imagery coastal mapping', 'Language detection heuristics',
    'Compiler code optimization', 'Satellite aerial observations',
    'Document translation workflows', 'Code review automation',
  ];
  for (let i = 0; i < seeds.length; i++) {
    await pub({ title: `Card ${i} — ${seeds[i]}`, abstract: seeds[i],
      visibility: 'public' });
  }
  const out = await mind.emerging({ scopes: [] });
  assert.equal(out.novelty.state, 'ok', JSON.stringify(out.novelty).slice(0, 200));
  assert.ok(out.novelty.n >= 10 && out.novelty.dims >= 3);
  assert.equal(out.novelty.k, 2, 'the honest small number, not a fitted one');
  for (const c of out.novelty.cards) {
    if (c.novelty === null) continue;
    assert.ok(c.novelty >= 0 && c.novelty <= 1, `novelty out of range: ${c.novelty}`);
  }
  assert.ok(out.novelty.cards.length > 0);

  // determinism: same cards → same scores, same order (tie-break on card_id)
  const again = await mind.emerging({ scopes: [] });
  assert.deepEqual(
    again.novelty.cards.map((c) => [c.card_id, c.novelty]),
    out.novelty.cards.map((c) => [c.card_id, c.novelty]));
});

// ── local-first (law 4) ────────────────────────────────────────────────────
test('law 4: the whole path works with pool === null (memory ring)', async () => {
  assert.ok(mind._mem());
  const card = await pub({ title: 'Offline knowledge', visibility: 'public' });
  assert.ok(card.card_id);
  const got = await mind.get(card.card_id, { scopes: [] });
  assert.ok(got.card);
  const found = await mind.search('offline knowledge', { scopes: [] });
  assert.ok(found.results.length >= 1);
  const t = await mind.topics({ scopes: [] });
  assert.ok(Array.isArray(t.topics));
});
