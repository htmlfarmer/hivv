"""tests/test_packaging_manifests.py — the winget + homebrew manifests are
what a Windows or macOS user actually downloads, and NOTHING pinned them.

Found 2026-12-03: both manifests pointed at `hivv-org/hivv`, a repository
that does not exist — `curl -I` returned **404** for every URL while the
corrected `htmlfarmer/hivv` URL returned **200** — and every checksum was
still the literal `REPLACE_WITH_SHA256`. Two independent failures that
would each have made the packages uninstallable, shipping silently because
`packaging/` outside `check_deps.py` had no test at all.

Pinned here, all network-free (the gate must run with no network):
  * no placeholder checksum survives;
  * every URL names the CANONICAL repo (MOVES.md), never another org;
  * every URL ends in an asset the release workflow actually publishes —
    parsed from build-cli-binaries.yml, so a renamed asset fails here too;
  * checksums are well-formed 64-hex, and not all identical (copy-paste);
  * version + tag agree across the three winget files, the formula, and
    the download URLs, so a version bump cannot leave a stale tag behind;
  * the release workflow DERIVES its repo from github.repository rather
    than hardcoding it — the manifests are the place that must be pinned,
    because a hardcoded one is exactly how the 404 got in.
"""

from __future__ import annotations

import re
from pathlib import Path

REPO = Path(__file__).resolve().parents[1]
PACKAGING = REPO / "packaging"
WINGET = PACKAGING / "winget"
FORMULA = PACKAGING / "homebrew" / "hivv.rb"
WORKFLOW = REPO / ".github" / "workflows" / "build-cli-binaries.yml"

# MOVES.md: htmlfarmer/hivv is the ONE canonical repo. Anything else in a
# download URL is a dead link waiting to be discovered by a user.
CANONICAL = "htmlfarmer/hivv"


def _manifest_files() -> list[Path]:
    return sorted(WINGET.glob("*.yaml")) + ([FORMULA] if FORMULA.exists() else [])


def _published_assets() -> list[str]:
    """Asset names the release workflow uploads, parsed from its
    `files:` block. Parsed rather than duplicated so renaming an asset
    in the workflow and forgetting the manifests fails here."""
    text = WORKFLOW.read_text(encoding="utf-8")
    m = re.search(r"^\s*files:\s*\|\s*$", text, re.M)
    assert m, "release workflow has no files: block"
    assets = []
    for line in text[m.end():].splitlines():
        if not line.strip():
            if assets:
                break
            continue
        # the block is indented; a line at or below its indent ends it
        if not line.startswith(" ") or line.lstrip().startswith("#"):
            if assets:
                break
            continue
        if line.rstrip() != line and assets and not line.startswith("            "):
            break
        name = line.strip()
        if name.startswith("hivv-"):
            assets.append(name)
        elif assets:
            break
    assert assets, "could not parse any asset from the release workflow"
    return assets


def _resolved(text: str) -> str:
    """Expand Ruby #{version} interpolation so a URL filename can be read.

    Without this the # truncates the URL match at ".../v", and the asset
    test reports the letter v as a filename.
    """
    m = (re.search(r'^\s*version\s+"([^"]+)"', text, re.M)
         or re.search(r"^PackageVersion:\s*(\S+)", text, re.M))
    return text.replace("#{version}", m.group(1)) if m else text


def _download_urls(text: str) -> list[str]:
    """ONLY download URLs.

    A comment linking to Microsoft/winget-pkgs is a submission target, not a
    download - treating every github.com URL as an install link made the
    canonical-repo test fail on a perfectly correct comment.
    """
    urls = re.findall(r'''https://github\.com/[^"'\s#]+''', _resolved(text))
    return [u for u in urls if "/releases/download/" in u]


# ── the two bugs, pinned ────────────────────────────────────────────────────

def test_no_placeholder_checksum_survives():
    """REPLACE_WITH_SHA256 shipped in BOTH manifests — a placeholder is a
    guaranteed install failure, and it read like a to-do nobody owned."""
    offenders = []
    for f in _manifest_files():
        if "REPLACE_WITH_SHA256" in f.read_text(encoding="utf-8"):
            offenders.append(f.name)
    assert not offenders, f"placeholder checksum still present: {offenders}"


def test_every_url_names_the_canonical_repo():
    """hivv-org/hivv does not exist — every URL in both manifests 404'd.

    A download URL is the one place a wrong org is not survivable: the
    package simply cannot install, and nothing local can tell you why.
    """
    bad = []
    for f in _manifest_files():
        for u in _download_urls(f.read_text(encoding="utf-8")):
            if f"/{CANONICAL}/" not in u:
                bad.append(f"{f.name}: {u}")
    assert not bad, (
        "download URLs must name the canonical repo "
        f"({CANONICAL}) — these do not:\n  " + "\n  ".join(bad))


def test_every_url_points_at_a_published_asset():
    """The URL's filename must be an asset the release workflow uploads.

    A typo'd or renamed asset is a 404 that no local check would otherwise
    catch — and the manifests are the only consumer that spells it out.
    """
    assets = _published_assets()
    missing = []
    for f in _manifest_files():
        for u in _download_urls(f.read_text(encoding="utf-8")):
            name = u.rsplit("/", 1)[-1]
            if name not in assets:
                missing.append(f"{f.name}: {name}")
    assert not missing, (
        f"assets published by the workflow: {assets}\n"
        "URLs naming something else:\n  " + "\n  ".join(missing))


# ── checksums ───────────────────────────────────────────────────────────────

def test_checksums_are_well_formed_and_distinct():
    """64 lowercase hex each — and NOT all identical, because a copy-paste
    across the four platform blocks would still be well-formed."""
    shas = []
    for f in _manifest_files():
        text = f.read_text(encoding="utf-8")
        # homebrew:  sha256 "<hex>"
        for s in re.findall(r'sha256\s+"([0-9a-fA-F]+)"', text):
            shas.append((f.name, s))
        # winget:    InstallerSha256: <hex>
        for s in re.findall(r"InstallerSha256:\s*(\S+)", text):
            shas.append((f.name, s))
    assert shas, "no checksums found at all"
    for name, s in shas:
        assert len(s) == 64, f"{name}: checksum {s!r} is not 64 chars"
        assert re.fullmatch(r"[0-9a-f]{64}", s), (
            f"{name}: checksum {s!r} must be 64 lowercase hex")
    values = [s for _n, s in shas]
    assert len(set(values)) == len(values), (
        "checksums are not all distinct — a copy-paste across platforms "
        f"would still look well-formed: {values}")


# ── version + tag agreement ─────────────────────────────────────────────────

def _winget_versions() -> dict[str, str]:
    out = {}
    for f in sorted(WINGET.glob("*.yaml")):
        m = re.search(r"^PackageVersion:\s*(\S+)", f.read_text(encoding="utf-8"),
                      re.M)
        assert m, f"{f.name} has no PackageVersion"
        out[f.name] = m.group(1)
    return out


def test_versions_agree_across_every_manifest():
    """A bump in one file and not the others installs the WRONG version —
    or, in the URLs' case, downloads a tag that does not exist yet."""
    winget = _winget_versions()
    assert len(set(winget.values())) == 1, f"winget files disagree: {winget}"
    version = next(iter(winget.values()))

    formula = FORMULA.read_text(encoding="utf-8")
    m = re.search(r'^\s*version\s+"([^"]+)"', formula, re.M)
    assert m, "formula has no version"
    assert m.group(1) == version, (
        f"formula version {m.group(1)} != winget {version}")

    # every download URL must carry that same tag. GitHub release tags are
    # v-prefixed — the formula literally writes v#{version} — so pin that
    # convention rather than papering over the difference.
    for f in _manifest_files():
        for u in _download_urls(f.read_text(encoding="utf-8")):
            tag = u.split("/releases/download/")[1].split("/")[0]
            assert tag == f"v{version}", (
                f"{f.name}: URL tag {tag!r} != v{version}")


def test_the_release_workflow_derives_its_repo():
    """The workflow must NOT hardcode an org in its download instructions —
    ${{ github.repository }} cannot go stale, which is why it survived and
    the manifests' hardcoded one did not."""
    text = WORKFLOW.read_text(encoding="utf-8")
    assert "${{ github.repository }}" in text, (
        "release instructions should derive the repo, not hardcode it")
    # and nothing in the workflow invents a second org for downloads: read
    # the segment BEFORE /releases/download and require the expression.
    # Capture everything between github.com/ and /releases/download. An
    # expression collapses owner+repo into ONE segment, so an org/repo-shaped
    # pattern matches neither form and silently finds nothing (it did).
    hardcoded = re.findall(r"github\.com/(.+?)/releases/download", text)
    assert hardcoded, "expected at least one download URL in the workflow"
    for org in hardcoded:
        assert org == "${{ github.repository }}", (
            f"hardcoded repo in a download URL: {org}")
