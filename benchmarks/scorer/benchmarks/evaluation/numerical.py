from __future__ import annotations

import math
import re
from pathlib import Path
from typing import Any

from .foam import FATAL_RE, NONFINITE_RE, NUMBER, final_time_dirs, read_logs
from .health import final_field_health
from .mesh import mesh_evidence, run_check_mesh
from .models import CaseArtifact
from .stability import numerical_scheme, steady_plateau

RESIDUAL_RE = re.compile(
    rf"Solving for (?P<field>[^,\r\n]+),\s*Initial residual = (?P<initial>{NUMBER}),\s*Final residual = (?P<final>{NUMBER})"
)
COURANT_RE = re.compile(rf"Courant Number mean:\s*(?P<mean>{NUMBER})\s+max:\s*(?P<max>{NUMBER})")
CONTINUITY_RE = re.compile(
    rf"(?:time step )?continuity errors\s*:\s*sum local = (?P<local>{NUMBER}),\s*global = (?P<global>{NUMBER}),\s*cumulative = (?P<cumulative>{NUMBER})",
    re.I,
)

DEFAULT_CONTRACT = {
    "final_window_fraction": 0.2,
    "minimum_final_window_samples": 5,
    "final_linear_residual": {"reference_factor": 10.0, "absolute_floor": 1e-3},
    "initial_residual": {"reference_factor": 10.0, "absolute_floor": 1e-3},
    "courant_final_p95": {"reference_factor": 3.0, "absolute_floor": 1.0},
    "courant_peak": {"reference_factor": 3.0, "absolute_floor": 2.0},
    "continuity_global_p95": {"reference_factor": 10.0, "absolute_floor": 1e-5},
    "continuity_cumulative_final": {"reference_factor": 10.0, "absolute_floor": 1e-3},
}


def percentile(values: list[float], fraction: float) -> float | None:
    if not values:
        return None
    ordered = sorted(values)
    position = (len(ordered) - 1) * fraction
    low, high = math.floor(position), math.ceil(position)
    if low == high:
        return ordered[low]
    return ordered[low] + (ordered[high] - ordered[low]) * (position - low)


def final_window(values: list[float], contract: dict[str, Any] = DEFAULT_CONTRACT) -> list[float]:
    count = max(
        int(contract["minimum_final_window_samples"]),
        math.ceil(len(values) * float(contract["final_window_fraction"])),
    )
    return values[-min(len(values), count):]


def parse_logs(paths: list[Path] | tuple[Path, ...], contract: dict[str, Any] = DEFAULT_CONTRACT) -> dict[str, Any]:
    text = read_logs(paths)
    residuals: dict[str, dict[str, list[float]]] = {}
    courants: list[float] = []
    continuity_global: list[float] = []
    continuity_cumulative: list[float] = []
    for match in RESIDUAL_RE.finditer(text):
        field = match.group("field").strip()
        values = residuals.setdefault(field, {"initial": [], "final": []})
        values["initial"].append(float(match.group("initial")))
        values["final"].append(float(match.group("final")))
    courants.extend(float(match.group("max")) for match in COURANT_RE.finditer(text))
    for match in CONTINUITY_RE.finditer(text):
        continuity_global.append(abs(float(match.group("global"))))
        continuity_cumulative.append(abs(float(match.group("cumulative"))))
    residual_summary = {
        field: {
            "sample_count": len(values["initial"]),
            "initial_final_window_p95": percentile(final_window(values["initial"], contract), 0.95),
            "final_final_window_p95": percentile(final_window(values["final"], contract), 0.95),
        }
        for field, values in sorted(residuals.items())
    }
    return {
        "log_paths": [str(path) for path in paths if path.is_file()],
        "fatal_marker": FATAL_RE.search(text) is not None,
        "nonfinite_marker": NONFINITE_RE.search(text) is not None,
        "residual_field_count": len(residuals),
        "residual_record_count": sum(len(values["initial"]) for values in residuals.values()),
        "residuals": residual_summary,
        "initial_residual_final_window_p95": max(
            (record["initial_final_window_p95"] for record in residual_summary.values()
             if record["initial_final_window_p95"] is not None),
            default=None,
        ),
        "final_residual_final_window_p95": max(
            (record["final_final_window_p95"] for record in residual_summary.values()
             if record["final_final_window_p95"] is not None),
            default=None,
        ),
        "courant_count": len(courants),
        "courant_peak": max(courants) if courants else None,
        "courant_final_window_p95": percentile(final_window(courants, contract), 0.95),
        "continuity_count": len(continuity_global),
        "continuity_global_final_window_p95": percentile(final_window(continuity_global, contract), 0.95),
        "continuity_cumulative_final": continuity_cumulative[-1] if continuity_cumulative else None,
    }


def threshold(reference: float, key: str, contract: dict[str, Any] = DEFAULT_CONTRACT) -> float:
    policy = contract[key]
    return max(abs(reference) * float(policy["reference_factor"]), float(policy["absolute_floor"]))


def compatible(
    candidate: float | None,
    reference: float | None,
    key: str,
    contract: dict[str, Any] = DEFAULT_CONTRACT,
) -> tuple[bool | None, float | None]:
    if reference is None:
        return None, None
    limit = threshold(reference, key, contract)
    return candidate is not None and math.isfinite(candidate) and candidate <= limit, limit


def _field_health(candidate: dict[str, Any], case_dir: Path | None) -> tuple[bool | None, bool | None, dict[str, Any]]:
    health = candidate.get("health")
    if not isinstance(health, dict):
        health = final_field_health(case_dir)
        checks = health.get("checks", {})
        return checks.get("parsed_fields_finite"), checks.get("applicable_field_bounds_valid"), health
    checks = health.get("checks") if isinstance(health.get("checks"), dict) else {}
    finite = checks.get("all_parsed_fields_finite")
    bounds = checks.get("applicable_field_bounds_valid")
    if not isinstance(finite, bool) or not isinstance(bounds, bool):
        fallback = final_field_health(case_dir)
        fallback_checks = fallback.get("checks", {})
        finite = finite if isinstance(finite, bool) else fallback_checks.get("parsed_fields_finite")
        bounds = bounds if isinstance(bounds, bool) else fallback_checks.get("applicable_field_bounds_valid")
        health = {"candidate_health": health, "independent_field_health": fallback}
    return finite if isinstance(finite, bool) else None, bounds if isinstance(bounds, bool) else None, health


def evaluate_numerical(
    artifact: CaseArtifact,
    *,
    execution_pass: bool,
    qoi_candidate: dict[str, Any],
    reference_logs: list[Path] | tuple[Path, ...] = (),
    reference_case_dir: Path | None = None,
    reference_qois: dict[str, Any] | None = None,
    reference_statistics: dict[str, Any] | None = None,
    steady_plateau_enabled: bool = False,
    check_mesh: bool = False,
    mesh_timeout: float = 120.0,
    contract: dict[str, Any] = DEFAULT_CONTRACT,
) -> dict[str, Any]:
    if not execution_pass:
        return {
            "schema_version": "foambench.numerical_validity.v2",
            "status": "not_evaluated_execution_failure",
            "pass": False,
            "checks": {},
            "failed_checks": [],
        }
    candidate = parse_logs(artifact.solver_logs, contract)
    reference = (dict(reference_statistics) if reference_statistics is not None
                 else parse_logs(reference_logs, contract) if reference_logs else {})
    finite_fields, bounded_fields, health = _field_health(qoi_candidate, artifact.case_dir)
    mesh = mesh_evidence(artifact.solver_logs)
    if check_mesh and mesh["status"] == "unavailable":
        mesh = run_check_mesh(artifact.case_dir, mesh_timeout)
    latest, latest_dirs, layout = final_time_dirs(artifact.case_dir)
    scheme = numerical_scheme(artifact.case_dir) if artifact.case_dir else "unknown"
    plateau: dict[str, Any] = {"status": "not_applicable", "applicable": False}
    reference_plateau: dict[str, Any] = {"status": "not_applicable", "applicable": False}
    if steady_plateau_enabled and scheme == "steadyState" and reference_qois:
        reference_plateau = steady_plateau(reference_qois)
        baseline = {
            name: float(metric["relative_span"])
            for name, metric in reference_plateau.get("metrics", {}).items()
            if isinstance(metric, dict) and isinstance(metric.get("relative_span"), (int, float))
        }
        plateau = steady_plateau(qoi_candidate.get("qois", {}), baseline)

    relative = {
        "final_linear_residual_reference_compatible": compatible(
            candidate["final_residual_final_window_p95"], reference.get("final_residual_final_window_p95"),
            "final_linear_residual", contract,
        ),
        "initial_residual_reference_compatible": compatible(
            candidate["initial_residual_final_window_p95"], reference.get("initial_residual_final_window_p95"),
            "initial_residual", contract,
        ),
        "courant_final_reference_compatible": compatible(
            candidate["courant_final_window_p95"], reference.get("courant_final_window_p95"),
            "courant_final_p95", contract,
        ),
        "courant_peak_reference_compatible": compatible(
            candidate["courant_peak"], reference.get("courant_peak"), "courant_peak", contract,
        ),
        "continuity_reference_compatible": compatible(
            candidate["continuity_global_final_window_p95"], reference.get("continuity_global_final_window_p95"),
            "continuity_global_p95", contract,
        ),
        "continuity_cumulative_reference_compatible": compatible(
            candidate["continuity_cumulative_final"], reference.get("continuity_cumulative_final"),
            "continuity_cumulative_final", contract,
        ),
    }
    checks: dict[str, dict[str, Any]] = {
        "solver_log_present": {"status": "pass" if candidate["log_paths"] else "fail", "required": True},
        "no_fatal_marker": {"status": "fail" if candidate["fatal_marker"] else "pass", "required": True},
        "no_nonfinite_log_marker": {"status": "fail" if candidate["nonfinite_marker"] else "pass", "required": True},
        "residual_evidence_present": {
            "status": "pass" if candidate["residual_record_count"] else "fail",
            "required": True,
        },
        "final_fields_present": {"status": "pass" if latest_dirs else "fail", "required": True},
        "mesh_core_valid": {
            "status": mesh["status"],
            "required": mesh["status"] != "unavailable",
        },
        "steady_principal_qoi_plateau": {
            "status": plateau["status"],
            "required": bool(plateau.get("applicable")),
        },
        "all_parsed_final_fields_finite": {
            "status": "not_applicable" if finite_fields is None else "pass" if finite_fields else "fail",
            "required": finite_fields is not None,
        },
        "applicable_field_bounds_valid": {
            "status": "not_applicable" if bounded_fields is None else "pass" if bounded_fields else "fail",
            "required": bounded_fields is not None,
        },
    }
    for name, (passed, limit) in relative.items():
        checks[name] = {
            "status": "not_applicable" if passed is None else "pass" if passed else "fail",
            "required": passed is not None,
            "limit": limit,
        }
    failed = [name for name, value in checks.items() if value["required"] and value["status"] == "fail"]
    return {
        "schema_version": "foambench.numerical_validity.v2",
        "status": "pass" if not failed else "fail",
        "pass": not failed,
        "checks": checks,
        "failed_checks": failed,
        "candidate_logs": candidate,
        "reference_logs": reference or None,
        "candidate_latest_time": latest,
        "final_field_layout": layout,
        "field_health": health,
        "mesh": mesh,
        "time_scheme": scheme,
        "steady_plateau": plateau,
        "reference_steady_plateau": reference_plateau,
    }
