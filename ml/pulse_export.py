#!/usr/bin/env python3
"""ml/pulse_export.py — export the HIVV-PULSE artifacts the gateway serves.

    python3 ml/pulse_export.py                     # series + train_report → profiles.json + manifest.json
    python3 ml/pulse_export.py --out /tmp/pulse

Stage 3 of the refresh loop: build → train → EXPORT (manifest LAST).
Exit codes: 0 ok · 1 refusal (stale/mismatched inputs never ride along).
"""

from __future__ import annotations

import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from hivv_pulse.export import main                     # noqa: E402


if __name__ == "__main__":
    raise SystemExit(main())
