#!/usr/bin/env python3
"""Build the executable Extended reference contract from an extraction audit."""
from __future__ import annotations

import argparse
import json
import math
from pathlib import Path
from typing import Any


STRICTLY_POSITIVE_SCALARS = {"first_cell_yplus", "rise_velocity", "equivalent_radius_final", "final_component_count"}
NONNEGATIVE_SCALARS = {"spalding_log_rmse", "Cd_rms", "interior_pressure_span"}
STRICTLY_POSITIVE_STRUCTURED = {
    "branchwise_wall_law_metrics", "jet_to_mainstream_mass_flux_ratio",
    "minimum_observed_equivalent_radius", "rise_velocity",
}


def physical_bounds(name: str, *, structured: bool = False) -> dict[str, Any]:
    if name in STRICTLY_POSITIVE_SCALARS or (structured and name in STRICTLY_POSITIVE_STRUCTURED):
        return {"physical_low": 1e-12, "physical_threshold_source": "task_implied_positive_response"}
    if name in NONNEGATIVE_SCALARS:
        return {"physical_low": 0.0, "physical_threshold_source": "definition_implied_nonnegative_response"}
    return {}


def scalar_tolerance(name: str, value: float) -> dict[str, Any]:
    # Component counts are discrete physical topology, not a continuously
    # varying response.  An exact interval prevents a one-component result
    # from being accepted as a two-component result.
    discrete = name == "final_component_count"
    relative = 0.0 if discrete else (0.05 if name in {"Cd", "Cl", "Cm", "Cd_mean"} else 0.10)
    floor = {
        "Cd": 5e-4, "Cl": 1e-3, "Cm": 5e-4, "Cd_mean": 5e-4,
        "Cd_rms": 5e-4, "spalding_log_rmse": 0.05, "first_cell_yplus": 0.05,
        "interior_pressure_span": 1e-6,
    }.get(name, max(abs(value) * 1e-6, 1e-12))
    width = 0.0 if discrete else max(abs(value) * relative, floor)
    return {
        "kind": "steady_scalar",
        "low": value - width,
        "high": value + width,
        "relative_component": relative,
        "absolute_floor": floor,
        "criterion_role": "principal_response",
        "reference_independent": False,
        "threshold_source": "reference_anchored_repeatability_pending",
        "provisional": True,
        **physical_bounds(name),
    }


def structured_tolerance(name: str, value: dict[str, Any]) -> dict[str, Any]:
    kind = value.get("kind")
    if kind in {"time_history", "component_trajectory", "branched_time_histories"}:
        return {"kind": "trajectory", "normalized_rmse_max": 0.10, "normalized_linf_max": 0.25,
                "minimum_time_coverage": 0.90, "normalization_floor": 1e-12,
                "criterion_role": "principal_response_shape", "reference_independent": False,
                "threshold_source": "reference_anchored_trajectory", "provisional": True}
    if kind == "named_profiles":
        return {"kind": "profile", "normalized_l1_max": 0.08, "normalized_linf_max": 0.20,
                "normalization_floor": 1e-12, "criterion_role": "principal_response_shape",
                "reference_independent": False,
                "threshold_source": "reference_anchored_spatial_response_shape", "provisional": True}
    if kind == "profile_feature_locations":
        return {"kind": "event_location", "maximum_cell_offset": 2.0,
                "physical_floor": 1e-12, "criterion_role": "principal_response_shape",
                "reference_independent": False,
                "threshold_source": "reference_anchored_feature_location", "provisional": True}
    if kind in {"component_scalars", "branch_scalars", "scalar_ratio", "window_regression"}:
        return {
            "kind": kind,
            "relative_max": 0.10,
            "absolute_floor": 1e-12,
            "criterion_role": "principal_response",
            "reference_independent": False,
            "threshold_source": "reference_anchored_structured_response",
            "provisional": True,
            **physical_bounds(name, structured=True),
        }
    raise ValueError(f"unsupported reference QoI kind: {kind!r}")


def build_reference(audit: dict[str, Any]) -> dict[str, Any]:
    cases: dict[str, Any] = {}
    for case_id, record in sorted(audit["cases"].items()):
        if record.get("status") != "complete":
            raise ValueError(f"cannot freeze incomplete reference case: {case_id}")
        qois = record.get("qois", {})
        tolerances = {}
        for name, value in qois.items():
            if isinstance(value, bool):
                raise ValueError(f"invalid boolean QoI: {case_id}/{name}")
            if isinstance(value, (int, float)):
                if not math.isfinite(float(value)):
                    raise ValueError(f"non-finite QoI: {case_id}/{name}")
                tolerances[name] = scalar_tolerance(name, float(value))
            elif isinstance(value, dict):
                tolerances[name] = structured_tolerance(name, value)
            else:
                raise ValueError(f"unsupported QoI: {case_id}/{name}")
        cases[case_id] = {
            "case_id": case_id,
            "family": record.get("family"),
            "branch_id": record.get("branch_id"),
            "principal_qoi_group": record.get("branch_id") or record.get("family") or "principal",
            "principal_metrics": list(record.get("required_metrics", [])),
            "metric_roles": {name: "principal" for name in qois},
            "qois": qois,
            "conditional_metrics": list(record.get("conditional_metrics", [])),
            "conditional_qois": dict(record.get("conditional_qois", {})),
            "conditional_status": dict(record.get("conditional_status", {})),
            "diagnostic_qois": dict(record.get("diagnostic_qois", {})),
            "tolerances": tolerances,
            "provenance": {"case_dir": record.get("case_dir"), "evidence": record.get("evidence"),
                           "metric_methods": record.get("metric_methods")},
        }
    return {
        "schema_version": "foambench.reference_qois",
        "design": "foambench.qoi.design",
        "tolerance_status": "joint_physical_admissibility_and_reference_response_provisional",
        "notes": [
            "Principal reference bands test task-response agreement and are explicitly reference-anchored.",
            "Definition-implied physical bounds are evaluated jointly when a sign or positivity rule is unambiguous.",
            "Conditional QoIs remain unavailable rather than silently passing when their declared evidence is absent.",
        ],
        "case_count": len(cases),
        "cases": cases,
    }


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--audit", required=True, type=Path)
    parser.add_argument("--output", required=True, type=Path)
    args = parser.parse_args()
    audit = json.loads(args.audit.read_text(encoding="utf-8"))
    output = build_reference(audit)
    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_text(json.dumps(output, indent=2, sort_keys=True) + "\n", encoding="utf-8")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
