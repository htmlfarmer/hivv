#!/usr/bin/env python3
"""ml/ablate.py — CLI for the GNN vs feature-only ablation (logic: hivv_net/ablate.py).

    python3 ml/ablate.py [--graph G] [--model M] [--cold-homes K] [--json]
"""

import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from hivv_net.ablate import main  # noqa: E402

if __name__ == "__main__":
    raise SystemExit(main())
