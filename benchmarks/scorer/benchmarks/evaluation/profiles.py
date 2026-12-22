from __future__ import annotations

from pathlib import Path
from typing import Any

from .io import read_object
from .models import BenchmarkProfile
from .schema import validate


def load_assets(profile: BenchmarkProfile) -> tuple[dict[str, Any], dict[str, Any]]:
    benchmark = read_object(profile.benchmark_path)
    reference_document = read_object(profile.reference_qois_path)
    validate(reference_document, "foambench_qoi_reference.schema.json")
    references = reference_document.get("cases")
    if not isinstance(references, dict):
        raise ValueError(f"reference QoI file has no cases object: {profile.reference_qois_path}")
    if len(references) != profile.expected_case_count:
        raise ValueError(
            f"profile membership mismatch: expected {profile.expected_case_count}, got {len(references)}"
        )
    current_design = (
        read_object(profile.benchmark_path.parent / "extended_qoi_design.json")
        if profile.extractor == "extended" else None
    )
    for case_id, reference in references.items():
        principal = reference.get("principal_metrics", [])
        qois = reference.get("qois", {})
        tolerances = reference.get("tolerances", {})
        missing_values = sorted(set(principal) - set(qois))
        missing_tolerances = sorted(set(principal) - set(tolerances))
        if missing_values or missing_tolerances:
            raise ValueError(
                f"reference QoI contract incomplete for {case_id}: "
                f"missing_values={missing_values}, missing_tolerances={missing_tolerances}"
            )
        if profile.extractor == "extended":
            from .extbench import design_case_contract

            expected_branch, expected_principal = design_case_contract(case_id, current_design or {})
            if reference.get("branch_id") != expected_branch:
                raise ValueError(
                    f"ExtBench branch drift for {case_id}: "
                    f"reference={reference.get('branch_id')!r}, design={expected_branch!r}"
                )
            if set(principal) != set(expected_principal):
                raise ValueError(
                    f"ExtBench principal-metric drift for {case_id}: "
                    f"reference={sorted(principal)}, design={sorted(expected_principal)}"
                )
    benchmark_cases = benchmark.get("cases") if isinstance(benchmark.get("cases"), dict) else benchmark
    if not isinstance(benchmark_cases, dict):
        raise ValueError(f"benchmark has no case mapping: {profile.benchmark_path}")
    missing = sorted(set(references) - set(benchmark_cases))
    if missing:
        raise ValueError("benchmark is missing reference cases: " + ", ".join(missing))
    return benchmark_cases, references


def expected_end_time(case: dict[str, Any]) -> float | None:
    text = case.get("system/controlDict")
    if not isinstance(text, str):
        return None
    import re

    match = re.search(r"(?m)^\s*endTime\s+([-+0-9.eE]+)\s*;", text)
    return float(match.group(1)) if match else None


def expected_completion_time(case: dict[str, Any], reference: dict[str, Any]) -> float | None:
    latest = reference.get("latest_time")
    if isinstance(latest, (int, float)):
        return float(latest)
    return expected_end_time(case)
