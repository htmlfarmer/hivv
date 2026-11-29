#!/usr/bin/env python3
"""ml/pulse_refresh.py — the HIVV-PULSE refresh loop.

    python3 ml/pulse_refresh.py              # build → train → export, receipt always written
    python3 ml/pulse_refresh.py --check      # watchdog: exit 0 fresh · 1 stale/absent/failed

Stage runner for the three isolated subprocesses (HIVV_PULSE_PLAN.md §5).
Documented cron shape (intent, same as HIVV-NET — not wired into deploy.sh):

    23 */6 * * * cd <repo> && python3 ml/pulse_refresh.py >> logs/hivv-pulse-refresh.log 2>&1
"""

from __future__ import annotations

import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from hivv_pulse.refresh import main                  # noqa: E402


if __name__ == "__main__":
    raise SystemExit(main())
