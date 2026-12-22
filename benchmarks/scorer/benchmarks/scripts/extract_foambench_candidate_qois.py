#!/usr/bin/env python3
"""Compatibility entry point for FoamBench candidate QoI extraction.

Basic and advanced contracts use structured field histories and spatial
profiles.  Those metrics are implemented by :mod:`basic_advanced`, whereas
the historical ``field_extractor`` only produces generic scalar diagnostics.
Keep the latter available for legacy callers, but route contract-backed
FoamBench cases to the structured implementation.
"""
from __future__ import annotations

import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from benchmarks.evaluation.field_extractor import *  # noqa: F401,F403
from benchmarks.evaluation.field_extractor import (
    extract_case_qois as _legacy_extract_case_qois,
    required_metrics as _legacy_required_metrics,
)
from benchmarks.evaluation.basic_advanced import ADVANCED_TEMPLATE, GROUPS, extract as _structured_extract


def _supports_structured_contract(case_id: str) -> bool:
    """Return whether ``case_id`` belongs to Basic or Advanced FoamBench."""
    return case_id in ADVANCED_TEMPLATE or case_id.split("/", 1)[0] in GROUPS


def extract_case_qois(case_dir, case_id, reference_path=None, log_paths=None):
    """Extract contract QoIs, preserving the legacy generic fallback.

    Evolution evaluation always provides ``reference_path``.  Its metric set
    is therefore the authoritative requested/required set for the structured
    extractor.  Legacy synthetic contracts retain their original behavior.
    """
    if reference_path is not None and _supports_structured_contract(case_id):
        required, _ = _legacy_required_metrics(reference_path, case_id)
        return _structured_extract(
            case_dir,
            case_id,
            requested_metrics=required,
            required_metrics=required,
        )
    return _legacy_extract_case_qois(case_dir, case_id, reference_path, log_paths)


if __name__ == "__main__":
    raise SystemExit(main())
