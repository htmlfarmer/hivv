"""HIVV-NET — the hive's graph brain (HIVV_NET_PLAN.md).

Python trains, Node scores. This package is the TRAINING half:
  graph.py     — schema, validation, hashing (the data laws, in code)
  snapshot.py  — hub state -> graph (orchestrator JSON, optional PostgreSQL)
  model.py     — GraphSAGE, hand-rolled (torch, no PyG)
  train.py     — losses, masking, eval
  export.py    — manifest + weights + embeddings JSON for the gateway
  synth.py     — 10,000-home synthetic hive + cold-start experiment
"""

__version__ = "0.1.0"

# Checkpoints store torch_version; older ones carry a TorchVersion object that
# torch.load(weights_only=True) refuses. Allowlist exactly that one class —
# NEVER weights_only=False: a loader that executes pickle is precisely what
# this repo's scanners exist to catch. Importing hivv_net anywhere registers it.
try:
    from torch.serialization import add_safe_globals
    from torch.torch_version import TorchVersion
    add_safe_globals([TorchVersion])
except Exception:  # torch without the API, or torch absent at all
    pass
