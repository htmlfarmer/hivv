"""hivv set · name · clear — ONE catalog for every knob this tool can turn.

Why this exists (the gap it closes)
-----------------------------------
Three surfaces already did a slice of it — "hivv llm config --set" (this box),
"hivv prefs set|privacy|self" (you, on the hub) and a dozen on/off verbs — and
none could answer the first question anyone asks: WHAT can I set? Naming a bee
did not exist AT ALL: the name was socket.gethostname() frozen at registration,
so "hivv name wild" was impossible and nothing on screen said so.

This file pins the four things that make it trustworthy:

1. the CATALOG is one table and the llm keys it exposes are a SUBSET of the
   validator's own spec — a key added to one and not the other would be
   listable-but-unwritable (or worse, writable-but-undocumented);
2. a RENAME NEVER MOVES THE IDENTITY. node_id keys honey, keys, provenance,
   trust and the inbox; only the display label changes;
3. names are validated AND collision-checked, because "hivv node <name>",
   "ask" and "reach" all resolve BY NAME — a duplicate makes all three
   ambiguous for the whole hive;
4. auto never overwrites an operator's choice and never fills CONSENT or
   PREFERENCE keys — a detector may choose for the machine, never for the
   person.

No network, no $HOME writes: STATE_DIR/CONFIG_DIR are redirected to temp
before the module loads (the pattern test_cli_install uses), and every hub
call is stubbed.
"""
import contextlib
import importlib.util
import io
import os
import socket
import sys
import tempfile
from pathlib import Path

REPO = Path(__file__).resolve().parents[1]
CLI_PATH = REPO / "public_html" / "hivv-cli.py"
ORCH_PATH = REPO / "api" / "lib" / "orchestrator.js"

# BEFORE the import: STATE_DIR and CONFIG_DIR are read at module load, so a
# test that writes "volunteer" would otherwise hit the real
# ~/.config/hivv/contribute.json.
os.environ["HIVV_STATE_DIR"] = tempfile.mkdtemp(prefix="hivv-set-test-")
os.environ["HIVV_CONFIG_DIR"] = tempfile.mkdtemp(prefix="hivv-set-cfg-")

spec = importlib.util.spec_from_file_location("hivv_cli_set", CLI_PATH)
hivv = importlib.util.module_from_spec(spec)
sys.modules["hivv_cli_set"] = hivv
spec.loader.exec_module(hivv)

SRC = CLI_PATH.read_text()
ORCH = ORCH_PATH.read_text()

PREFS_OK = (200, {"ok": True, "scope": "visitor:test",
                  "defaults": {"mode": None, "privacy": None},
                  "self_nodes": []})


def run(fn, *a, **kw):
    """Call a CLI function, capturing stdout — returns (text, *result)."""
    buf = io.StringIO()
    with contextlib.redirect_stdout(buf):
        result = fn(*a, **kw)
    return buf.getvalue(), result


def stub_prefs(code=200, payload=None):
    """Point the module's http() at a canned /api/prefs answer."""
    def _http(method, path, **kw):
        if path == "/api/prefs":
            if method == "GET":
                return (payload or PREFS_OK)
            return (200, {"ok": True, "scope": "visitor:test"})
        return (200, {})
    return _http


def node_list(*names):
    """A canned /api/control/nodes with these bee NAMES registered."""
    return (200, {"nodes": [{"id": n.lower(), "name": n, "status": "online"}
                            for n in names]})


# ── 1. the catalog ────────────────────────────────────────────────────────────
class TestCatalog:
    REQUIRED = ("name", "mode", "privacy", "self", "volunteer", "tools",
                "np", "ctx", "ngl", "port", "host", "model")

    def test_every_expected_key_is_listable(self):
        keys = [s["key"] for s in hivv._SET_KEYS]
        for k in self.REQUIRED:
            assert k in keys, f"{k} is settable but missing from the catalog"

    def test_no_duplicate_keys(self):
        keys = [s["key"] for s in hivv._SET_KEYS]
        assert len(keys) == len(set(keys))

    def test_every_entry_is_complete(self):
        for s in hivv._SET_KEYS:
            assert s["scope"] in ("bee", "you", "llm"), s
            assert s["help"] and len(s["help"]) > 10, s
            assert s["stored"], s
            assert s["choices"] is None or len(s["choices"]) > 1, s

    def test_the_llm_keys_are_a_subset_of_the_validator(self):
        """A key the table offers but _LLM_CFG_SPEC does not know would be
        listable and then REFUSED on write — the worst of both."""
        llm_keys = {s["key"] for s in hivv._SET_KEYS if s["scope"] == "llm"}
        assert llm_keys, "no llm keys exposed?"
        assert llm_keys <= set(hivv._LLM_CFG_SPEC), (
            llm_keys - set(hivv._LLM_CFG_SPEC))

    def test_choice_keys_agree_with_their_store(self):
        """mode/privacy must be exactly what the prefs command accepts, so
        "hivv set mode X" can never succeed where "hivv prefs set X" would
        refuse (or vice versa)."""
        prefs_src = SRC.split("def cmd_prefs(")[1].split("\ndef ")[0]
        for m in ("balanced", "quality", "fast", "cost", "private", "trusted"):
            assert m in prefs_src, m
        spec = {s["key"]: s for s in hivv._SET_KEYS}
        assert set(spec["mode"]["choices"]) >= {"balanced", "off", "auto"}
        assert set(spec["privacy"]["choices"]) >= {"self", "any", "off"}


# ── 2. the name: a label, never an identity ──────────────────────────────────
class TestRename:
    def test_validation_accepts_normal_names(self):
        for good in ("wild", "my-bee", "bee_2", "0day", "a"):
            assert hivv._NAME_RE.match(good), good

    def test_the_command_lowercases_before_validating(self):
        """"hivv name Wild" must work and land as "wild" — the regex is for
        what is STORED (and what the hub re-checks), not for what a person
        is allowed to type."""
        hivv.write_state({})
        old_http = hivv.http
        hivv.http = lambda *a, **k: node_list()
        try:
            ok, msg = hivv._set_apply("name", "Wild")
        finally:
            hivv.http = old_http
        assert ok, msg
        assert hivv.read_state().get("name") == "wild"
        hivv.write_state({})

    def test_validation_refuses_what_would_break_resolution(self):
        for bad in ("Bad Name!", " leading", "trailing ", "-lead", "_lead",
                    "x" * 33, "", "a/b", "a.b", "masjid;rm -rf /"):
            assert not hivv._NAME_RE.match(bad), repr(bad)

    def test_display_name_falls_back_to_the_hostname(self):
        hivv.write_state({})
        assert hivv._display_name() == socket.gethostname().split(".")[0]

    def test_display_name_reads_the_override(self):
        hivv.write_state({"name": "wild"})
        try:
            assert hivv._display_name() == "wild"
        finally:
            hivv.write_state({})

    def test_a_corrupt_override_falls_back_rather_than_propagating(self):
        """State is hand-editable; a name the hub would refuse must not be
        shipped in every heartbeat."""
        hivv.write_state({"name": "Not A Valid Name"})
        try:
            assert hivv._display_name() == socket.gethostname().split(".")[0]
        finally:
            hivv.write_state({})

    def test_a_rename_never_moves_the_node_id(self):
        """THE LAW of this feature: honey, keys, provenance, trust and the
        inbox key on node_id — a rename must leave every one of them alone."""
        hivv.write_state({"node_id": "ashy", "name": "oldname"})
        old_http = hivv.http
        hivv.http = lambda *a, **k: node_list()      # nobody has the new name
        try:
            ok, msg = hivv._set_apply("name", "wild")
        finally:
            hivv.http = old_http
        st = hivv.read_state()
        assert ok, msg
        assert st.get("node_id") == "ashy", "the identity MOVED"
        assert st.get("name") == "wild"
        assert hivv._display_name() == "wild"
        hivv.write_state({})

    def test_a_taken_name_is_refused_and_writes_nothing(self):
        hivv.write_state({"node_id": "ashy", "name": "oldname"})
        old_http = hivv.http
        hivv.http = lambda *a, **k: node_list("masjid", "yalla")
        try:
            ok, msg = hivv._set_apply("name", "masjid")
        finally:
            hivv.http = old_http
        st = hivv.read_state()
        assert not ok, "two bees answered to one name"
        assert "already answers" in msg, msg
        assert st.get("name") == "oldname", "a refused rename still wrote"

    def test_ones_own_name_is_not_a_collision(self):
        """Renaming to the name you already have (or your own id) must not
        refuse itself — that would make the name permanently un-settable."""
        hivv.write_state({"node_id": "ashy"})
        old_http = hivv.http
        hivv.http = lambda *a, **k: node_list("ashy", "masjid")
        try:
            ok, msg = hivv._set_apply("name", "ashy")
        finally:
            hivv.http = old_http
        assert ok, msg
        hivv.write_state({})

    def test_clear_name_falls_back_to_the_hostname(self):
        hivv.write_state({"name": "wild"})
        ok, msg = hivv._set_clear("name")
        assert ok, msg
        assert "hostname" in msg, msg
        assert "name" not in hivv.read_state()

    def test_an_unreachable_hub_still_renames(self):
        """The name lives in AGENT STATE — a hub that is down must not stop
        you from naming your own bee (it lands on the next heartbeat)."""
        hivv.write_state({})
        old_http = hivv.http

        def _down(*a, **k):
            raise OSError("hub down")
        hivv.http = _down
        try:
            ok, msg = hivv._set_apply("name", "wild")
        finally:
            hivv.http = old_http
        assert ok, msg
        assert hivv.read_state().get("name") == "wild"
        hivv.write_state({})


# ── 3. setting and clearing the other keys ───────────────────────────────────
class TestSetAndClear:
    def test_unknown_key_is_refused_without_writing(self):
        ok, msg = hivv._set_apply("nope", "1")
        assert not ok and "unknown key" in msg, msg

    def test_a_bad_integer_is_caught_by_the_llm_validator(self):
        ok, msg = hivv._set_apply("np", "abc")
        assert not ok and "integer" in msg, msg

    def test_a_bad_minimum_is_caught(self):
        ok, msg = hivv._set_apply("ctx", "0")
        assert not ok, msg

    def test_ctx_round_trips_through_the_same_store_as_llm_config(self):
        ok, msg = hivv._set_apply("ctx", "8192")
        assert ok, msg
        assert hivv._llm_config().get("ctx") == 8192
        ok, msg = hivv._set_clear("ctx")
        assert ok, msg
        assert "ctx" not in hivv._llm_config()

    def test_clear_of_an_unknown_key_is_refused(self):
        ok, msg = hivv._set_clear("nope")
        assert not ok and "unknown key" in msg

    def test_volunteer_round_trips_in_the_temp_config(self):
        """CONFIG_DIR is redirected above — this must NOT touch the real
        ~/.config/hivv/contribute.json."""
        real = Path.home() / ".config" / "hivv" / "contribute.json"
        before = real.read_text() if real.exists() else None
        ok, msg = hivv._set_apply("volunteer", "off")
        assert ok, msg
        assert hivv._volunteer_load().get("share_cpu") is False
        ok, msg = hivv._set_apply("volunteer", "on")
        assert ok, msg
        assert hivv._volunteer_load().get("share_cpu") is True
        after = real.read_text() if real.exists() else None
        assert before == after, "the REAL contribute.json was modified"


# ── 4. auto — fills the machine's keys, never the person's ───────────────────
class TestAutoDetect:
    def test_auto_never_overwrites_a_set_key(self):
        hivv._llm_config_save({"ctx": 4096})
        wrote = dict(hivv._set_autodetect())
        assert "ctx" not in wrote, "auto overwrote an operator's choice"
        assert hivv._llm_config().get("ctx") == 4096, "the choice was lost"

    def test_auto_fills_what_it_can_work_out(self):
        hivv._llm_config_save({})
        wrote = dict(hivv._set_autodetect())
        assert "ngl" in wrote, "ngl is always detectable (GPU or no GPU)"
        assert wrote["ngl"] in ("0", "99")
        assert hivv._llm_config().get("ngl") in (0, 99)

    def test_auto_never_touches_consent_or_preference_keys(self):
        """volunteer/tools are consent; mode/privacy/self are preference.
        A detector may choose for the machine, never for the person."""
        hivv._llm_config_save({})
        before = dict(hivv._volunteer_load())
        hivv._set_autodetect()
        assert hivv._volunteer_load() == before, "auto opted me in or out"
        cfg = hivv._llm_config()
        for k in ("mode", "privacy", "self", "volunteer", "tools", "name"):
            assert k not in cfg, f"auto wrote the {k} key"

    def test_auto_is_idempotent(self):
        hivv._llm_config_save({})
        hivv._set_autodetect()
        first = dict(hivv._llm_config())
        hivv._set_autodetect()
        assert dict(hivv._llm_config()) == first, "a second auto changed things"


# ── 5. the three surfaces read ONE catalog ───────────────────────────────────
class TestTheCommandSurface:
    def test_all_three_verbs_are_dispatched(self):
        for verb, fn in (("set", "cmd_set"), ("clear", "cmd_clear"),
                         ("name", "cmd_set_name")):
            assert hivv.COMMANDS.get(verb) is getattr(hivv, fn), verb

    def test_none_of_them_can_fall_through_to_chat(self):
        """The smart-default trap: an unregistered verb is SENT TO THE LLM.
        ("hivv name wild" would have become a chat message.)"""
        for verb in ("set", "clear", "name"):
            assert verb in hivv.COMMANDS, verb
            assert hivv.COMMANDS[verb] is not None, verb

    def test_the_parsers_exist(self):
        parser = hivv.build_parser()
        # each must accept its own positional without argparse erroring
        parser.parse_args(["set", "ctx", "8192"])
        parser.parse_args(["set"])
        parser.parse_args(["name", "wild"])
        parser.parse_args(["name"])
        parser.parse_args(["clear", "ctx"])

    def test_bare_set_lists_every_key(self):
        old = hivv.http
        hivv.http = stub_prefs()
        try:
            out, _ = run(hivv.cmd_set, hivv._ArgNamespace(key=None, values=[]))
        finally:
            hivv.http = old
        for s in hivv._SET_KEYS:
            assert s["key"] in out, f"{s['key']} missing from the listing"

    def test_set_help_explains_every_key(self):
        old = hivv.http
        hivv.http = stub_prefs()
        try:
            out, _ = run(hivv.cmd_set, hivv._ArgNamespace(key="help", values=[]))
        finally:
            hivv.http = old
        for s in hivv._SET_KEYS:
            assert s["key"] in out and s["help"] in out, s["key"]

    def test_set_all_shows_where_each_key_is_stored(self):
        old = hivv.http
        hivv.http = stub_prefs()
        try:
            out, _ = run(hivv.cmd_set, hivv._ArgNamespace(key="all", values=[]))
        finally:
            hivv.http = old
        for s in hivv._SET_KEYS:
            assert s["stored"] in out, s["key"]

    def test_an_unknown_key_suggests_the_closest_one(self):
        out, _ = run(hivv.cmd_set, hivv._ArgNamespace(key="nmae", values=[]))
        assert "no such key" in out and "name" in out, out

    def test_showing_one_key_never_writes(self):
        hivv.write_state({})
        out, _ = run(hivv.cmd_set, hivv._ArgNamespace(key="name", values=[]))
        assert "hivv set name" in out, out
        assert hivv.read_state().get("name") is None, "a READ wrote state"

    def test_bare_name_prints_the_current_name(self):
        hivv.write_state({"name": "wild"})
        try:
            out, _ = run(hivv.cmd_set_name, hivv._ArgNamespace(values=[]))
        finally:
            hivv.write_state({})
        assert "wild" in out, out

    def test_clear_with_no_key_lists_what_is_set_and_wipes_nothing(self):
        hivv.write_state({"name": "wild"})
        old = hivv.http
        hivv.http = stub_prefs()
        try:
            out, _ = run(hivv.cmd_clear, hivv._ArgNamespace(key=None))
        finally:
            hivv.http = old
        assert "nothing is cleared until you name it" in out, out
        assert hivv.read_state().get("name") == "wild", "clear wiped it"

    def test_unreadable_prefs_are_not_reported_as_unset(self):
        """mode/privacy/self live ON THE HUB. If they cannot be read, the
        listing must say so: a dash that means both "unset" and "cannot tell"
        is the null-is-not-zero bug wearing a friendly face."""
        old = hivv.http

        def _down(*a, **k):
            raise OSError("hub down")
        hivv.http = _down
        try:
            out, _ = run(hivv.cmd_set, hivv._ArgNamespace(key=None, values=[]))
        finally:
            hivv.http = old
        assert "unreadable is not the same as unset" in out, out

    def test_readable_prefs_do_not_cry_unreadable(self):
        old = hivv.http
        hivv.http = stub_prefs()
        try:
            out, _ = run(hivv.cmd_set, hivv._ArgNamespace(key=None, values=[]))
        finally:
            hivv.http = old
        assert "unreadable is not the same as unset" not in out, out

    def test_the_unreadable_marker_never_becomes_a_value(self):
        assert hivv._set_get("mode", {"_unreadable": True}) is None
        assert hivv._set_get("privacy", {"_unreadable": True}) is None

    def test_a_choice_is_validated_before_anything_is_written(self):
        out, _ = run(hivv.cmd_set, hivv._ArgNamespace(key="mode",
                                                      values=["turbo"]))
        assert "must be one of" in out, out


# ── 6. it is actually wired to the hive ──────────────────────────────────────
class TestItIsWired:
    def test_register_sends_the_display_name(self):
        body = SRC.split("def _register_or_resume(")[1].split("\ndef ")[0] \
            if "def _register_or_resume(" in SRC else SRC
        assert '"name": _display_name()' in body

    def test_the_heartbeat_sends_it_too(self):
        """Register-only would strand every already-registered bee: a rename
        has to ride the heartbeat (the truth), exactly like tailscale_ip."""
        assert '"name": _display_name()' in SRC
        hb = SRC.split('hb_body = {"hostname"')[1].split("code, payload")[0]
        assert "_display_name()" in hb, "the heartbeat does not carry the name"

    def test_the_node_id_is_never_derived_from_the_name(self):
        """The rename would be DANGEROUS if stable_id came from the display
        name — pin the line that keeps identity on the hostname."""
        assert "stable_id = node_name.replace" in SRC
        # anchor on the REGISTER body specifically — the file has a dozen
        # "body = {" and the first one belongs to _upgrade_report.
        reg = SRC.split('body = {"id": stable_id')[1].split("if _known_node_id:")[0]
        assert "_display_name()" in reg, "the register body does not send it"

    def test_the_hub_applies_the_name_from_the_heartbeat(self):
        assert "data.name" in ORCH
        assert "node.name = nm" in ORCH

    def test_the_hub_refuses_a_duplicate_name(self):
        """node/ask/reach resolve by name — a duplicate makes all three
        ambiguous for the whole hive, so the hub refuses rather than accepts."""
        assert "is already in use" in ORCH
        block = ORCH.split("if (typeof data.name === 'string')")[1]
        assert "taken" in block.split("Hardware/location")[0]

    def test_the_two_name_regexes_are_byte_identical(self):
        """One rule, two languages: a name the CLI accepts must not be one
        the hub rejects (or the rename silently never lands)."""
        # Build the hub's JS literal FROM the python pattern and require it to
        # appear verbatim: if either side ever drifts, this goes red.
        assert f"/{hivv._NAME_RE.pattern}/" in ORCH, (
            "the hub's name regex is no longer byte-identical to the CLI's "
            f"_NAME_RE ({hivv._NAME_RE.pattern})")

    def test_the_name_reaches_the_roster_the_cli_reads(self):
        """hivv nodes must print the new name — it reads n.name."""
        routes = (REPO / "api" / "routes" / "control-routes.js").read_text()
        assert "name: n.name" in routes
