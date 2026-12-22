"""Load the visible, reference-free Extended measurement contract."""
from __future__ import annotations

import hashlib
import json
from pathlib import Path
from typing import Any

ROOT = Path(__file__).resolve().parents[2]
PATH = ROOT / "benchmarks/extended_measurement_specs.json"
SCHEMA = "easyfoam.extbench.measurement.v1"


def _sha(text: str) -> str:
    return hashlib.sha256(text.encode()).hexdigest()


def load_measurement_spec(case_id: str, requirement: str | None = None) -> dict[str, Any] | None:
    """Return one case contract; reference values and tolerances are absent by construction."""
    if not PATH.is_file() or "/" not in case_id:
        return None
    document = json.loads(PATH.read_text(encoding="utf-8"))
    if document.get("schema_version") != "easyfoam.extbench.measurement_specs.v1":
        raise ValueError("unsupported measurement contract")
    spec = document.get("cases", {}).get(case_id)
    if not isinstance(spec, dict):
        return None
    if spec.get("measurement_schema") != SCHEMA:
        raise ValueError(f"invalid measurement schema for {case_id}")
    if requirement is not None:
        spec = dict(spec)
        spec["requirement_sha256"] = _sha(requirement)
    return spec


def prompt_measurement_spec(case_id: str, requirement: str) -> str:
    spec = load_measurement_spec(case_id, requirement)
    if spec is None:
        return ""
    return (
        "Measurement contract for this ExtBench task (visible task definition; it contains no reference answer or tolerance):\n"
        + json.dumps(spec, ensure_ascii=False, indent=2)
        + "\nUse this contract to plan what fields, patches, probes, meshes, and saved times must be retained. "
        "Do not invent a proxy when a principal measurement is unavailable; report the missing evidence.\n\n"
    )
