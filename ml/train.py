#!/usr/bin/env python3
"""ml/train.py — CLI entry for HIVV-NET training (logic: hivv_net/train.py).

    python3 ml/train.py --graph graph.json
    python3 ml/train.py --synthetic --homes 10000 --cold-homes 200
"""

import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from hivv_net.train import main  # noqa: E402

if __name__ == "__main__":
    raise SystemExit(main())
