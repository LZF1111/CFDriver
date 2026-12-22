#!/usr/bin/env python3
"""Compatibility CLI for the canonical FoamBench reference extractor."""
from __future__ import annotations

import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from benchmarks.evaluation.qoi_reference import *  # noqa: F401,F403
from benchmarks.evaluation.qoi_reference import main


if __name__ == "__main__":
    raise SystemExit(main())
