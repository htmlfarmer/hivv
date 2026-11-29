"""HIVV-GUARD Phase 3A — the ae-deep trainer: end-to-end + Python→JS parity.

Python trains (scripts/guard-train.py, numpy only), Node scores
(api/lib/guard.js deepScore, pure arithmetic). The two must agree on the SAME
weights to ~float noise, and every failure mode must collapse to null on the
JS side — an artifact can only improve detection, never break it.

Run:  python3 -m pytest tests/test_guard_deep.py -q
Skips cleanly when numpy is absent (optional dependency, local-first law).
"""

import hashlib
import importlib.util
import json
import os
import pathlib
import subprocess

import pytest

REPO = pathlib.Path(__file__).resolve().parents[1]
TRAINER = REPO / "scripts" / "guard-train.py"

np = pytest.importorskip("numpy", reason="guard-train needs numpy (optional dep)")

spec = importlib.util.spec_from_file_location("guard_train", TRAINER)
GT = importlib.util.module_from_spec(spec)
spec.loader.exec_module(GT)


def synth_window(n=80, seed=0):
    """A coherent world: f0≈f1 correlated, the rest gently varying — the same
    shape the linear-AE tests use, so a deep model has structure to learn."""
    rng = np.random.default_rng(seed)
    rows = []
    for i in range(n):
        a = 40.0 + rng.normal(0, 3.0)
        b = a + rng.normal(0, 0.5)
        rows.append([a, b, 10.0 + (i % 7), 2.0 + (i % 5) * 0.1, 800.0 + (i % 11) * 10.0, (i % 4) / 10.0])
    return rows


def make_export(tmp_path):
    nodes = {
        "bee-alpha": {"window": synth_window(80, 1), "observations": 80},
        "bee-beta": {"window": synth_window(80, 2), "observations": 80},
        "bee-gamma": {"window": synth_window(80, 3), "observations": 80},
    }
    p = tmp_path / "export.json"
    p.write_text(json.dumps({
        "ok": True, "format": "hivv-guard-export.v1",
        "features": GT.FEATURES, "nodes": nodes,
    }))
    return p


def run_trainer(tmp_path, *extra):
    out = tmp_path / "ae-deep.json"
    proc = subprocess.run(
        ["python3", str(TRAINER), "--from-json", str(make_export(tmp_path)),
         "--out", str(out), "--epochs", "80", "--hidden", "8",
         "--min-vectors", "200", "--seed", "3", *extra],
        capture_output=True, text=True, timeout=300,
    )
    return proc, out


def run_node(script, env_extra):
    env = dict(os.environ)
    env.update(env_extra)
    proc = subprocess.run(["node", "-e", script], capture_output=True, text=True,
                          timeout=60, cwd=str(REPO), env=env)
    assert proc.returncode == 0, f"node failed: {proc.stderr[-800:]}"
    return proc.stdout


SCORE_JS = r"""
const guard = require('./api/lib/guard');
const loaded = guard.loadDeepModel({ force: true });
if (!loaded.ok) { console.log(JSON.stringify({ reason: loaded.reason, out: null })); process.exit(0); }
const probes = JSON.parse(process.env.GUARD_PROBES);
const out = probes.map(p => {
  const s = guard.deepScore(p.node, p.obs);
  return s ? { z: s.z, error: s.error, via: s.via } : null;
});
console.log(JSON.stringify({ reason: loaded.reason, out }));
"""


def test_trainer_writes_artifact_and_sidecar(tmp_path):
    proc, out = run_trainer(tmp_path)
    assert proc.returncode == 0, proc.stderr[-800:]
    side = out.parent / "ae-deep.sha256"
    assert out.exists() and side.exists(), "json first, sidecar LAST"
    model = json.loads(out.read_text())
    assert model["format"] == "hivv-guard-ae-deep.v1"
    assert model["features"] == GT.FEATURES
    assert model["arch"][0] == 6 and model["arch"][2] == 6
    assert model["weights"]["W1"].__len__() == model["arch"][1]
    assert model["weights"]["W2"].__len__() == 6
    assert model["error"]["sd"] > 0, "zero dispersion must be refused before writing"
    assert "bee-alpha" in model["normalization"]
    assert model["trained"]["vectors"] >= 200
    # sidecar is the byte digest of the json
    want = hashlib.sha256(out.read_bytes()).hexdigest()
    assert side.read_text().split()[0] == want


def test_check_mode_is_the_exit_code_watchdog(tmp_path):
    _, out = run_trainer(tmp_path)
    ok = subprocess.run(["python3", str(TRAINER), "--check", "--out", str(out)],
                        capture_output=True, text=True, timeout=60)
    assert ok.returncode == 0, ok.stdout + ok.stderr
    # tamper with the model — the digest must catch it
    out.write_bytes(out.read_bytes() + b" ")
    bad = subprocess.run(["python3", str(TRAINER), "--check", "--out", str(out)],
                         capture_output=True, text=True, timeout=60)
    assert bad.returncode == 1
    assert "STALE/CORRUPT" in bad.stdout
    # absent → 1, never 0 (garbage never reads as fine)
    gone = subprocess.run(["python3", str(TRAINER), "--check", "--out", str(tmp_path / "nope.json")],
                          capture_output=True, text=True, timeout=60)
    assert gone.returncode == 1


def test_trainer_refuses_a_thin_pool(tmp_path):
    proc = subprocess.run(
        ["python3", str(TRAINER), "--from-json", str(make_export(tmp_path)),
         "--out", str(tmp_path / "thin.json"), "--min-vectors", "99999"],
        capture_output=True, text=True, timeout=120)
    assert proc.returncode == 1
    assert "wait for more sweeps" in proc.stderr
    assert not (tmp_path / "thin.json").exists()


def test_python_and_node_agree(tmp_path):
    """The parity test: the SAME weights, computed both ways, must match."""
    import shutil
    _, out = run_trainer(tmp_path)
    home = tmp_path.parent / "guard-home"
    dest = home / "hivv-guard"
    dest.mkdir(parents=True, exist_ok=True)
    shutil.copy(out, dest / "ae-deep.json")
    shutil.copy(out.parent / "ae-deep.sha256", dest / "ae-deep.sha256")
    model = json.loads(out.read_text())
    W1 = np.array(model["weights"]["W1"]); b1 = np.array(model["weights"]["b1"])
    W2 = np.array(model["weights"]["W2"]); b2 = np.array(model["weights"]["b2"])
    emean, esd = model["error"]["mean"], model["error"]["sd"]

    def py_score(node, obs):
        norm = model["normalization"][node]
        z = np.zeros(6)
        for j, feat in enumerate(GT.FEATURES):
            v = obs.get(feat)
            if v is not None:
                z[j] = (float(v) - norm["mean"][j]) / norm["sd"][j]
        h = np.maximum(0.0, W1 @ z + b1)
        xhat = W2 @ h + b2
        err = float(np.linalg.norm(xhat - z))
        return err, (err - emean) / esd

    probes = []
    mean0 = float(np.mean([r[0] for r in synth_window(80, 1)]))
    sd0 = float(np.std([r[0] for r in synth_window(80, 1)]))
    mean1 = float(np.mean([r[1] for r in synth_window(80, 1)]))
    sd1 = float(np.std([r[1] for r in synth_window(80, 1)]))
    probes.append({"node": "bee-alpha", "obs": {"cpu_pct": mean0 + 2 * sd0, "mem_pct": mean1 + 2 * sd1,
                                                "tps": 12.0, "tokens_per_job": 2.3,
                                                "latency_p50": 850.0, "fail_rate": 0.25}})
    probes.append({"node": "bee-alpha", "obs": {"cpu_pct": mean0 + 2 * sd0, "mem_pct": mean1 - 2 * sd1,
                                                "tps": 10.0, "tokens_per_job": 2.0,
                                                "latency_p50": 800.0, "fail_rate": 0.0}})  # joint weirdness
    probes.append({"node": "bee-beta", "obs": {"cpu_pct": 40.0, "mem_pct": 40.0}})          # missing → 0-imputation
    probes.append({"node": "bee-gamma", "obs": {"cpu_pct": 99.0, "mem_pct": 1.0, "tps": 900.0}})

    out_json = run_node(SCORE_JS, {"HIVV_DATA_DIR": str(home),
                                   "GUARD_PROBES": json.dumps(probes)})
    res = json.loads(out_json)
    assert res["reason"] == "ready", res
    for probe, js in zip(probes, res["out"]):
        assert js is not None and js["via"] == "ae-deep"
        py_err, py_z = py_score(probe["node"], probe["obs"])
        assert abs(js["error"] - py_err) < 1e-6, f"error mismatch: {js['error']} vs {py_err}"
        assert abs(js["z"] - py_z) < 1e-5, f"z mismatch: {js['z']} vs {py_z}"


def test_node_fails_open_on_every_broken_artifact(tmp_path):
    _, out = run_trainer(tmp_path)
    home = tmp_path.parent / "guard-home-fail"
    home.mkdir(exist_ok=True)
    # place the artifact where HIVV_DATA_DIR points
    dest = home / "hivv-guard"
    dest.mkdir(exist_ok=True)
    import shutil
    shutil.copy(out, dest / "ae-deep.json")
    shutil.copy(out.parent / "ae-deep.sha256", dest / "ae-deep.sha256")

    probes = json.dumps([{"node": "bee-alpha", "obs": {"cpu_pct": 50.0}}])

    def score_reason():
        return json.loads(run_node(SCORE_JS, {"HIVV_DATA_DIR": str(home), "GUARD_PROBES": probes}))

    # healthy → ready with scores
    res = score_reason()
    assert res["reason"] == "ready" and res["out"][0] is not None

    # tampered bytes → sha256 → null scores (fail-open)
    p = dest / "ae-deep.json"
    p.write_bytes(p.read_bytes() + b" ")
    res = score_reason()
    assert res["reason"] == "sha256" and res["out"] is None

    # corrupt JSON (digest re-matched so it passes integrity, fails schema)
    p.write_text("{not json")
    (dest / "ae-deep.sha256").write_text(hashlib.sha256(p.read_bytes()).hexdigest() + "  ae-deep.json\n")
    res = score_reason()
    assert res["reason"] == "unreadable" and res["out"] is None

    # sidecar missing → absent (a crash mid-write reads as nothing, not valid)
    (dest / "ae-deep.sha256").unlink()
    res = score_reason()
    assert res["reason"] == "absent" and res["out"] is None

    # a bee not in the training set → null (falls back to ae-linear in prod)
    shutil.copy(out, dest / "ae-deep.json")
    shutil.copy(out.parent / "ae-deep.sha256", dest / "ae-deep.sha256")
    res = json.loads(run_node(SCORE_JS, {"HIVV_DATA_DIR": str(home),
                                         "GUARD_PROBES": json.dumps([{"node": "bee-new", "obs": {"cpu_pct": 50.0}}])}))
    assert res["reason"] == "ready" and res["out"] == [None]
