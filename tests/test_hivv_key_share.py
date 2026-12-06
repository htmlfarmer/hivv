#!/usr/bin/env python3
"""tests/test_hivv_key_share.py — HIVV-KEYS (HIVV_KEYS_PLAN.md): your keys,
your box, one AI per conversation.

Covers:
  · migration 055: idempotent shape, the two share columns, the CHECKs
  · the JS laws via node (the deploy gate is PYTEST — these pins are what
    actually gates a deploy):
      L2  the personal-key BINDING is enforced (the AIKey.principal leak)
      L3  the share is a ceiling; 2% of nothing is nothing; the owner's own
          traffic never counts against it
      L4  one AI per conversation — a preference, never a pin
      · the cloud tier honours the privacy gate (the regression the
        free-pools refactor dropped)
      · PROVIDER_DEFAULTS has no duplicate keys (the MiniMax model that
        silently disappeared)
  · the server surface: the share fields on the donation door, the share
    update door, the user api-key door, conversation_id plumbing

No network, no $HOME writes, no database.
"""
import json
import re
import subprocess
import unittest
from pathlib import Path

REPO = Path(__file__).resolve().parent.parent
API = REPO / "api"
MIGRATIONS = API / "migrations"


def _node(script: str):
    """Run a node script (cwd=api) and return its parsed JSON output."""
    proc = subprocess.run(
        ["node", "-e", script],
        cwd=str(API), capture_output=True, text=True, timeout=60,
    )
    if proc.returncode != 0:
        raise AssertionError(f"node failed ({proc.returncode}): {proc.stderr[-2000:]}")
    out = proc.stdout.strip()
    if not out:
        raise AssertionError("node produced no output")
    return json.loads(out)


class TestMigration055(unittest.TestCase):
    """055_ai_key_share.sql — the share lives on the KEY."""

    def setUp(self):
        self.sql = (MIGRATIONS / "055_ai_key_share.sql").read_text()

    def test_the_two_share_columns_exist(self):
        self.assertIn("ALTER TABLE ai_keys ADD COLUMN IF NOT EXISTS share_pct", self.sql)
        self.assertIn(
            "ALTER TABLE ai_keys ADD COLUMN IF NOT EXISTS share_max_tokens_per_day", self.sql)

    def test_the_migration_is_idempotent(self):
        # Every statement must be safe to run twice — the deploy applies
        # migrations on every release, and a duplicate is a failed deploy.
        for stmt in ("ALTER TABLE ai_keys ADD COLUMN IF NOT EXISTS share_pct",
                     "ALTER TABLE ai_keys ADD COLUMN IF NOT EXISTS share_max_tokens_per_day"):
            self.assertIn(stmt, self.sql)
        self.assertIn("DROP CONSTRAINT IF EXISTS ai_keys_share_pct_range", self.sql)
        self.assertIn("DROP CONSTRAINT IF EXISTS ai_keys_share_max_positive", self.sql)
        self.assertIn("CREATE INDEX IF NOT EXISTS idx_ai_keys_shared", self.sql)

    def test_the_share_is_bounded_by_a_check_constraint(self):
        # A percentage with no ceiling is a hole; a ceiling with no percentage
        # is a flat grant. The range must be enforced by the DATABASE, not by
        # a validator that a future writer forgets.
        self.assertTrue(
            re.search(r"CHECK \(share_pct IS NULL OR \(share_pct >= 0 AND share_pct <= 100\)\)", self.sql),
            "share_pct must be bounded by a CHECK constraint")
        self.assertTrue(
            re.search(r"CHECK \(share_max_tokens_per_day IS NULL OR share_max_tokens_per_day >= 0\)", self.sql),
            "share_max_tokens_per_day must be bounded by a CHECK constraint")

    def test_every_pre_existing_key_shares_nothing(self):
        self.assertIn("UPDATE ai_keys SET share_pct = 0 WHERE share_pct IS NULL", self.sql)


class TestTheBindingLaw(unittest.TestCase):
    """L2 — a personal key answers to its owner and nobody else."""

    def test_aikey_loads_the_principal(self):
        """REGRESSION: AIKey never loaded the principal column, so a node- or
        visitor-bound key read as 'donated' and was spent HIVE-WIDE."""
        out = _node("""
          const {AIKey} = require('./lib/providers');
          const k = new AIKey({id: 1, key_value: 'x', principal: 'node:ashy'});
          const donated = new AIKey({id: 2, key_value: 'x'});
          const share = new AIKey({id: 3, key_value: 'x', share_pct: '2',
                                   share_max_tokens_per_day: '5000'});
          console.log(JSON.stringify({
            principal: k.principal,
            donatedPrincipal: donated.principal,
            sharePct: share.sharePct,
            shareMax: share.shareMaxTokensPerDay,
          }));
        """)
        self.assertEqual(out["principal"], "node:ashy")
        self.assertIsNone(out["donatedPrincipal"])
        self.assertEqual(out["sharePct"], 2)
        self.assertEqual(out["shareMax"], 5000)

    def test_a_node_bound_key_is_not_hive_wide(self):
        out = _node("""
          const {AIKey} = require('./lib/providers');
          const keyShare = require('./lib/key-share');
          const k = new AIKey({id: 1, key_value: 'x', principal: 'node:ashy'});
          console.log(JSON.stringify({
            owned: !!keyShare.isOwned(k),
            itsBee: keyShare.isOwnerCaller(k, null, ['node:ashy']),
            otherBee: keyShare.isOwnerCaller(k, null, ['node:yalla']),
            nobody: keyShare.isOwnerCaller(k, null, null),
          }));
        """)
        self.assertTrue(out["owned"])
        self.assertTrue(out["itsBee"])
        self.assertFalse(out["otherBee"])
        self.assertFalse(out["nobody"])

    def test_a_key_may_name_several_owners(self):
        out = _node("""
          const {AIKey} = require('./lib/providers');
          const keyShare = require('./lib/key-share');
          const k = new AIKey({id: 1, key_value: 'x', principal: 'user:5,node:ashy'});
          console.log(JSON.stringify({
            user: keyShare.isOwnerCaller(k, 5, ['user:5']),
            bee: keyShare.isOwnerCaller(k, null, ['node:ashy']),
            stranger: keyShare.isOwnerCaller(k, 9, ['user:9']),
          }));
        """)
        self.assertTrue(out["user"])
        self.assertTrue(out["bee"])
        self.assertFalse(out["stranger"])


class TestTheShareLaw(unittest.TestCase):
    """L3 — a share is a CEILING, not a hole."""

    def test_two_percent_of_the_owners_daily_tokens(self):
        out = _node("""
          const keyShare = require('./lib/key-share');
          const kd = require('./lib/key-donation');
          kd._resetKeyWindows();
          const k = {id: 1, principal: 'user:5', sharePct: 2};
          kd.noteKeyTokens(1, 10000);
          console.log(JSON.stringify(keyShare.shareAllowance(k, {})));
        """)
        self.assertTrue(out["allowed"])
        self.assertEqual(out["reason"], "share_ok")
        self.assertEqual(out["ratioCap"], 200)
        self.assertEqual(out["allowedShared"], 200)

    def test_two_percent_of_nothing_is_nothing(self):
        out = _node("""
          const keyShare = require('./lib/key-share');
          const kd = require('./lib/key-donation');
          kd._resetKeyWindows();
          const k = {id: 2, principal: 'user:5', sharePct: 2};
          console.log(JSON.stringify(keyShare.shareAllowance(k, {})));
        """)
        self.assertFalse(out["allowed"])
        self.assertEqual(out["reason"], "share_no_owner_spend")
        self.assertEqual(out["allowedShared"], 0)

    def test_the_owner_never_counts_against_the_share(self):
        out = _node("""
          const keyShare = require('./lib/key-share');
          const kd = require('./lib/key-donation');
          kd._resetKeyWindows();
          const k = {id: 3, principal: 'user:5', sharePct: 2};
          kd.noteKeyTokens(3, 10000);
          console.log(JSON.stringify({
            owner: keyShare.shareAllowance(k, {userId: 5, scopes: ['user:5']}),
            hive: keyShare.shareAllowance(k, {}),
          }));
        """)
        self.assertTrue(out["owner"]["allowed"])
        self.assertEqual(out["owner"]["reason"], "owner")
        self.assertEqual(out["hive"]["sharedTokens"], 0,
                         "the owner's spend is not the hive's spend")
        self.assertEqual(out["hive"]["allowedShared"], 200)

    def test_the_absolute_ceiling_can_only_lower_the_ratio(self):
        out = _node("""
          const keyShare = require('./lib/key-share');
          const kd = require('./lib/key-donation');
          kd._resetKeyWindows();
          const k = {id: 4, principal: 'user:5', sharePct: 50, shareMaxTokensPerDay: 50};
          kd.noteKeyTokens(4, 10000);
          console.log(JSON.stringify(keyShare.shareAllowance(k, {})));
        """)
        self.assertEqual(out["ratioCap"], 5000)
        self.assertEqual(out["cap"], 50)

    def test_the_share_never_relaxes_ownership(self):
        out = _node("""
          const keyShare = require('./lib/key-share');
          const kd = require('./lib/key-donation');
          kd._resetKeyWindows();
          const shared = {id: 5, principal: 'user:5', sharePct: 2};
          const priv = {id: 6, principal: 'user:5'};
          kd.noteKeyTokens(5, 10000);
          console.log(JSON.stringify({
            shared: keyShare.shareAllowance(shared, {}).allowed,
            private: keyShare.shareAllowance(priv, {}).allowed,
          }));
        """)
        self.assertTrue(out["shared"])
        self.assertFalse(out["private"],
                         "a key with no share stays unreachable by the hive")

    def test_the_donation_door_validates_the_share(self):
        out = _node("""
          const kd = require('./lib/key-donation');
          const req = {ip: '127.0.0.1', headers: {'user-agent': 'pytest'}};
          (async () => {
            const bad = await kd.validateDonation(req,
              {provider: 'mimo', api_key: 'x'.repeat(40), share_pct: 250});
            const good = await kd.validateDonation(req,
              {provider: 'mimo', api_key: 'x'.repeat(40), share_pct: 2,
               share_max_tokens_per_day: 1000});
            console.log(JSON.stringify({
              badOk: bad.ok, badStatus: bad.status,
              goodOk: good.ok, pct: good.plan && good.plan.share_pct,
              max: good.plan && good.plan.share_max_tokens_per_day,
            }));
          })();
        """)
        self.assertFalse(out["badOk"])
        self.assertEqual(out["badStatus"], 400)
        self.assertTrue(out["goodOk"])
        self.assertEqual(out["pct"], 2)
        self.assertEqual(out["max"], 1000)

    def test_mimo_and_minimax_are_donatable(self):
        out = _node("""
          const kd = require('./lib/key-donation');
          console.log(JSON.stringify({
            mimo: kd.KNOWN_PROVIDERS.has('mimo'),
            xiaomi: kd.KNOWN_PROVIDERS.has('xiaomi'),
            minimax: kd.KNOWN_PROVIDERS.has('minimax'),
          }));
        """)
        self.assertTrue(out["mimo"], "mimo was routable but NOT donatable")
        self.assertTrue(out["xiaomi"])
        self.assertTrue(out["minimax"])


class TestOneAiPerConversation(unittest.TestCase):
    """L4 — the context stays hot with ONE model."""

    def test_the_fingerprint_is_stable_as_the_transcript_grows(self):
        out = _node("""
          const a = require('./lib/conversation-affinity');
          const t1 = [{role: 'user', content: 'fix the failing test'}];
          const t9 = [{role: 'user', content: 'fix the failing test'},
                      {role: 'assistant', content: 'on it'},
                      {role: 'user', content: 'now the other one'}];
          console.log(JSON.stringify({
            same: a.conversationKey(t1) === a.conversationKey(t9),
            different: a.conversationKey(t1) !== a.conversationKey([{role:'user',content:'other'}]),
            explicit: a.conversationKey(t1, 'sess-1'),
            empty: a.conversationKey([]),
          }));
        """)
        self.assertTrue(out["same"])
        self.assertTrue(out["different"])
        self.assertEqual(out["explicit"], "id:sess-1")
        self.assertIsNone(out["empty"])

    def test_the_affinity_is_a_preference_never_a_pin(self):
        out = _node("""
          const a = require('./lib/conversation-affinity');
          a.reset();
          const msgs = [{role: 'user', content: 'a question'}];
          const key = a.conversationKey(msgs);
          a.set(key, 'minimax', 'MiniMax-M3.1-Flash');
          const cands = [{name: 'mimo'}, {name: 'minimax'}, {name: 'openai'}];
          const r = a.prefer(key, cands);
          console.log(JSON.stringify({
            order: r.candidates.map(c => c.name),
            affinity: r.affinity && r.affinity.provider,
          }));
        """)
        self.assertEqual(out["order"], ["minimax", "mimo", "openai"])
        self.assertEqual(out["affinity"], "minimax")

    def test_the_cloud_trier_moves_the_remembered_provider_first(self):
        out = _node("""
          const AIRouter = require('./lib/router');
          const affinity = require('./lib/conversation-affinity');
          const {AIProvider} = require('./lib/providers');
          const r = Object.create(AIRouter.prototype);
          const order = [];
          r._cloudCandidates = () => ({candidates: [
            {name: 'mimo', provider: new AIProvider({id: 'mimo', name: 'mimo', is_cloud: true})},
            {name: 'minimax', provider: new AIProvider({id: 'minimax', name: 'minimax', is_cloud: true})},
          ]});
          r.selectKey = (id) => { order.push(id); return null; };
          const msgs = [{role: 'user', content: 'the same first question'}];
          affinity.set(affinity.conversationKey(msgs), 'minimax', null);
          r._tryCloudTier(msgs, null, {privacy: 'any'}, null, null).then(() => {
            console.log(JSON.stringify({order}));
          });
        """)
        self.assertEqual(out["order"], ["minimax", "mimo"])


class TestThePrivacyGate(unittest.TestCase):
    """The cloud tier must REFUSE the cloud when privacy forbids it."""

    def test_privacy_hive_refuses_the_cloud_tier(self):
        out = _node("""
          const AIRouter = require('./lib/router');
          const r = Object.create(AIRouter.prototype);
          let built = 0;
          r._cloudCandidates = () => { built++; return {candidates: []}; };
          (async () => {
            const res = await r._tryCloudTier([{role:'user',content:'hi'}], null,
              {privacy: 'hive'}, null, null);
            await r._tryCloudTier([{role:'user',content:'hi'}], null,
              {privacy: 'any'}, null, null);
            console.log(JSON.stringify({ok: res.ok, blocked: res.privacyBlocked, built}));
          })();
        """)
        self.assertFalse(out["ok"])
        self.assertTrue(out["blocked"], "privacy 'hive' must refuse the cloud tier")
        self.assertEqual(out["built"], 1, "only the privacy:'any' call built candidates")


class TestTheOwnersKeyComesFirst(unittest.TestCase):
    """The caller who brought the key answers first."""

    def test_the_owner_is_detected_and_a_donation_is_not(self):
        out = _node("""
          const AIRouter = require('./lib/router');
          const r = Object.create(AIRouter.prototype);
          const owned = {key: {id: 1, userId: 5, principal: 'user:5', sharePct: 0,
            model: '*', priority: 50, weight: 1, isShared: false,
            maxRequestsPerHour: null, maxTokensPerDay: null,
            isAvailable: () => true, keyName: 'mine'}};
          const donated = {key: {id: 2, userId: null, principal: null, sharePct: 0,
            model: '*', priority: 50, weight: 1, isShared: false,
            maxRequestsPerHour: null, maxTokensPerDay: null,
            isAvailable: () => true, keyName: 'donated'}};
          r.keysByProvider = new Map([[7, [owned]]]);
          const isOwner = r._callerOwnsACloudKey({userId: 5, keyScopes: ['user:5']});
          const isStranger = r._callerOwnsACloudKey({userId: 9, keyScopes: ['user:9']});
          r.keysByProvider = new Map([[7, [donated]]]);
          const donation = r._callerOwnsACloudKey({userId: 5, keyScopes: ['user:5']});
          console.log(JSON.stringify({isOwner, isStranger, donation}));
        """)
        self.assertTrue(out["isOwner"])
        self.assertFalse(out["isStranger"])
        self.assertFalse(out["donation"],
                         "a donation is nobody's key — the free bees still serve everyone")

    def test_the_owner_answers_before_the_local_tier(self):
        out = _node("""
          const AIRouter = require('./lib/router');
          const r = Object.create(AIRouter.prototype);
          const order = [];
          r.keysByProvider = new Map([[7, [{key: {id: 1, userId: 5, principal: 'user:5',
            sharePct: 0, model: '*', priority: 50, weight: 1, isShared: false,
            maxRequestsPerHour: null, maxTokensPerDay: null,
            isAvailable: () => true, keyName: 'mine'}}]]]);
          r._tryCloudTier = async () => { order.push('cloud'); return {ok: true}; };
          r.tryLocalAI = async () => { order.push('local'); return {ok: false}; };
          r._localSaturated = () => false;
          r._tryRelay = async () => { order.push('relay'); return {ok: false}; };
          r.routeWithFailover([{role: 'user', content: 'hi'}], {
            userId: 5, keyScopes: ['user:5'], privacy: 'any', route: {},
          }).then(() => console.log(JSON.stringify({order})));
        """)
        self.assertEqual(out["order"][0], "cloud",
                         "the caller's OWN key answers first — the free bees serve everyone else")

    def test_the_privacy_gate_still_wins_over_the_owner(self):
        out = _node("""
          const AIRouter = require('./lib/router');
          const r = Object.create(AIRouter.prototype);
          const order = [];
          r.keysByProvider = new Map([[7, [{key: {id: 1, userId: 5, principal: 'user:5',
            sharePct: 0, model: '*', priority: 50, weight: 1, isShared: false,
            maxRequestsPerHour: null, maxTokensPerDay: null,
            isAvailable: () => true, keyName: 'mine'}}]]]);
          r._tryCloudTier = async () => { order.push('cloud'); return {ok: true}; };
          r.tryLocalAI = async () => { order.push('local'); return {ok: true, provider: 'a-bee'}; };
          r._localSaturated = () => false;
          r._tryRelay = async () => { order.push('relay'); return {ok: false}; };
          r.routeWithFailover([{role: 'user', content: 'hi'}], {
            userId: 5, keyScopes: ['user:5'], privacy: 'hive', route: {},
          }).then(() => console.log(JSON.stringify({order})));
        """)
        self.assertNotIn("cloud", out["order"],
                         "privacy 'hive' forbids the cloud even for the owner's own key")


class TestTheReceiptNamesTheWinner(unittest.TestCase):
    """A reply that cannot name its provider is a reply nobody can trust."""

    def test_the_cloud_tier_names_itself(self):
        out = _node("""
          const AIRouter = require('./lib/router');
          const r = Object.create(AIRouter.prototype);
          r.maxRetries = 1;
          r._cloudCandidates = () => ({candidates: [
            {name: 'minimax', provider: {id: 4, name: 'minimax', is_cloud: true}},
          ]});
          r.selectKey = () => ({key: {id: 1, keyName: 'mine'}});
          r._clientFor = () => ({makeRequest: async () => ({ok: true, latency: 5,
            data: {choices: [{message: {content: 'hi'}}]}})});
          r._noteProviderSpend = () => {};
          r._tryCloudTier([{role: 'user', content: 'hi'}], null,
            {privacy: 'any'}, null, null).then(res =>
            console.log(JSON.stringify({ok: res.ok, provider: res.provider,
              answeredBy: res.answeredBy, servedModel: res.servedModel})));
        """)
        self.assertTrue(out["ok"])
        self.assertEqual(out["provider"], "minimax")
        self.assertEqual(out["answeredBy"], "minimax/auto (cloud)",
                         "the receipt must NAME the provider that answered")


class TestTheChatPath(unittest.TestCase):
    """A BASE url is not a CHAT url."""

    def test_a_base_url_gets_the_chat_path(self):
        out = _node("""
          const {resolveChatEndpoint} = require('./lib/providers');
          const base = (over) => Object.assign({
            providerName: 'minimax', keyEndpoint: null, providerDefault: null,
            pool: null, model: 'x', format: 'openai'}, over || {});
          console.log(JSON.stringify({
            keyBase: resolveChatEndpoint(base({keyEndpoint: 'https://api.minimax.io/v1'})),
            providerBase: resolveChatEndpoint(base({providerDefault: 'https://token-plan-sgp.xiaomimimo.com/v1'})),
            full: resolveChatEndpoint(base({keyEndpoint: 'https://api.minimax.io/v1/chat/completions'})),
            anthropic: resolveChatEndpoint(base({providerName: 'anthropic',
              providerDefault: 'https://api.anthropic.com', format: 'anthropic'})),
            none: resolveChatEndpoint(base({})),
          }));
        """)
        self.assertEqual(out["keyBase"], "https://api.minimax.io/v1/chat/completions")
        self.assertEqual(out["providerBase"],
                         "https://token-plan-sgp.xiaomimimo.com/v1/chat/completions")
        self.assertEqual(out["full"], "https://api.minimax.io/v1/chat/completions")
        self.assertEqual(out["anthropic"], "https://api.anthropic.com/v1/messages")
        self.assertIsNone(out["none"], "no url is still no url — never a guess")


class TestProviderDefaults(unittest.TestCase):
    """PROVIDER_DEFAULTS is a literal — a duplicate key is invisible at runtime."""

    def test_no_provider_is_defined_twice(self):
        src = (API / "lib" / "providers.js").read_text()
        body = src[src.index("const PROVIDER_DEFAULTS = {"):src.index("class AIProvider")]
        names = re.findall(r"^    '([^']+)':", body, re.M)
        dupes = sorted({n for n in names if names.count(n) > 1})
        self.assertEqual(dupes, [],
                         f"PROVIDER_DEFAULTS defines {dupes} twice — the last one wins")

    def test_minimax_and_mimo_have_a_default_model(self):
        out = _node("""
          const {PROVIDER_DEFAULTS, resolveModel} = require('./lib/providers');
          console.log(JSON.stringify({
            minimaxModel: PROVIDER_DEFAULTS.minimax.model || null,
            mimoModel: PROVIDER_DEFAULTS.mimo.model || null,
            minimaxResolved: resolveModel('auto', null, PROVIDER_DEFAULTS.minimax.model),
            mimoResolved: resolveModel('auto', null, PROVIDER_DEFAULTS.mimo.model),
          }));
        """)
        # A duplicate 'minimax' key silently stripped the model — and then
        # resolveModel('auto') returned null and every auto-routed request
        # died with "no model configured".
        self.assertIsNotNone(out["minimaxModel"])
        self.assertIsNotNone(out["mimoModel"])
        self.assertEqual(out["minimaxResolved"], out["minimaxModel"])
        self.assertEqual(out["mimoResolved"], out["mimoModel"])


class TestServerSurface(unittest.TestCase):
    """The doors the CLI and OpenCode depend on."""

    def setUp(self):
        self.src = (API / "server.js").read_text()

    def _section(self, start_marker, end_marker):
        i = self.src.index(start_marker)
        j = self.src.index(end_marker, i)
        return self.src[i:j]

    def test_the_donation_door_carries_the_share(self):
        body = self._section("app.post('/api/keys/donate'", "app.get('/api/keys/usage'")
        flat = body.replace(" ", "").replace("\n", "")
        self.assertIn("share_pct,share_max_tokens_per_day,access_scope,share_to}=req.body||{}", flat)
        self.assertIn("share_pct,share_max_tokens_per_day,access_scope,share_to,max_requests_per_hour", flat,
                      "validateDonation must receive the share or it is a dead param")
        self.assertIn("access_scope,share_to,max_tokens_per_month,model_deny,usage_token)",
                      flat, "the INSERT must persist the share and the access scope")
        self.assertIn("share_pct:plan.share_pct", flat,
                      "the donor must be told what the hive may spend")

    def test_there_is_a_share_update_door(self):
        self.assertIn("app.patch('/api/keys/:id/share'", self.src)
        # Only the OWNER may change the share — the same rule that decides
        # who may SPEND the key.
        body = self._section("app.patch('/api/keys/:id/share'", "app.put('/api/keys/:id'")
        self.assertIn("code: 'NOT_OWNER'", body)

    def test_there_is_a_user_api_key_door(self):
        # users.api_key was the credential the /v1 surface authenticates and
        # the one OpenCode carries — and NOTHING could mint one.
        self.assertIn("app.post('/api/auth/api-key'", self.src)
        self.assertIn("app.get('/api/auth/api-key'", self.src)

    def test_the_bearer_token_is_a_key_binding_scope(self):
        # One identity, one set of rights: the token OpenCode carries could
        # chat on a personal key but never MANAGE one.
        self.assertTrue(
            re.search(r"scopes\.push\(.user:\$\{bearerId\}.\)", self.src),
            "the Bearer users.api_key must be a key-binding scope")

    def test_a_personal_key_binds_to_every_verified_scope(self):
        self.assertIn("const boundPrincipal = isPersonal ? scopes.join(',') : null;", self.src)

    def test_conversation_id_is_plumbed_into_both_chat_doors(self):
        self.assertGreaterEqual(self.src.count("conversation_id:"), 2)


if __name__ == "__main__":
    unittest.main()

class TestTheStateDoor(unittest.TestCase):
    """PATCH /api/keys/:id/state — activate / deactivate / re-pin a model.

    Why a NEW door and not the old PUT: the old one is session + CSRF, and the
    CLI cannot hold a session — it holds the OWNER's api key. Same auth shape
    as the share door, so "one identity, one set of rights" holds.
    """

    def setUp(self):
        self.src = (API / "server.js").read_text()

    def test_the_state_door_exists_and_is_bearer_capable(self):
        self.assertIn("app.patch('/api/keys/:id/state'", self.src)
        # it must use the SAME identity resolution as the share door
        i = self.src.index("app.patch('/api/keys/:id/state'")
        body = self.src[i:i + 3000]
        self.assertIn("await keyScopesOf(req)", body,
                      "the state door must resolve the caller's VERIFIED scopes")
        self.assertIn("_ownsKeyRow(row, scopes)", body,
                      "only the OWNER may retire a key")

    def test_the_donation_hands_back_the_handle_first(self):
        # the token is the one field the donor is told to keep — it must not
        # be pushed out of the response by the fields that follow it
        src = (API / "server.js").read_text()
        i = src.index("app.post('/api/keys/donate'")
        body = src[i:i + 12000]
        j = body.index("res.json(")
        window = body[j:j + 600]
        self.assertIn("usage_token", window,
                      "the donor's handle must ride the success response")

    def test_the_by_name_door_retires_every_row_of_that_name(self):
        # The local file knows ONE id; the hive may hold another it never
        # learned about. Retiring only the known one leaves TWO live keys —
        # and only one of them is ever retired.
        self.assertIn("app.patch('/api/keys/state'", self.src)
        i = self.src.index("app.patch('/api/keys/state'")
        body = self.src[i:i + 3000]
        self.assertIn("await keyScopesOf(req)", body)
        self.assertIn("_ownsKeyRow(row, scopes)", body,
                      "only the OWNER's rows are retired by name")
        self.assertIn("WHERE k.key_name = $1", body)

    def test_only_the_owner_may_change_a_key(self):
        self.assertIn("function _ownsKeyRow(row, scopes)", self.src)
        self.assertIn("code: 'NOT_OWNER'", self.src)

    def test_a_donation_has_no_owner_to_claim_it(self):
        # a row with NO owner is already hive-wide — nobody may claim it
        i = self.src.index("function _ownsKeyRow(row, scopes)")
        body = self.src[i:i + 900]
        self.assertIn("if (!row) {return false;}", body)

    def test_the_api_key_doors_accept_the_bearer(self):
        # the CLI holds the api key, never a cookie — the same question must
        # get the same answer on both doors
        self.assertIn("app.post('/api/auth/api-key', csrfValidate", self.src)
        self.assertIn("app.get('/api/auth/api-key'", self.src)
        self.assertIn("app.delete('/api/auth/api-key', csrfValidate", self.src)
        i = self.src.index("app.post('/api/auth/api-key', csrfValidate")
        body = self.src[i:i + 2000]
        self.assertIn("await _bearerUserId(req)", body,
                      "the Bearer api key must be able to rotate itself")
        self.assertIn("crypto.randomBytes(24).toString('hex')", body,
                      "a rotated key must be fresh material")


class TestTheDurableCounters(unittest.TestCase):
    """The counters the donor's usage door reads — and nobody wrote."""

    def test_the_spend_path_writes_the_counters(self):
        out = _node("""
          const AIRouter = require('./lib/router');
          const queries = [];
          const r = Object.create(AIRouter.prototype);
          r.pool = {query: (sql, params) => { queries.push({sql: String(sql), params: params || []});
                                             return Promise.resolve({rows: []}); }};
          r._noteDurableSpend(42, 1234);
          setImmediate(() => console.log(JSON.stringify(queries)));
        """)
        self.assertEqual(len(out), 1, "the counter must be written")
        self.assertIn("UPDATE ai_keys", out[0]["sql"])
        self.assertIn("total_requests", out[0]["sql"])
        self.assertIn("total_tokens_used", out[0]["sql"])
        self.assertIn("last_used_at", out[0]["sql"])
        self.assertEqual(out[0]["params"], [42, 1234])

    def test_the_counter_never_breaks_a_reply(self):
        out = _node("""
          const AIRouter = require('./lib/router');
          const r = Object.create(AIRouter.prototype);
          r.pool = {query: () => Promise.reject(new Error('the database is on fire'))};
          let threw = false;
          try { r._noteDurableSpend(7, 10); } catch (e) { threw = true; }
          setImmediate(() => console.log(JSON.stringify({threw})));
        """)
        self.assertFalse(out["threw"], "a failing counter must never break a reply")


class TestTheCliSurface(unittest.TestCase):
    """The CLI verbs the five improvements live in."""

    def setUp(self):
        self.src = (REPO / "public_html" / "hivv-cli.py").read_text()

    def test_the_status_verb_exists(self):
        self.assertIn("def cmd_keys_status(args)", self.src)
        self.assertIn("/api/keys/usage?token=", self.src)

    def test_the_rotate_hivv_verb_exists(self):
        self.assertIn("def cmd_keys_rotate_hivv(args)", self.src)
        self.assertIn('"/api/auth/api-key"', self.src)

    def test_replace_retires_the_old_row_first(self):
        self.assertIn("--replace", self.src)
        self.assertIn('http("PATCH", "/api/keys/state"', self.src)

    def test_the_effective_model_is_resolved(self):
        self.assertIn("def _key_effective_model(rec: dict) -> str:", self.src)

    def test_the_list_shows_the_model(self):
        self.assertIn("_key_effective_model(r)", self.src)

class TestTheStreamReportsItsUsage(unittest.TestCase):
    """A stream that ends without its usage costs nothing to know about.

    The hub talks to a cloud provider through a CAPTURE (not the socket), so
    the provider took the STREAMING branch - and that branch reported only a
    rough delta count and NO usage. The owner's tokens were therefore counted
    as ZERO, the share's base ("2% of YOUR daily tokens") was therefore always
    zero, and the hive's share could never open - no matter how much the
    owner spent.
    """

    def test_the_stream_branch_keeps_the_usage(self):
        out = _node("""
          const fs = require('fs');
          const src = fs.readFileSync('./lib/providers.js', 'utf8');
          const i = src.indexOf('THE USAGE, FROM THE STREAM');
          const j = src.indexOf('response.on(', i);
          console.log(JSON.stringify({
            found: i > -1,
            keepsUsage: src.includes('streamUsage = frame.usage'),
            resolvesUsage: src.includes('totalTokens: usage.totalTokens'),
            window: j > -1,
          }));
        """)
        self.assertTrue(out["found"], "the stream branch must document itself")
        self.assertTrue(out["keepsUsage"], "the usage block must be kept as it arrives")
        self.assertTrue(out["resolvesUsage"], "the usage must ride out with the reply")

class TestTheUsageShape(unittest.TestCase):
    """ONE shape for a provider's usage — the share's base depends on it."""

    def test_both_shapes_are_understood(self):
        out = _node("""
          const {normalizeUsage} = require('./lib/usage-shape');
          console.log(JSON.stringify({
            snake: normalizeUsage({total_tokens: 229, prompt_tokens: 212, completion_tokens: 17}),
            camel: normalizeUsage({totalTokens: 229, inputTokens: 212, outputTokens: 17}),
            none: normalizeUsage(null),
          }));
        """)
        self.assertEqual(out["snake"]["totalTokens"], 229)
        self.assertEqual(out["camel"]["totalTokens"], 229)
        self.assertEqual(out["none"]["totalTokens"], 0)

    def test_the_spend_path_uses_the_normaliser(self):
        src = (API / "lib" / "router.js").read_text()
        self.assertIn("usageShape.normalizeUsage(raw)", src,
                      "the spend path must normalise the usage before counting it")
        self.assertIn("require('./usage-shape')", src)

    def test_the_donation_returns_the_keys_own_id(self):
        # without it the CLI cannot change the share, retire the key, or
        # rotate it — every one of those said "not your key" on the owner's
        # own key
        src = (API / "server.js").read_text()
        i = src.index("app.post('/api/keys/donate'")
        body = src[i:i + 9000]
        self.assertIn("id: inserted.rows[0].id", body,
                      "the donation must hand back the key's own id")


class TestTheDonationReturnsItsId(unittest.TestCase):
    """The CLI's rotate / share / retire all need the key's id."""

    def test_the_cli_reads_the_id(self):
        src = (REPO / "public_html" / "hivv-cli.py").read_text()
        self.assertIn('resp.get("id") or resp.get("key_id")', src)


class TestTheSetupKnowsYourKeys(unittest.TestCase):
    """hivv setup must mention the keys, and doctor must check them."""

    def setUp(self):
        self.src = (REPO / "public_html" / "hivv-cli.py").read_text()

    def test_the_pieces_are_there(self):
        self.assertIn("def _key_opencode_providers", self.src)
        self.assertIn("def _key_wire_opencode", self.src)
        self.assertIn("def _doctor_keys_section", self.src)
        self.assertIn("def _key_offer_wiring", self.src)
        self.assertIn("def cmd_keys_wire", self.src)

    def test_the_wiring_never_puts_a_key_in_the_config(self):
        i = self.src.index("def _key_opencode_providers")
        j = self.src.index("def _key_wire_opencode", i)
        body = self.src[i:j]
        self.assertIn("{file:", body, "the config points at the key FILE")
        self.assertNotIn("'api_key': ", body, "never the key itself")
        self.assertNotIn('"api_key": "', body, "never the key itself")

    def test_the_doctor_checks_the_whole_chain(self):
        i = self.src.index("def _doctor_keys_section")
        body = self.src[i:i + 6000]
        self.assertIn("hub accepts the api key", body,
                      "a rotated key the file still holds is the quietest failure")
        self.assertIn("opencode config", body,
                      "a provider whose key file is missing is a 401 waiting to happen")
        self.assertIn("0700", body)
        self.assertIn("0600", body)

    def test_a_bare_url_is_an_add(self):
        # "hivv setup keys https://..." is the same flow one word shorter
        i = self.src.index("def cmd_keys(args)")
        body = self.src[i:i + 2000]
        self.assertIn('action.startswith(("http://", "https://"))', body)




class TestTheResponsesSurface(unittest.TestCase):
    """Codex speaks /v1/responses; HIVV spoke only /v1/chat/completions.

    A Codex pointed at hivv.org answered 404 "no such endpoint". The door
    is a TRANSLATOR: the same auth, the same quota, the same policy gate,
    the same router - wearing a different wire shape.
    """

    def test_the_door_exists(self):
        self.assertTrue((API / "lib" / "responses-door.js").exists())
        self.assertTrue((API / "lib" / "responses-adapter.js").exists())

    def test_the_chat_handler_is_named_so_the_two_doors_share_it(self):
        src = (API / "server.js").read_text()
        self.assertIn("async function chatCompletionsHandler(req, res) {", src)
        self.assertIn("app.post('/v1/chat/completions', chatCompletionsHandler);", src)
        self.assertIn("responses-door').register(app, chatCompletionsHandler);", src)

    def test_the_door_translates_and_delegates(self):
        src = (API / "lib" / "responses-door.js").read_text()
        # it delegates...
        self.assertIn("await chatHandler(req, res)", src)
        # ...and it does NOT route by itself
        self.assertNotIn("require('./router')", src)
        self.assertNotIn("pool.query", src)

    def test_the_adapter_has_the_laws(self):
        src = (API / "lib" / "responses-adapter.js").read_text()
        # R1 routing is not reimplemented
        self.assertIn("R1", src)
        # R2 the tool calls cross in the Responses shape
        self.assertIn("function_call", src)
        self.assertIn("toChatTool", src)
        # R3 the sequence is a contract
        self.assertIn("response.output_text.delta", src)
        self.assertIn("response.completed", src)
        # and the data type must equal the event name
        self.assertIn('type: data.type === "response" ? event : data.type', src)

    def test_the_openai_surface_advertises_the_responses_door(self):
        # a client that reads the manifest must find it
        src = (REPO / "public_html" / "openapi.yaml").read_text()
        self.assertIn("/v1/responses", src)


class TestTheDonationInsert(unittest.TestCase):
    """The donation INSERT must be SHAPE-CORRECT — it is the door every
    key goes through, and a mismatch is a 500 for everybody.

    The regression this pins: the access-scope columns (056) were added
    to the column list, the VALUES list was not extended, and every
    donation through /api/keys/donate died with "INSERT has more target
    columns than expressions". The hub could not register a key at all.
    """

    def _donate_insert(self):
        src = (API / "server.js").read_text()
        i = src.index("INSERT INTO ai_keys\n                (provider_id, user_id, key_value")
        return src[i:i + 900]

    def _split_top_level(self, text):
        """Split on commas that are not inside (), [] or quotes."""
        out, cur, depth, instr = [], "", 0, False
        for ch in text:
            if instr:
                cur += ch
                if ch == "'":
                    instr = False
                continue
            if ch == "'":
                instr = True
                cur += ch
                continue
            if ch in "([{":
                depth += 1
            elif ch in ")]}":
                depth -= 1
            if ch == "," and depth == 0:
                out.append(cur.strip())
                cur = ""
            else:
                cur += ch
        if cur.strip():
            out.append(cur.strip())
        return out

    def test_the_columns_the_values_and_the_params_all_count_the_same(self):
        block = self._donate_insert()
        # the COLUMN list: the first (...) after the table name
        c0 = block.index("(")
        c1 = block.index(")", c0)
        cols = self._split_top_level(block[c0 + 1:c1])
        # the VALUES list: the (...) after VALUES
        v0 = block.index("VALUES")
        v0 = block.index("(", v0)
        v1 = block.index(")", v0)
        vals = self._split_top_level(block[v0 + 1:v1])
        # the params array: the [...] after RETURNING id
        j = block.index("[", block.index("RETURNING id"))
        k = block.index("]", j)
        params = self._split_top_level(block[j + 1:k])

        placeholders = [v for v in vals if v.startswith("$")]
        self.assertEqual(
            len(cols), len(vals),
            "the INSERT has %d columns and %d values — Postgres refuses it"
            % (len(cols), len(vals)))
        self.assertEqual(
            len(placeholders), len(params),
            "the INSERT has %d placeholders and %d params" % (len(placeholders), len(params)))

    def test_the_new_columns_are_present_and_fed(self):
        block = self._donate_insert()
        for col in ("access_scope", "share_to"):
            self.assertIn(col, block, "the %s column must be in the INSERT" % col)
        self.assertIn("plan.access_scope", block)
        self.assertIn("plan.share_to", block)

    def test_the_values_have_a_slot_for_every_placeholder(self):
        block = self._donate_insert()
        v0 = block.index("VALUES")
        v0 = block.index("(", v0)
        v1 = block.index(")", v0)
        vals = self._split_top_level(block[v0 + 1:v1])
        numbers = sorted(int(v.lstrip("$")) for v in vals if v.startswith("$"))
        self.assertEqual(
            numbers, list(range(1, len(numbers) + 1)),
            "the placeholders must run $1..$N with no gap — a gap means a "
            "column was added without a value")


class TestTheAccessScope(unittest.TestCase):
    """WHO may spend a key - owner, hive, or a named list."""

    def setUp(self):
        self.src = (API / "server.js").read_text()
        self.cli = (REPO / "public_html" / "hivv-cli.py").read_text()

    def test_the_migration_exists_and_is_bounded(self):
        mig = (API / "migrations" / "056_ai_key_access.sql").read_text()
        self.assertIn("ALTER TABLE ai_keys ADD COLUMN IF NOT EXISTS access_scope", mig)
        self.assertIn("ALTER TABLE ai_keys ADD COLUMN IF NOT EXISTS share_to", mig)
        self.assertIn("CHECK (access_scope IS NULL OR access_scope IN ('owner', 'hive', 'list'))", mig)
        # a key that already carried a share MEANT the hive could use it
        self.assertIn("access_scope = 'hive'  WHERE access_scope IS NULL AND COALESCE(share_pct, 0) > 0", mig)

    def test_the_access_door_exists_and_is_owner_only(self):
        self.assertIn("app.patch('/api/keys/:id/access'", self.src)
        i = self.src.index("app.patch('/api/keys/:id/access'")
        body = self.src[i:i + 3000]
        self.assertIn("await keyScopesOf(req)", body)
        self.assertIn("_ownsKeyRow(row, scopes)", body,
                      "only the OWNER may widen a key")
        self.assertIn("code: 'NOT_OWNER'", body)

    def test_the_donation_carries_the_scope(self):
        self.assertIn("access_scope, share_to", self.src)

    def test_the_router_honours_the_scope(self):
        r = (API / "lib" / "router.js").read_text()
        self.assertIn("keyShare.maySpend", r,
                      "the access scope must be a HARD filter in the selection")
        ks = (API / "lib" / "key-share.js").read_text()
        self.assertIn("function maySpend", ks)
        self.assertIn("function grantees", ks)


    def test_the_doctor_names_who_may_spend_a_key(self):
        # A key that says "share 2%" but "owner" is PRIVATE with a number on
        # it - and the doctor must not hide that behind the share.
        self.assertIn('_scope = str(_r.get("access_scope") or "owner")', self.cli)
        self.assertIn('_line += f"  {_scope}"', self.cli)

    def test_the_cli_has_the_verbs(self):
        for verb in ("cmd_keys_access", "cmd_keys_grant", "cmd_keys_revoke", "cmd_keys_who"):
            self.assertIn(f"def {verb}(", self.cli, f"the CLI needs {verb}")
        self.assertIn("--watch", self.cli, "the live numbers must be watchable")
        self.assertIn("--access", self.cli)

    def test_hivv_now_shows_the_keys(self):
        # one screen: the hive AND the keys that serve it
        self.assertIn("KEYS", self.cli)

class TestTheLiveStatus(unittest.TestCase):
    """hivv keys status --watch: the LIVE numbers, every key, no name needed."""

    def setUp(self):
        self.cli = (REPO / "public_html" / "hivv-cli.py").read_text()

    def test_status_with_no_name_covers_every_key(self):
        # The question behind "status" is usually "is my share being spent",
        # and that is a question about ALL of the keys - not one.
        self.assertIn("def _key_status_all(", self.cli,
                      "there must be a screen for every key at once")
        self.assertIn("if not name:", self.cli,
                      "a bare hivv keys status must not demand a name")

    def test_status_can_watch(self):
        self.assertIn('sp_k.add_argument("--watch"', self.cli)
        self.assertIn("watching -- ctrl-c to stop", self.cli)

    def test_the_numbers_are_the_measured_ones(self):
        # The ceiling is a CEILING: the percentage of the owner's OWN measured
        # spend, and never more than the absolute cap.
        self.assertIn("ratio_cap = -(-owner_tokens * share_pct // 100)", self.cli)
        self.assertIn("ceiling = ratio_cap if share_max is None else min(ratio_cap, int(share_max))",
                      self.cli)
        self.assertIn("left = max(0, ceiling - used)", self.cli)

    def test_a_dead_door_is_named_not_guessed(self):
        self.assertIn("the hub window door did not answer", self.cli,
                      "a door that does not answer must be named, never zeroed")
