from __future__ import annotations

from typing import Any

from .comparison import compare_case
from .extbench import extract_contract_case

from .field_candidate import extract_field_candidate
from .models import BenchmarkProfile, CaseArtifact
from .schema import validate


def empty_candidate(case_id: str, status: str, reason: str) -> dict[str, Any]:
    return {
        "schema_version": "foambench.qoi.candidate",
        "case_id": case_id,
        "status": status,
        "qois": {},
        "health": {"status": "not_assessed", "reason": reason},
    }


def evaluate_qoi(
    artifact: CaseArtifact,
    profile: BenchmarkProfile,
    reference: dict[str, Any],
    *,
    execution_pass: bool,
) -> dict[str, Any]:
    if not execution_pass or artifact.case_dir is None:
        return {
            "status": "not_evaluated_execution_failure",
            "physics_grounded_qoi_pass": False,
            "effective_pass_ratio": 0.0,
            "candidate": empty_candidate(
                artifact.case_id, "not_evaluated_execution_failure", "execution_not_passed"
            ),
            "comparison": None,
        }
    try:
        if profile.extractor == "extended":
            candidate = extract_contract_case(artifact.case_dir, artifact.case_id)
            required = candidate.get("required_metrics", [])
        elif profile.extractor == "field":
            required = reference.get("principal_metrics")
            if not isinstance(required, list):
                required = list(reference.get("qois", {}))
            requested = list(reference.get("qois", {}))
            candidate = extract_field_candidate(
                artifact.case_dir,
                artifact.case_id,
                requested,
                required_metrics=required,
                log_paths=list(artifact.solver_logs),
            )
        else:
            raise ValueError(f"unknown QoI extractor: {profile.extractor}")
        validate(candidate, "foambench_qoi_candidate.schema.json")
        comparison = compare_case(reference, candidate, profile.required_qoi_fraction)
        validate(comparison, "foambench_qoi_comparison.schema.json")
        health = candidate.get("health")
        health_pass = not isinstance(health, dict) or health.get("status") in {None, "pass"}
        physics_grounded_qoi = bool(comparison.get("physics_grounded_qoi_pass") and health_pass)
        return {
            "status": "pass" if physics_grounded_qoi else str(comparison.get("status", "fail")),
            "physics_grounded_qoi_pass": physics_grounded_qoi,
            "effective_pass_ratio": float(comparison.get("qoi_pass_ratio", 0.0)) if health_pass else 0.0,
            "candidate": candidate,
            "comparison": comparison,
        }
    except Exception as exc:
        return {
            "status": "evaluation_error",
            "physics_grounded_qoi_pass": False,
            "effective_pass_ratio": 0.0,
            "candidate": empty_candidate(artifact.case_id, "error", str(exc)),
            "comparison": None,
            "error": str(exc),
        }
