#!/usr/bin/env python3
"""Compatibility CLI for the Extended FoamBench QoI audit extractor."""
from __future__ import annotations

import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from benchmarks.evaluation.extbench import *  # noqa: F401,F403
from benchmarks.evaluation.extbench import main


if __name__ == "__main__":
    raise SystemExit(main())
