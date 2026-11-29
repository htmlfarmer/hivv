#!/usr/bin/env python3
"""packaging/check_deps.py — the binary contract:
hivv-cli.py must RUN on the Python standard library alone, so PyInstaller
can freeze it into a single self-contained binary. CI runs this first.

THE CONTRACT, precisely (v2 — the first v0.3.0 tag caught v1 being WRONG):
  * an UNGUARDED import must be stdlib — the frozen binary would crash
    without it.
  * a GUARDED import (inside try/except ImportError — or a bare except)
    may name any package: the code has an explicit fallback, so the frozen
    binary DEGRADES HONESTLY instead of dying. v0.3.0's first run failed on
    exactly this: cryptography (openssl fallback in identity) and pytest
    (unittest fallback in verify) — both properly guarded, both false
    positives under the old flat scan.
  * imports in HANDLER bodies are checked normally: a fallback that itself
    needs a non-stdlib package is not a fallback.

Usage: python3 packaging/check_deps.py [path/to/hivv-cli.py]
"""
import ast
import sys

CLI = sys.argv[1] if len(sys.argv) > 1 else "public_html/hivv-cli.py"

if not hasattr(sys, "stdlib_module_names"):
    print("FAIL: needs Python 3.10+ for sys.stdlib_module_names")
    sys.exit(1)
stdlib = set(sys.stdlib_module_names)

# modules that are stdlib but sometimes missing from stdlib_module_names
EXTRA_OK = {"__future__", "encodings", "importlib", "pkgutil", "ctypes", "wx", "wincrypt"}

GUARDED_EXC = ("ImportError", "ModuleNotFoundError")

tree = ast.parse(open(CLI, encoding="utf-8").read(), CLI)


def _roots(node, into):
    if isinstance(node, ast.Import):
        for a in node.names:
            into.add(a.name.split(".")[0])
    elif isinstance(node, ast.ImportFrom):
        if node.module and node.level == 0:
            into.add(node.module.split(".")[0])


def _is_guarded_try(t) -> bool:
    for h in t.handlers:
        if h.type is None:                       # bare except: catches all
            return True
        names = h.type.elts if isinstance(h.type, ast.Tuple) else [h.type]
        if any(isinstance(n, ast.Name) and n.id in GUARDED_EXC for n in names):
            return True
    return False


mods = set()          # unguarded roots — what the binary MUST have
guarded = set()       # optional roots — present only when the box has them
for node in ast.walk(tree):
    if isinstance(node, ast.Try) and _is_guarded_try(node):
        for sub in node.body:                   # try BODY only, never handlers
            _roots(sub, guarded)
    _roots(node, mods)

bad = sorted(m for m in mods - guarded
             if m not in stdlib and m not in EXTRA_OK and not m.startswith("_"))
if bad:
    print(f"FAIL: unguarded non-stdlib imports in {CLI}: {', '.join(bad)}")
    print("      the frozen binary would crash — guard them with")
    print("      try/except ImportError (and give them a real fallback),")
    print("      or update the CI build with the deps.")
    sys.exit(1)
optional = sorted(m for m in guarded if m not in stdlib and not m.startswith("_"))
print(f"OK: {CLI} runs on stdlib alone ({len(mods)} unguarded roots; "
      f"guarded optional: {', '.join(optional) or 'none'})")
