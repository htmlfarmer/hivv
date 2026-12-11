"""The LLM self-check: an advertised model that can never answer must SAY SO.

Why this exists (ishq, 2026-12-03)
-----------------------------------
"hivv nodes" listed google_gemma-3-4b-it-Q4_K_M.gguf as a serving model on
ishq. It was serving -- on 127.0.0.1, in four 1024-token slots. Every other bee
got "connection refused" (the router logged "Local ishq:8080 ... failed: fetch
failed") and every request that did land returned HTTP 400, because the hub
auto-attaches a ~2100-token toolkit to a 1024-token slot. The facts were ALL
already on screen (ctx_slot: 1024 was printed in the table) -- nothing ever
turned them into a sentence with a command to paste.

So this file pins three things:

1. the DETECTOR finds both faults, and never invents one;
2. the doctor's auto-fix covers the COMMON case -- a unit with no --host flag
   at all, because llama-server's own default is loopback. The fix used to
   skip those silently, printing nothing while the bind stayed broken;
3. a failed brain is never reported as an approval ("0/0 brains approved").

Pure functions + source shape: no network, no hub, no $HOME writes.
"""
import ast
import importlib.util
import subprocess
import sys
from pathlib import Path

REPO = Path(__file__).resolve().parents[1]
CLI_PATH = REPO / "public_html" / "hivv-cli.py"

spec = importlib.util.spec_from_file_location("hivv_cli", CLI_PATH)
hivv = importlib.util.module_from_spec(spec)
sys.modules["hivv_cli"] = hivv
spec.loader.exec_module(hivv)

SRC = CLI_PATH.read_text()
BS = chr(92)          # backslash, spelled out so no escape in this file drifts
NL = chr(10)


def node(js):
    """Run a JS expression -- the house pattern: pytest is the deploy gate,
    so the hub-side laws ride "node -e"."""
    out = subprocess.run(["node", "-e", js], cwd=str(REPO),
                         capture_output=True, text=True, timeout=60)
    assert out.returncode == 0, "node -e failed:\n%s" % (out.stdout + out.stderr)
    return (out.stdout + out.stderr).strip()


ISHQ_MODELS = [{
    "provider": "llama.cpp:8080",
    "model": "google_gemma-3-4b-it-Q4_K_M.gguf",
    "loaded": True, "port": 8080, "ctx_slot": 1024, "slots": 4,
}]
GOOD_MODELS = [{"provider": "llama.cpp:8080", "model": "gemma-4-E2B-it-Q4_K_M.gguf",
                "loaded": True, "port": 8080, "ctx_slot": 32768, "slots": 1}]


def _codes(issues):
    # MACHINE-STATE issues describe THIS box (can it open /dev/dri? is a
    # duplicate agent unit enabled?), so they may legitimately be TRUE on
    # whatever machine runs the suite — a sick box would then fail the
    # pinned-shape assertions below for being sick. They are filtered here
    # and each one has its own INJECTED test (gpu_open=/scope_conflict=),
    # which is how machine state gets tested without a broken machine.
    _machine = {"llm_gpu_no_device", "llm_gpu_group_stale",
                "llm_nvidia_version_mismatch", "agent_scope_conflict"}
    return [i["code"] for i in issues if i["code"] not in _machine]


def _body(fn):
    # the "(" matters: "def cmd_node" is a PREFIX of "def cmd_nodes", so a
    # bare split handed the node-detail test the table's body and it passed
    # or failed on the wrong function.
    return SRC.split("def " + fn + "(")[1].split(NL + "def ")[0]


# 1. the detector ----------------------------------------------------------------
class TestSelfcheckFindsWhatKilledIshq:
    def test_loopback_bind_is_reported_with_a_fix(self):
        out = hivv.llm_selfcheck(ISHQ_MODELS, bind_probe=lambda p: ["127.0.0.1"])
        hit = [i for i in out if i["code"] == "llm_bind_loopback"]
        assert hit, out
        assert hit[0]["severity"] == "high"
        assert "connection refused" in hit[0]["evidence"]
        assert hit[0]["fix"] == hivv.APP + " doctor --fix"

    def test_a_slot_below_the_toolkit_floor_says_to_raise_np_AND_ctx(self):
        """np=1 alone leaves the slot at 4096 under a 4700-token request, so
        following that advice fixes nothing -- ctx must rise too."""
        out = hivv.llm_selfcheck(ISHQ_MODELS, bind_probe=lambda p: ["0.0.0.0"])
        hit = [i for i in out if i["code"] == "llm_slot_too_small"]
        assert hit, out
        assert "4 slot(s) x 1024" in hit[0]["evidence"]
        assert "--set np=1" in hit[0]["fix"] and "--set ctx=" in hit[0]["fix"]

    def test_the_ishq_shape_reports_both_faults_at_once(self):
        out = hivv.llm_selfcheck(ISHQ_MODELS, bind_probe=lambda p: ["127.0.0.1"])
        assert sorted(_codes(out)) == ["llm_bind_loopback", "llm_slot_too_small"]

    def test_a_slot_under_the_hivv_toolkit_says_EVERY_request_400s(self):
        """The ishq case: 1024 < hivv's own ~2900-token payload, so nothing
        gets through at all — and the message may say exactly that."""
        out = hivv.llm_selfcheck(ISHQ_MODELS, bind_probe=lambda p: ["0.0.0.0"])
        hit = [i for i in out if i["code"] == "llm_slot_too_small"]
        assert hit and hit[0]["severity"] == "high"
        assert "EVERY request through the hub returns HTTP 400" in hit[0]["evidence"]

    def test_a_slot_that_fits_chat_but_not_an_agent_is_MEDIUM(self):
        """khoji (4096) is the LIVE case: hivv chat works there, only agent
        sessions 400. Claiming "every request" would be false — and a
        detector that exaggerates gets ignored on the box that is sick."""
        models = [{"provider": "llama.cpp:8080", "model": "gemma-4-E2B-it-Q4_K_M.gguf",
                   "port": 8080, "ctx_slot": 4096, "slots": 1}]
        out = hivv.llm_selfcheck(models, bind_probe=lambda p: ["0.0.0.0"])
        hit = [i for i in out if i["code"] == "llm_slot_too_small"]
        assert hit, out
        assert hit[0]["severity"] == "medium", hit[0]
        assert "hivv chat fits" in hit[0]["evidence"]
        assert "EVERY request" not in hit[0]["evidence"]

    def test_a_healthy_bee_reports_nothing(self):
        assert _codes(hivv.llm_selfcheck(GOOD_MODELS,
                                         bind_probe=lambda p: ["0.0.0.0"])) == []

    def test_an_unknown_bind_is_never_reported_as_loopback(self):
        """ss missing / no permission / a server that does not publish its
        bind -> []. A detector that cries wolf on every box gets ignored on
        the one box that is actually sick."""
        out = hivv.llm_selfcheck(ISHQ_MODELS, bind_probe=lambda p: [])
        assert "llm_bind_loopback" not in _codes(out)
        assert "llm_slot_too_small" in _codes(out)   # independently known

    def test_ollama_gets_the_ollama_fix(self):
        out = hivv.llm_selfcheck([{"provider": "ollama", "model": "qwen2.5:0.5b",
                                   "port": 11434}],
                                 bind_probe=lambda p: ["127.0.0.1"])
        assert _codes(out) == ["llm_bind_loopback"]
        assert "OLLAMA_HOST" in out[0]["fix"]

    def test_the_tools_port_is_deliberately_NOT_checked(self):
        """Loopback is the tools server's documented DEFAULT
        (hivv-tools.py: HIVV_TOOLS_HOST=0.0.0.0 'only when the node's tools
        must be called from' elsewhere), so reporting it would cry wolf on
        every correctly-configured box — and 'hivv doctor --fix' does not
        touch that unit, so we would be printing a fix that fixes nothing.
        Measured 2026-12-03: ashy/yalla/ishq/khoji loopback, masjid open."""
        src = CLI_PATH.read_text()
        assert "llm_tools_loopback" not in src
        # every CALL, not every occurrence — _identity_manifest legitimately
        # carries tools_port (the first draft asserted on the raw substring
        # and tripped over that one).
        import re
        calls = re.findall(r"llm_selfcheck\([^)]*\)", src)
        assert calls, "the self-check must actually be called somewhere"
        assert all("tools_port" not in c for c in calls), calls

    def test_hostile_models_and_a_throwing_probe_never_raise(self):
        """This runs inside the heartbeat every 60s -- it must never take the
        agent down with it."""
        def _boom(p):
            raise RuntimeError("boom")
        out = hivv.llm_selfcheck(
            [None, 42, "x", {"port": "abc"}, {"port": 8080, "ctx_slot": "NaN"},
             {"port": 8081, "ctx_slot": -5}], bind_probe=_boom)
        assert _codes(out) == []

    def test_no_models_is_no_issues(self):
        assert _codes(hivv.llm_selfcheck(
            [], bind_probe=lambda p: ["127.0.0.1"])) == []

    def test_the_floor_is_the_agent_toolkit(self):
        assert hivv._llm_slot_floor() >= 4700

    def test_the_probe_needs_no_privileges(self):
        # "ss -tlnp" prints nothing for another user's socket; -tlnH does
        assert '["ss", "-tlnH"]' in SRC


# 1b. machine-state issues — tested by INJECTION, not by a broken box ------
class TestMachineStateIssuesAreInjected:
    """Two checks describe THIS box (can it open /dev/dri? is a duplicate
    agent unit armed?), not the model. They run in the 60s heartbeat, so:
      - the probes must be cheap (open() / stat(), never a subprocess),
      - the report must accept injected answers so the tests do not need a
        box that is actually sick (khoji 2026-12-09 — the field case both
        of these were found on)."""

    def test_an_unopenable_render_node_is_reported_with_the_group_fix(
            self, monkeypatch):
        # BOTH halves of that guard are injected — the open() answer AND
        # the backend's existence. The second used to be a LIVE read of
        # this machine (`_llama_gpu_backend_present()` looks for
        # libggml-*.so next to the binary), so on a box with no GPU build
        # it read "" and the issue never fired: the injection this class is
        # named for was incomplete, and `unit tests (ubuntu-latest)` was
        # red on main with `assert 'llm_gpu_no_device' in []`.
        monkeypatch.setattr(hivv, "_llama_gpu_backend_present", lambda: "vulkan")
        # gpu_group pinned too: the verdict depends on THIS box's group
        # database, and a dev box where the user IS in render would report
        # the stale fix instead (the law above: machine state is injected).
        out = hivv.llm_selfcheck([], bind_probe=lambda p: ["0.0.0.0"],
                                 gpu_open=False, gpu_group="missing",
                                 scope_conflict=False)
        # RAW codes here on purpose: _codes() filters machine-state issues
        # out of the pinned-shape assertions, and this class tests exactly
        # those — so it reads the list the filter excludes.
        raw = [i["code"] for i in out]
        assert "llm_gpu_no_device" in raw
        hit = [i for i in out if i["code"] == "llm_gpu_no_device"][0]
        assert hit["severity"] == "medium"
        assert "usermod -aG render,video" in hit["fix"]
        assert "CPU" in hit["evidence"]

    def test_no_gpu_backend_at_all_is_never_reported(self, monkeypatch):
        """No build, no complaint — the probe saying "won't open" is only
        a FAULT when there is a backend that should have opened it.

        This is every CPU-only bee and every CI runner: telling them to
        `usermod -aG render,video` would be a fix for hardware they do not
        have, and a detector that cries wolf there gets ignored on the box
        that really is silent-CPU (khoji, the field case)."""
        monkeypatch.setattr(hivv, "_llama_gpu_backend_present", lambda: "")
        out = hivv.llm_selfcheck([], gpu_open=False, scope_conflict=False)
        assert out == [], [i["code"] for i in out]

    def test_an_openable_render_node_is_never_reported(self):
        """The healthy box must stay silent — a detector that cries wolf on
        every correctly-configured machine gets ignored on the sick one.

        nvidia_versions injected (equal halves) because the driver check
        reads THIS box's /proc: a bee with a split driver is not healthy,
        but it is also not what this test is about."""
        out = hivv.llm_selfcheck([], gpu_open=True, scope_conflict=False,
                                 nvidia_versions=("0.0.0", "0.0.0"))
        assert out == []

    def test_both_agent_units_armed_is_reported_with_the_disarm_fix(self):
        out = hivv.llm_selfcheck([], gpu_open=True, scope_conflict=True)
        raw = [i["code"] for i in out]      # see the raw-codes note above
        assert "agent_scope_conflict" in raw
        hit = [i for i in out if i["code"] == "agent_scope_conflict"][0]
        assert "disable --now hivv-agent.service" in hit["fix"]
        assert "two agents heartbeat as one node" in hit["evidence"]

    # -- the 2026-12-10 masjid pair: a probe aimed at the wrong device, and
    #    a fix prescribed for a group the account already had --

    def test_the_probe_asks_the_device_the_BACKEND_uses(self, monkeypatch):
        """masjid 2026-12-10: a CUDA build was judged by /dev/dri — a file
        CUDA never opens — so a box whose llama-server held 21 open
        /dev/nvidia0 fds was told "every model runs on the CPU". The
        dispatcher must select the probe by backend, not probe dri always."""
        seen = {}
        monkeypatch.setattr(hivv, "_gpu_nodes_openable",
                            lambda: seen.setdefault("dri", True))
        monkeypatch.setattr(hivv, "_nvidia_nodes_openable",
                            lambda: seen.setdefault("nvidia", True))
        hivv._gpu_device_openable("cuda")
        hivv._gpu_device_openable("vulkan")
        hivv._gpu_device_openable("")
        assert seen == {"nvidia": True, "dri": True}, (
            "cuda must probe /dev/nvidia*, everything else the render nodes")

    def test_no_nvidia_nodes_is_not_this_faults_business(self):
        """Same law as the render probe: no nodes at all → True. A driver
        that never loaded has nothing to open, and a build directory full
        of libggml-cuda.so is not proof of hardware — crying wolf there
        gets the detector ignored on the box that is really sick."""
        assert hivv._nvidia_nodes_openable(nodes=[]) is True

    def test_an_unopenable_nvidia_node_is_reported(self, tmp_path):
        """Injected node list, real open() — a directory refuses O_RDWR
        (EISDIR), which is the honest False case without needing a device."""
        d = tmp_path / "nvidia-dir"
        d.mkdir()
        assert hivv._nvidia_nodes_openable(nodes=[str(d)]) is False
        # a plain writable file opens — one openable node is enough
        p = tmp_path / "nvidia0"
        p.write_text("")
        assert hivv._nvidia_nodes_openable(nodes=[str(p)]) is True

    def test_a_group_granted_after_spawn_is_stale_not_usermod(self):
        """THE masjid case (2026-12-10): usermod ran Dec 9 15:26, the agent
        has been up since Nov 27, so /etc/group says render+video while the
        process's own group set does not. Every heartbeat re-probed with the
        old groups and re-reported a fault the box had already fixed for
        new logins — and the printed fix (usermod) was work already done.

        The verdict is pure (gid + both group sets), so the stale case is
        testable without a box that is actually sick."""
        render_gid, video_gid = 990, 44
        # account has it, process does not → stale
        assert hivv._gpu_group_verdict(render_gid, {1000, render_gid},
                                       {1000}) == "stale"
        # account lacks it → usermod is the fix (khoji, the field case)
        assert hivv._gpu_group_verdict(render_gid, {1000},
                                       {1000}) == "missing"
        # process has it and the device still won't open → ACL, not group
        assert hivv._gpu_group_verdict(render_gid, {1000, render_gid},
                                       {1000, render_gid}) == "acl"
        # root-owned device: no usermod grants group 0 → ACL
        assert hivv._gpu_group_verdict(0, {1000}, {1000}) == "acl"
        assert hivv._gpu_group_verdict(None, set(), set()) == "unknown"
        # root-owned device: no usermod grants group 0 → ACL
        assert hivv._gpu_group_verdict(0, {1000}, {1000}) == "acl"
        assert hivv._gpu_group_verdict(None, set(), set()) == "unknown"

    def test_the_stale_group_fix_is_a_relogin_not_another_usermod(self):
        """The fix text must match the verdict: telling masjid's operator
        to re-run usermod sends them to redo work that is already done —
        the exact complaint this whole change answers."""
        out = hivv.llm_selfcheck([], gpu_open=False, gpu_group="stale",
                                 scope_conflict=False,
                                 nvidia_versions=("0.0.0", "0.0.0"))
        raw = [i["code"] for i in out]
        assert "llm_gpu_group_stale" in raw
        hit = [i for i in out if i["code"] == "llm_gpu_group_stale"][0]
        assert "usermod -aG" not in hit["fix"], hit["fix"]
        assert "log out" in hit["fix"], hit["fix"]
        assert "already done" in hit["fix"], hit["fix"]
        # and the account-has-it fact must be in the evidence
        assert "already" in hit["evidence"]

    def test_a_split_nvidia_driver_is_reported_with_a_reboot_fix(self):
        """masjid 2026-12-10: kernel module 580.178.04 (loaded at boot)
        vs libcuda 580.196.07 (dpkg upgrade Dec 5, no reboot) — the device
        node still opens so the open() probe calls the box healthy, while
        nvidia-smi is dead and cuInit fails in every NEW process. The next
        llama-server restart silently drops to CPU."""
        out = hivv.llm_selfcheck([], gpu_open=True, scope_conflict=False,
                                 nvidia_versions=("580.178.04", "580.196.07"))
        raw = [i["code"] for i in out]
        assert "llm_nvidia_version_mismatch" in raw
        hit = [i for i in out
               if i["code"] == "llm_nvidia_version_mismatch"][0]
        assert "580.178.04" in hit["evidence"]
        assert "580.196.07" in hit["evidence"]
        assert "reboot" in hit["fix"]
        assert "restart" in hit["fix"]

    def test_matching_nvidia_versions_are_never_reported(self):
        out = hivv.llm_selfcheck([], gpu_open=True, scope_conflict=False,
                                 nvidia_versions=("620.70.06", "620.70.06"))
        assert "llm_nvidia_version_mismatch" not in [i["code"] for i in out]

    def test_nvidia_versions_reads_the_two_halves_from_files(self, tmp_path):
        """Both halves come from FILES (heartbeat law: no subprocess), and
        either half unreadable → None: a fact we do not have is never a
        claim. The NVRM line has two real spellings — masjid's plain
        "Kernel Module  580.178.04" and ashy's "Open Kernel Module for
        x86_64  620.70.06" — both must parse."""
        nv = tmp_path / "version"
        lib = tmp_path / "libcuda.so.1"
        nv.write_text("NVRM version: NVIDIA UNIX x86_64 Kernel Module  "
                      "580.178.04  Tue Jul 7 12:38:21 UTC 2026\n"
                      "GCC version:  gcc version 12.2.0\n")
        lib.symlink_to("libcuda.so.580.196.07")
        got = hivv._nvidia_versions(str(nv), (str(lib),))
        assert got == ("580.178.04", "580.196.07"), got
        # the Open spelling (ashy)
        nv.write_text("NVRM version: NVIDIA UNIX Open Kernel Module for "
                      "x86_64  620.70.06  Release Build\n")
        lib.unlink()
        lib.symlink_to("libcuda.so.620.70.06")
        got = hivv._nvidia_versions(str(nv), (str(lib),))
        assert got == ("620.70.06", "620.70.06"), got
        # no driver file → None, never a guess
        assert hivv._nvidia_versions(str(tmp_path / "absent"),
                                     (str(lib),)) is None
        # no userspace half → None too
        lib.unlink()
        assert hivv._nvidia_versions(str(nv), (str(lib),)) is None

    def test_the_new_probes_never_spawn_a_subprocess(self):
        """Same law as the old probe test: llm_selfcheck runs inside the
        60-second heartbeat, so a fork there is a self-inflicted denial of
        service. Assertions on executable lines only (docstrings in these
        functions PROMISE the word)."""
        def _code(fn):
            body = SRC.split("def " + fn + "(")[1].split(NL + "def ")[0]
            return NL.join(l for l in body.split(NL)
                           if not l.strip().startswith(("#", '"""', "'''"))
                           and '"""' not in l)
        for fn in ("_nvidia_nodes_openable", "_gpu_device_openable",
                   "_gpu_group_state", "_gpu_group_verdict",
                   "_nvidia_versions"):
            body = _code(fn)
            assert "import subprocess" not in body, fn
            assert "subprocess.run" not in body, fn
        assert "os.open(" in _code("_nvidia_nodes_openable")
        assert "os.getgrouplist" in _code("_gpu_group_state")
        assert "open(" in _code("_nvidia_versions")

    def test_the_gpu_probe_is_one_open_call_and_the_scope_probe_is_stat(self):
        """No subprocess in either probe: llm_selfcheck runs inside the
        heartbeat, and a 45s --list-devices timeout there would be a
        self-inflicted denial of service. (The words 'subprocess' appear in
        the docstrings PROMISING that — so the assertions below are on
        executable lines only, comments and prose stripped.)"""
        def _code(fn):
            body = SRC.split("def " + fn + "(")[1].split(NL + "def ")[0]
            return NL.join(l for l in body.split(NL)
                           if not l.strip().startswith(("#", '"""', "'''"))
                           and '"""' not in l)
        gpu = _code("_gpu_nodes_openable")
        assert "import subprocess" not in gpu and "subprocess.run" not in gpu
        assert "os.open(" in gpu
        scope = _code("_agent_scope_conflict")
        assert "import subprocess" not in scope and "subprocess.run" not in scope
        assert ".exists()" in scope

    def test_the_scope_probe_counts_only_enabled_units(self, tmp_path):
        sys_w = tmp_path / "multi-user.target.wants" / "hivv-agent.service"
        usr_w = tmp_path / "default.target.wants" / "hivv-agent.service"
        both = lambda: hivv._agent_scope_conflict(sys_want=sys_w, usr_want=usr_w)
        assert both() is False                       # neither armed
        sys_w.parent.mkdir(parents=True); sys_w.write_text("x")
        assert both() is False                       # only system armed
        usr_w.parent.mkdir(parents=True); usr_w.write_text("x")
        assert both() is True                        # both armed = the war


# 1c. doctor --fix actually REPAIRS what the report can only print -------
class TestDoctorFixRepairsTheSilentFailures:
    """'doctor --fix' is blanket consent to run root commands. On khoji the
    report could only PRINT 'sudo usermod -aG render,video $USER' while two
    agents fought over one state.json — the fix has to DO both."""

    def test_doctor_fix_calls_both_new_repairs(self):
        body = _body("cmd_doctor")
        assert "_fix_gpu_access" in body, "doctor --fix must repair GPU access"
        assert "_fix_agent_scope" in body, "doctor --fix must disarm the duplicate unit"

    def test_the_gpu_repair_groups_acls_restarts_and_VERIFIES(self):
        fx = SRC.split("def _fix_gpu_access(")[1].split(NL + "def ")[0]
        assert "usermod -aG render,video" in fx
        assert "setfacl" in fx, "the ACL is what makes the fix work WITHOUT a re-login"
        assert "systemctl --user restart" in fx
        assert "_llama_usable_devices" in fx, "verify the fix, never assume it"

    def test_the_gpu_repair_prints_the_command_when_root_is_absent(
            self, tmp_path, monkeypatch):
        """No sudo, no TTY (remote/CI): the fix must degrade to the exact
        command — the notification half — and never raise or hang."""
        monkeypatch.setattr(hivv, "_llama_gpu_backend_present", lambda: "vulkan")
        monkeypatch.setattr(hivv, "_llama_usable_devices", lambda: [])
        monkeypatch.setattr(hivv.os, "geteuid", lambda: 1000)

        class R:
            returncode = 1
            stdout = ""

        calls = []
        out = hivv._fix_gpu_access(lambda c: (calls.append(c), R())[1],
                                   dri_dir=tmp_path)
        assert out and out[0][0] is False
        assert "usermod -aG render,video" in out[0][1]
        assert any("sudo -n" in c for c in calls), "cheapest sudo first"
        assert any("setfacl" in c for c in calls), "the ACL is the no-relogin half"

    def test_the_gpu_repair_stays_silent_when_a_device_already_opens(
            self, tmp_path, monkeypatch):
        monkeypatch.setattr(hivv, "_llama_gpu_backend_present", lambda: "vulkan")
        monkeypatch.setattr(hivv, "_llama_usable_devices",
                            lambda: ["Vulkan0: AMD Radeon RX 550 (4096 MiB)"])
        assert hivv._fix_gpu_access(lambda c: None, dri_dir=tmp_path) == []

    def test_the_scope_repair_keeps_the_newer_cli_and_says_which(
            self, tmp_path, monkeypatch):
        """The root-owned system copy cannot auto-update — it only falls
        behind — so the NEWER cli wins and the message names the survivor."""
        monkeypatch.setattr(hivv, "_get_version", lambda b: b"0.2.59f3c300")
        sys_u = tmp_path / "hivv-agent.service"
        usr_u = tmp_path / "user-hivv-agent.service"
        sys_u.write_text("[Unit]"); usr_u.write_text("[Unit]")

        class R:
            def __init__(self, out="", rc=0):
                self.stdout = out
                self.returncode = rc

        calls = []

        def _r(cmd):
            calls.append(cmd)
            return R("enabled" if "is-enabled" in cmd else "", 0)

        out = hivv._fix_agent_scope(_r, sys_unit=sys_u, usr_unit=usr_u)
        assert out and out[0][0] is True, out
        assert "user-scope" in out[0][1]
        assert any("sudo -n systemctl disable --now hivv-agent.service" in c
                   for c in calls), "the duplicate must be DISARMED, not reaped"

    def test_the_scope_repair_is_silent_when_only_one_unit_is_armed(
            self, tmp_path):
        sys_u = tmp_path / "hivv-agent.service"
        usr_u = tmp_path / "user-hivv-agent.service"
        sys_u.write_text("[Unit]"); usr_u.write_text("[Unit]")

        class R:
            stdout = "disabled"
            returncode = 0
        assert hivv._fix_agent_scope(lambda c: R(),
                                     sys_unit=sys_u, usr_unit=usr_u) == []


# 2. the auto-fix gap -------------------------------------------------------------
class TestFixLLMBindCoversTheCommonCase:
    """llama-server's DEFAULT host is 127.0.0.1, so most units never mention
    --host -- and _fix_llm_bind skipped exactly those, printing nothing while
    "hivv doctor --fix" looked successful (ishq 2026-12-03)."""

    @staticmethod
    def _unit(d, name="llama.service", exec_line=None):
        d = Path(d)
        d.mkdir(parents=True, exist_ok=True)
        line = exec_line or "ExecStart=/bin/llama-server -m model.gguf -c 4096 --port 8080"
        (d / name).write_text(
            "[Unit]" + NL + "Description=x" + NL + NL + "[Service]" + NL
            + line + NL + "[Install]" + NL + "WantedBy=default.target" + NL)
        return d

    @staticmethod
    def _recorder(active="active"):
        calls = []

        class R:
            stdout = active

        def _r(cmd):
            calls.append(cmd)
            return R()
        return _r, calls

    def test_a_unit_with_no_host_flag_gets_one(self, tmp_path):
        d = self._unit(tmp_path / "units")
        _r, calls = self._recorder()
        hivv._fix_llm_bind(_r, unit_dir=d)
        txt = (d / "llama.service").read_text()
        assert "--host 0.0.0.0" in txt, "a loopback-by-default unit must be fixed"
        joined = " | ".join(calls)
        assert "daemon-reload" in joined and "restart llama.service" in joined

    def test_an_explicit_loopback_flag_is_still_rewritten(self, tmp_path):
        d = self._unit(tmp_path / "units",
                       exec_line="ExecStart=/bin/llama-server --host 127.0.0.1 --port 8080")
        _r, _ = self._recorder()
        hivv._fix_llm_bind(_r, unit_dir=d)
        txt = (d / "llama.service").read_text()
        assert "--host 0.0.0.0" in txt and "127.0.0.1" not in txt

    def test_an_already_open_unit_is_left_alone(self, tmp_path):
        """Untouched means NOT restarted -- a fix that restarts a healthy
        server takes the hive's capacity down for no reason."""
        d = self._unit(tmp_path / "units",
                       exec_line="ExecStart=/bin/llama-server --host 0.0.0.0 --port 8080")
        _r, calls = self._recorder()
        hivv._fix_llm_bind(_r, unit_dir=d)
        assert calls == []

    def test_a_unit_we_do_not_understand_is_not_guessed_at(self, tmp_path):
        d = self._unit(tmp_path / "units",
                       exec_line="ExecStart=/usr/bin/something-else --port 8080")
        _r, calls = self._recorder()
        hivv._fix_llm_bind(_r, unit_dir=d)
        assert calls == []
        assert "--host" not in (d / "llama.service").read_text()

    def test_a_continuation_line_keeps_its_backslash(self, tmp_path):
        d = self._unit(tmp_path / "units",
                       exec_line="ExecStart=/bin/llama-server " + BS + NL
                                 + "  -m model.gguf")
        _r, _ = self._recorder()
        hivv._fix_llm_bind(_r, unit_dir=d)
        lines = (d / "llama.service").read_text().split(NL)
        first = [l for l in lines if l.startswith("ExecStart=")][0]
        assert "--host 0.0.0.0" in first
        assert first.endswith(BS), "the continuation must survive"

    def test_the_helper_returns_none_when_there_is_no_llama_line(self):
        assert hivv._llama_unit_add_host("ExecStart=/bin/true") is None
        assert hivv._llama_unit_add_host("") is None


# 3. the verdict wording ----------------------------------------------------------
class TestAFailedBrainIsNeverAnApproval:
    CLEAN = {"findings": []}
    HIGH = {"findings": [{"severity": "high", "why": "touches SSH keys"}]}
    DEAD = [{"verdict": None, "brain": "local:llama.cpp:8080/x",
             "reason": "error: HTTP Error 400: Bad Request"},
            {"verdict": None, "brain": "bee:masjid/gemma",
             "reason": "error: timed out"},
            {"verdict": None, "brain": "bee:khoji/Qwen3-1.7B",
             "reason": "tcp unreachable"}]

    def test_three_dead_brains_say_so(self):
        v, why = hivv._upgrade_verdict(self.CLEAN, self.DEAD)
        assert v == "ok", "fail-open on a clean static scan is by design"
        assert "0/3 brains answered" in why
        assert "0/0" not in why, "a zero denominator read as an approval"
        assert "static scan clean" in why

    def test_dead_brains_still_respect_a_static_high_finding(self):
        v, why = hivv._upgrade_verdict(self.HIGH, self.DEAD)
        assert v == "suspicious" and "static high finding" in why

    def test_the_no_votes_contract_is_unchanged(self):
        v, why = hivv._upgrade_verdict(self.CLEAN, [])
        assert v == "ok" and "no brains reachable" in why

    def test_a_real_majority_counts_only_the_ones_that_answered(self):
        votes = ([{"verdict": "ok", "brain": "a"}, {"verdict": "ok", "brain": "b"}]
                 + self.DEAD)
        v, why = hivv._upgrade_verdict(self.CLEAN, votes)
        assert v == "ok" and "2/2 brains approved" in why, why

    def test_the_denominator_is_the_brains_that_answered(self):
        """Pinned at the source, not just the output: the old denominator
        counted only votes that carried a verdict, so three dead brains
        divided by zero. (The prose comment above the fix still QUOTES the
        old wording -- that is why this asserts on the f-string, not on the
        whole file.)"""
        body = _body("_upgrade_verdict")
        assert "{len(ok)}/{len(answered)} brains" in body
        assert "len([v for v in votes if v.get('verdict')])} brains" not in body


# 4. it is actually wired ---------------------------------------------------------
class TestItIsWiredEverywhere:
    def test_the_register_carries_the_diagnosis(self):
        assert '"llm_issues": _llm_issues_reg' in SRC

    def test_the_heartbeat_carries_the_diagnosis(self):
        assert '"llm_issues": _hb_issues' in SRC
        assert '"local_models": _hb_models' in SRC

    def test_the_doctor_prints_the_section(self):
        body = _body("cmd_doctor")
        assert "llm self-check" in body
        assert "llm_selfcheck(" in body

    def test_the_nodes_table_has_the_column(self):
        assert '"LLM"' in SRC, "the table needs the LLM column"

    def test_the_nodes_table_prints_the_sentence_and_the_command(self):
        body = _body("cmd_nodes")
        assert "needs attention" in body
        assert "i.get('fix')" in body or 'i.get("fix")' in body

    def test_the_node_detail_prints_the_issues(self):
        assert "llm issues" in _body("cmd_node")

    def test_the_hub_publishes_the_merged_list(self):
        routes = (REPO / "api" / "routes" / "control-routes.js").read_text()
        assert "llmHealth.issuesFor(n)" in routes

    def test_the_hub_stores_the_bee_report_sanitized(self):
        orch = (REPO / "api" / "lib" / "orchestrator.js").read_text()
        assert "llmHealth.sanitizeReported(data.llm_issues)" in orch

    def test_the_totals_row_has_exactly_as_many_cells_as_headers(self):
        """BUILT was added to HEADERS without a matching cell, so RAM sat
        under Q and the GPU cell was empty -- a total that disagrees with its
        own column names. Parsed with ast, never eyeballed."""
        tree = ast.parse(SRC)
        found = {}
        for n in ast.walk(tree):
            if not isinstance(n, ast.Assign):
                continue
            for t in n.targets:
                if isinstance(t, ast.Name) and t.id in ("HEADERS", "tot_row"):
                    found[t.id] = n.value
        assert "HEADERS" in found and "tot_row" in found
        assert len(found["HEADERS"].elts) == len(found["tot_row"].elts), (
            "%d headers vs %d total cells"
            % (len(found["HEADERS"].elts), len(found["tot_row"].elts)))


# 5. the hub side (node -e: pytest is the gate) -----------------------------------
class TestHubSide:
    def test_the_floor_constants_agree(self):
        """One number, two languages. Drift here means the CLI warns about a
        slot the hub calls healthy -- which is the whole bug again."""
        js = ("console.log(require('./api/lib/llm-health.js')"
              ".AGENT_TOOLKIT_FLOOR)")
        hub = int(node(js))
        assert hub == hivv._llm_slot_floor() == hivv._AGENT_TOOLKIT_FLOOR

    def test_the_two_tiers_agree_across_languages(self):
        """The hivv-chat floor must be the SAME number in both places, or the
        CLI calls khoji medium and the hub calls it high."""
        js = ("const h=require('./api/lib/llm-health.js');"
              "console.log(h.HIVV_TOOLKIT_FLOOR, h.AGENT_TOOLKIT_FLOOR)")
        hv, agent = (int(x) for x in node(js).split())
        assert hv == hivv._HIVV_TOOLKIT_FLOOR
        assert agent == hivv._AGENT_TOOLKIT_FLOOR
        assert hv < agent

    def test_the_hub_derives_the_ishq_slot_issue(self):
        js = """
        const h = require('./api/lib/llm-health.js');
        const out = h.derivedFrom({local_models:[
          {provider:'llama.cpp:8080', port:8080, ctx_slot:1024, slots:4}]});
        if (out.length !== 1 || out[0].code !== 'llm_slot_too_small')
          throw new Error('expected the slot issue: ' + JSON.stringify(out));
        if (!/--set np=1/.test(out[0].fix) || !/--set ctx=/.test(out[0].fix))
          throw new Error('the fix must raise np AND ctx: ' + out[0].fix);
        if (out[0].severity !== 'high')
          throw new Error('ishq-tier must be high: ' + out[0].severity);
        if (!/EVERY request/.test(out[0].evidence))
          throw new Error('under the hivv toolkit it must say so: ' + out[0].evidence);
        // khoji-tier: fits hivv chat, breaks agent sessions — NOT "every request"
        const k = h.derivedFrom({local_models:[{ctx_slot:4096, slots:1}]});
        if (k.length !== 1 || k[0].severity !== 'medium')
          throw new Error('4096 must be medium: ' + JSON.stringify(k));
        if (!/hivv chat fits/.test(k[0].evidence) || /EVERY request/.test(k[0].evidence))
          throw new Error('wrong claim for 4096: ' + k[0].evidence);
        console.log('derived');
        """
        assert "derived" in node(js)

    def test_the_hub_never_invents_an_issue_without_data(self):
        """No model, no ctx (ollama), a slot big enough, a non-array report --
        all []. Absence of data is not a finding."""
        js = """
        const h = require('./api/lib/llm-health.js');
        const cases = [
          {}, {local_models:[]},
          {local_models:[{provider:'ollama', port:11434}]},
          {local_models:[{ctx_slot:32768, slots:1}]},
          {llm_issues:'boom'},
        ];
        for (const c of cases) {
          const got = h.issuesFor(c);
          if (got.length)
            throw new Error('invented ' + JSON.stringify(got)
                            + ' for ' + JSON.stringify(c));
        }
        console.log('quiet');
        """
        assert "quiet" in node(js)

    def test_the_hub_shapes_a_hostile_report(self):
        """The report is untrusted input rendered to operators -- cap, clip,
        dedupe, and drop a claim with no evidence behind it."""
        js = """
        const h = require('./api/lib/llm-health.js');
        const out = h.sanitizeReported([
          null, 42, 'x', [],
          {code:'BAD CODE!', evidence:'e'},
          {code:'no_evidence'},
          {code:'dup', evidence:'one'}, {code:'dup', evidence:'two'},
          {code:'x'.repeat(300), evidence:'e'.repeat(9999),
           fix:'f'.repeat(9999), severity:'nonsense'},
        ]);
        if (out.length !== 2) throw new Error('expected 2: ' + JSON.stringify(out));
        if (out[0].evidence !== 'one') throw new Error('dedupe kept the wrong one');
        if (out[1].severity !== 'medium') throw new Error('bad severity passed');
        if (out[1].evidence.length > 240) throw new Error('evidence not clipped');
        if (out[1].code.length > 64) throw new Error('code not clipped');
        console.log('shaped');
        """
        assert "shaped" in node(js)

    def test_the_bee_report_wins_over_the_hub_reading(self):
        """The bee knows its BIND; the hub only knows the number. Same code
        becomes ONE row, and the bee's richer evidence is kept."""
        js = """
        const h = require('./api/lib/llm-health.js');
        const out = h.issuesFor({
          local_models:[{ctx_slot:1024, slots:4}],
          llm_issues:[{code:'llm_slot_too_small', severity:'high',
                       evidence:'4 slot(s) x 1024 tokens', fix:'bee fix'},
                      {code:'llm_bind_loopback', severity:'high',
                       evidence:'8080 bound to 127.0.0.1',
                       fix:'hivv doctor --fix'}],
        });
        if (out.length !== 2) throw new Error(JSON.stringify(out));
        const slot = out.find(i => i.code === 'llm_slot_too_small');
        if (slot.evidence !== '4 slot(s) x 1024 tokens') throw new Error('bee evidence lost');
        if (slot.fix !== 'bee fix') throw new Error('bee fix lost');
        console.log('merged');
        """
        assert "merged" in node(js)
