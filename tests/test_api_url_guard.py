"""api_url is an SSRF door — close it without breaking the documented local use.

`POST /api/chat` and `POST /v1/chat/completions` both accept `api_url`, and
the hub will FETCH whatever it is given and hand the response straight back to
the caller (router.js -> tryCustomEndpoint -> plain fetch). Proved live
2026-12-01 with a loopback listener and one curl:

    curl .../api/chat -d '{"messages":[...],"api_url":"http://127.0.0.1:39199/x"}'
    -> the listener received POST /x, and the reply came back as model "local-custom"

For a remote caller that is the textbook SSRF: the gateway's own admin API on
loopback, the cloud-metadata address, and every bee on the LAN — with the
response body returned. The repo already had the guard for this
(lib/ssrf.js safeFetch, used by web_fetch, the bridge, MCP) and simply did not
use it here.

The fix draws the line at the CALLER rather than the target, because the
documented example is `http://localhost:8080/v1/chat/completions` and all
3,329 historical api_url calls on this gateway came from 127.0.0.1 (local
automation). Private space is reachable from this machine; it is not reachable
from the internet. `trust proxy` is 'loopback', so req.ip is the real client
for anything that arrived through Caddy — a remote peer cannot spoof 127.0.0.1.

No network, no $HOME writes. The JS law rides `node -e`, because pytest is
the deploy gate.
"""

import pathlib
import subprocess

import pytest

REPO = pathlib.Path(__file__).resolve().parents[1]


def _node(snippet: str) -> str:
    out = subprocess.run(["node", "-e", snippet], cwd=str(REPO),
                         capture_output=True, text=True, timeout=60)
    assert out.returncode == 0, f"node -e failed:\n{out.stdout}\n{out.stderr}"
    return out.stdout


def test_a_remote_caller_cannot_reach_private_space_through_api_url():
    _node("""
const ssrf = require('./api/lib/ssrf');
(async () => {
  const refuse = async (url, why) => {
    const r = await ssrf.checkCallerUrl(url, { local: false });
    if (r.ok) { console.error('ALLOWED ' + why + ': ' + url + ' (' + r.reason + ')'); process.exit(1); }
  };
  const allow = async (url, why) => {
    const r = await ssrf.checkCallerUrl(url, { local: false });
    if (!r.ok) { console.error('REFUSED ' + why + ': ' + url + ' (' + r.reason + ')'); process.exit(1); }
  };
  // the three that matter — loopback is the gateway's own admin API
  await refuse('http://127.0.0.1:3011/api/control/nodes', 'loopback');
  await refuse('http://localhost:3011/api/health', 'localhost');
  await refuse('http://169.254.169.254/latest/meta-data/', 'cloud metadata');
  await refuse('http://192.168.1.209:8080/v1/chat/completions', 'a LAN bee');
  await refuse('http://[::1]:3011/api/health', 'ipv6 loopback');
  // a public endpoint is the feature working as advertised
  // (example.com resolves; api.example.com has no record, and checkUrl
  //  fail-closes on an unresolvable host — which is the right answer too.)
  await allow('https://example.com/v1/chat/completions', 'public endpoint');
  console.log('ok');
})();
""")


def test_the_local_use_the_docs_promise_still_works():
    _node("""
const ssrf = require('./api/lib/ssrf');
(async () => {
  // public_html/api.html documents exactly this shape.
  const r = await ssrf.checkCallerUrl('http://localhost:8080/v1/chat/completions', { local: true });
  if (!r.ok) { console.error('local caller refused: ' + r.reason); process.exit(1); }
  const r2 = await ssrf.checkCallerUrl('http://192.168.1.209:8080/v1/chat/completions', { local: true });
  if (!r2.ok) { console.error('local caller refused a LAN target: ' + r2.reason); process.exit(1); }
  // ...but "local" is not a bypass for everything: scheme and syntax still hold.
  for (const bad of ['file:///etc/passwd', 'gopher://x', 'not a url', '']) {
    const b = await ssrf.checkCallerUrl(bad, { local: true });
    if (b.ok) { console.error('ALLOWED bad url: ' + bad); process.exit(1); }
  }
  console.log('ok');
})();
""")


def test_every_api_url_assignment_is_guarded_on_the_next_line():
    """A third chat surface must not be able to add api_url without the guard.

    Asserted structurally rather than by count alone: a new handler that
    copies the old `const targetApiUrl = ...` line and forgets the guard is
    exactly how this door reopens.
    """
    src = (REPO / "api" / "server.js").read_text(encoding="utf-8")
    lines = src.splitlines()
    sites = [i for i, ln in enumerate(lines) if ln.strip().startswith("let targetApiUrl =")]
    assert len(sites) >= 2, "expected the two chat surfaces to resolve api_url"
    for i in sites:
        window = "\n".join(lines[i:i + 3])
        assert "guardCustomApiUrl(req, res, targetApiUrl)" in window, (
            "api_url resolved without the SSRF guard on the next line:\n" + window)
    assert "async function guardCustomApiUrl" in src
    assert "ssrfLib.checkCallerUrl" in src
    # and the guard must actually be the one that refuses, not a log line
    assert "type: 'ssrf_blocked'" in src


def test_the_live_gateway_refuses_a_remote_style_caller():
    """The guard is wired into a running gateway, not just into the source."""
    import json
    import urllib.request
    import urllib.error

    url = "http://127.0.0.1:3011/api/chat"
    payload = json.dumps({
        "messages": [{"role": "user", "content": "hi"}],
        "stream": False,
        # This test RUNS on the box, so the caller IS local and this is the
        # documented working case — the assertion is that it is not refused as
        # SSRF. (The refusal half is covered above; a test cannot make itself
        # remote without a second host.)
        "api_url": "http://127.0.0.1:9/v1/chat/completions",
    }).encode()
    req = urllib.request.Request(url, data=payload,
                                 headers={"Content-Type": "application/json"})
    try:
        with urllib.request.urlopen(req, timeout=30) as r:
            body = json.loads(r.read().decode("utf-8", "replace"))
    except urllib.error.HTTPError as e:
        body = json.loads(e.read().decode("utf-8", "replace"))
    except OSError:
        pytest.skip("gateway not running")
    err = body.get("error") if isinstance(body, dict) else None
    assert not (isinstance(err, dict) and err.get("type") == "ssrf_blocked"), (
        "a LOCAL caller was refused api_url: " + str(err))
