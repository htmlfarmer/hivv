#!/usr/bin/env python3
"""ml/pulse_train.py — fit the HIVV-PULSE statistical floor.

    python3 ml/pulse_train.py                       # series → train_report.json
    python3 ml/pulse_train.py --series S --out R

Reads $HIVV_DATA_DIR/hivv-pulse/series.json (from ml/build_series.py) and
writes train_report.json beside it. Exit codes: 0 ok · 1 refusal.
Stage 2 of the refresh loop (HIVV_PULSE_PLAN.md §5): build → train → export.
"""

from __future__ import annotations

import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from hivv_pulse.train import main                      # noqa: E402


if __name__ == "__main__":
    raise SystemExit(main())
