#!/usr/bin/env python3
"""ml/build_series.py — build the HIVV-PULSE time series from live hub history.

    python3 ml/build_series.py                 # query the DB, write series.json
    python3 ml/build_series.py --print         # stats to stdout
    python3 ml/build_series.py --out /tmp/s.json

Output defaults to $HIVV_DATA_DIR/hivv-pulse/series.json (the state dir law) —
derived artifacts never enter git. The series is the INPUT to training; the
artifacts the gateway serves come from ml/pulse_export.py.

Exit codes: 0 ok · 1 data-law refusal or no database.
(The counterpart of ml/build_snapshot.py for HIVV-NET — see HIVV_PULSE_PLAN.md.)
"""

from __future__ import annotations

import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from hivv_pulse.series import main                      # noqa: E402


if __name__ == "__main__":
    raise SystemExit(main())
