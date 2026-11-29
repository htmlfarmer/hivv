#!/usr/bin/env python3
"""ml/export.py — CLI: export a trained HIVV-NET model for the gateway.

    python3 ml/export.py [--graph G] [--model M] [--out DIR]
"""

import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from hivv_net.export import main  # noqa: E402

if __name__ == "__main__":
    raise SystemExit(main())
