#!/usr/bin/env python3
"""Compare candidate FoamBench QoIs with checked-in reference contracts.

Coverage and numerical agreement are reported separately. Related field
statistics are scored as equal-weight QoI groups; ranges and runtime metrics
remain available as diagnostics but do not determine the group score. A
missing QoI means that the benchmark cannot assess that part of the result; it
is not relabelled as an out-of-tolerance value.
"""
from __future__ import annotations

import argparse
import json
import math
import re
import sys
from datetime import datetime, timezone
from pathlib import Path
from typing import Any


def finite(value: Any) -> float | None:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    result = float(value)
    return result if math.isfinite(result) else None


def scalar_observation(value: Any) -> float | None:
    direct = finite(value)
    if direct is not None:
        return direct
    if isinstance(value, dict) and value.get("kind") in {"scalar_ratio", "window_regression"}:
        return finite(value.get("value"))
    return None


def interpolate(points: list[dict[str, Any]], time: float) -> float | None:
    rows = [(finite(item.get("time")), finite(item.get("value"))) for item in points if isinstance(item, dict)]
    rows = sorted((t, v) for t, v in rows if t is not None and v is not None)
    if not rows or time < rows[0][0] or time > rows[-1][0]:
        return None
    for index, (left_t, left_v) in enumerate(rows):
        if abs(time - left_t) <= 1e-12 * max(1.0, abs(time)):
            return left_v
        if index + 1 < len(rows) and left_t < time < rows[index + 1][0]:
            right_t, right_v = rows[index + 1]
            weight = (time - left_t) / (right_t - left_t)
            return left_v + weight * (right_v - left_v)
    return None


def compare_history(reference: dict[str, Any], candidate: dict[str, Any], tolerance: dict[str, Any]) -> dict[str, Any]:
    reference_points = reference.get("points", [])
    candidate_points = candidate.get("points", [])
    pairs = []
    for point in reference_points if isinstance(reference_points, list) else []:
        time, reference_value = finite(point.get("time")), finite(point.get("value")) if isinstance(point, dict) else (None, None)
        if time is None or reference_value is None:
            continue
        candidate_value = interpolate(candidate_points if isinstance(candidate_points, list) else [], time)
        if candidate_value is not None:
            pairs.append((reference_value, candidate_value))
    required_coverage = finite(tolerance.get("minimum_time_coverage")) or 1.0
    coverage = len(pairs) / len(reference_points) if reference_points else 0.0
    if not pairs:
        return {"status": "missing", "coverage_fraction": coverage}
    floor = finite(tolerance.get("normalization_floor")) or 1e-12
    norm = max(math.sqrt(sum(ref * ref for ref, _ in pairs) / len(pairs)), floor)
    errors = [cand - ref for ref, cand in pairs]
    nrmse = math.sqrt(sum(error * error for error in errors) / len(errors)) / norm
    nlinf = max(abs(error) for error in errors) / norm
    rmse_limit = finite(tolerance.get("normalized_rmse_max"))
    linf_limit = finite(tolerance.get("normalized_linf_max"))
    valid = rmse_limit is not None and linf_limit is not None
    passed = valid and coverage >= required_coverage and nrmse <= rmse_limit and nlinf <= linf_limit
    return {"status": "within_tolerance" if passed else "invalid_contract" if not valid else "out_of_tolerance",
            "coverage_fraction": coverage, "aligned_point_count": len(pairs),
            "normalized_rmse": nrmse, "normalized_linf": nlinf,
            "normalized_rmse_max": rmse_limit, "normalized_linf_max": linf_limit}


def profile_key(profile: dict[str, Any]) -> str:
    """Normalize centerline aliases by the coordinate direction they sample."""
    name = Path(str(profile.get("profile_id", ""))).name.lower()
    stem = Path(name).stem
    if stem in {"centreline_y0", "centerline_y0", "centerliney", "horizontal", "horizontalcenterline", "horizontalcentreline"}:
        return "horizontal.xy"
    if stem in {"centreline_x0", "centerline_x0", "centerlinex", "vertical", "verticalcenterline", "verticalcentreline"}:
        return "vertical.xy"
    return name


def compare_profiles(reference: dict[str, Any], candidate: dict[str, Any], tolerance: dict[str, Any]) -> dict[str, Any]:
    references = {profile_key(item): item for item in reference.get("profiles", []) if isinstance(item, dict)}
    candidates = {profile_key(item): item for item in candidate.get("profiles", []) if isinstance(item, dict)}
    l1_limit, linf_limit = finite(tolerance.get("normalized_l1_max")), finite(tolerance.get("normalized_linf_max"))
    if l1_limit is None or linf_limit is None:
        return {"status": "invalid_contract"}
    fields: list[dict[str, Any]] = []
    expected_fields = sum(max(0, len(item.get("columns", [])) - 1) for item in references.values())
    for key, ref_profile in references.items():
        cand_profile = candidates.get(key)
        if cand_profile is None:
            continue
        ref_columns, cand_columns = ref_profile.get("columns", []), cand_profile.get("columns", [])
        ref_rows, cand_rows = ref_profile.get("rows", []), cand_profile.get("rows", [])
        if len(ref_columns) < 2 or ref_columns[0] not in cand_columns:
            continue
        cand_x = cand_columns.index(ref_columns[0])
        for field in ref_columns[1:]:
            if field not in cand_columns:
                continue
            ref_i, cand_i = ref_columns.index(field), cand_columns.index(field)
            cand_points = [{"time": row[cand_x], "value": row[cand_i]} for row in cand_rows]
            pairs = [(row[ref_i], interpolate(cand_points, row[0])) for row in ref_rows]
            pairs = [(ref, cand) for ref, cand in pairs if finite(ref) is not None and cand is not None]
            if not pairs:
                continue
            declared_floors = tolerance.get("normalization_floors", {})
            field_floor = finite(declared_floors.get(field)) if isinstance(declared_floors, dict) else None
            norm = max(sum(abs(ref) for ref, _ in pairs) / len(pairs), field_floor or finite(tolerance.get("normalization_floor")) or 1e-12)
            errors = [abs(cand - ref) for ref, cand in pairs]
            fields.append({"profile": key, "field": field, "normalized_l1": sum(errors) / len(errors) / norm,
                           "normalized_linf": max(errors) / norm})
    coverage = len(fields) / expected_fields if expected_fields else 0.0
    passed = bool(fields) and coverage == 1.0 and all(item["normalized_l1"] <= l1_limit and item["normalized_linf"] <= linf_limit for item in fields)
    return {"status": "within_tolerance" if passed else "missing" if not fields else "out_of_tolerance",
            "coverage_fraction": coverage, "observed_field_count": len(fields),
            "expected_field_count": expected_fields, "fields": fields,
            "normalized_l1_max": l1_limit, "normalized_linf_max": linf_limit}


def compare_events(reference: dict[str, Any], candidate: dict[str, Any], tolerance: dict[str, Any]) -> dict[str, Any]:
    def groups(value: dict[str, Any]) -> dict[tuple[str, str], list[dict[str, Any]]]:
        result: dict[tuple[str, str], list[dict[str, Any]]] = {}
        for event in value.get("events", []):
            if isinstance(event, dict):
                result.setdefault((profile_key({"profile_id": event.get("profile_id", "")}), str(event.get("field"))), []).append(event)
        return result
    refs, cands = groups(reference), groups(candidate)
    cell_limit = finite(tolerance.get("maximum_cell_offset"))
    if cell_limit is None:
        return {"status": "invalid_contract"}
    offsets = []
    for key, ref_events in refs.items():
        cand_events = cands.get(key, [])
        available = list(cand_events)
        for event in ref_events:
            coordinate = finite(event.get("coordinate"))
            if coordinate is None or not available:
                continue
            match = min(
                available,
                key=lambda item: abs(value - coordinate) if (value := finite(item.get("coordinate"))) is not None else math.inf,
            )
            available.remove(match)
            matched_coordinate = finite(match.get("coordinate"))
            if matched_coordinate is None:
                continue
            cell = max(finite(event.get("local_cell_size")) or 0.0, finite(match.get("local_cell_size")) or 0.0,
                       finite(tolerance.get("physical_floor")) or 1e-12)
            offsets.append(abs(matched_coordinate - coordinate) / cell)
    expected = sum(len(items) for items in refs.values())
    coverage = len(offsets) / expected if expected else 0.0
    passed = expected > 0 and coverage == 1.0 and max(offsets, default=math.inf) <= cell_limit
    return {"status": "within_tolerance" if passed else "missing" if not offsets else "out_of_tolerance",
            "coverage_fraction": coverage, "maximum_cell_offset": max(offsets, default=None), "allowed_cell_offset": cell_limit}


def compare_structured(reference: dict[str, Any], candidate: Any, tolerance: dict[str, Any]) -> dict[str, Any]:
    if not isinstance(candidate, dict) or candidate.get("kind") != reference.get("kind"):
        return {"status": "missing"}
    kind = reference.get("kind")
    if kind == "time_history":
        return compare_history(reference, candidate, tolerance)
    if kind == "branched_time_histories":
        ref_branches, cand_branches = reference.get("branches", {}), candidate.get("branches", {})
        results = {name: compare_history(value, cand_branches.get(name, {}), tolerance)
                   for name, value in ref_branches.items()}
        passed = bool(results) and all(item["status"] == "within_tolerance" for item in results.values())
        return {"status": "within_tolerance" if passed else "out_of_tolerance", "branches": results,
                "coverage_fraction": sum(item.get("coverage_fraction", 0.0) for item in results.values()) / len(results) if results else 0.0}
    if kind == "named_profiles":
        return compare_profiles(reference, candidate, tolerance)
    if kind == "profile_feature_locations":
        return compare_events(reference, candidate, tolerance)
    if kind == "component_trajectory":
        refs = {str(item.get("component_id")): item for item in reference.get("series", [])}
        cands = {str(item.get("component_id")): item for item in candidate.get("series", [])}
        results = {key: compare_history({"points": item.get("points", [])}, {"points": cands.get(key, {}).get("points", [])}, tolerance)
                   for key, item in refs.items()}
        passed = bool(results) and all(item["status"] == "within_tolerance" for item in results.values())
        return {"status": "within_tolerance" if passed else "out_of_tolerance", "components": results}
    if kind == "component_scalars":
        refs = {str(item.get("component_id")): finite(item.get("value")) for item in reference.get("components", [])}
        cands = {str(item.get("component_id")): finite(item.get("value")) for item in candidate.get("components", [])}
        relative, floor = finite(tolerance.get("relative_max")), finite(tolerance.get("absolute_floor")) or 1e-12
        if relative is None:
            return {"status": "invalid_contract"}
        errors = {key: abs(cands[key] - ref) / max(abs(ref), floor) for key, ref in refs.items() if ref is not None and cands.get(key) is not None}
        physical_low, physical_high = finite(tolerance.get("physical_low")), finite(tolerance.get("physical_high"))
        observed = [value for value in cands.values() if value is not None]
        physically_valid = all(
            (physical_low is None or value >= physical_low)
            and (physical_high is None or value <= physical_high)
            for value in observed
        )
        passed = len(errors) == len(refs) and physically_valid and all(error <= relative for error in errors.values())
        return {"status": "within_tolerance" if passed else "missing" if not errors else "out_of_tolerance",
                "relative_errors": errors, "physical_bounds_pass": physically_valid,
                "physical_low": physical_low, "physical_high": physical_high}
    if kind == "branch_scalars":
        ref_branches, cand_branches = reference.get("branches", {}), candidate.get("branches", {})
        relative, floor = finite(tolerance.get("relative_max")), finite(tolerance.get("absolute_floor")) or 1e-12
        if relative is None:
            return {"status": "invalid_contract"}
        errors: dict[str, Any] = {}
        for branch, ref_metrics in ref_branches.items():
            cand_metrics = cand_branches.get(branch, {})
            errors[branch] = {
                name: abs(float(cand_metrics[name]) - float(ref)) / max(abs(float(ref)), floor)
                for name, ref in ref_metrics.items()
                if name in cand_metrics and finite(ref) is not None and finite(cand_metrics[name]) is not None
            }
        complete = set(errors) == set(ref_branches) and all(set(errors[b]) == set(ref_branches[b]) for b in ref_branches)
        physical_low, physical_high = finite(tolerance.get("physical_low")), finite(tolerance.get("physical_high"))
        observed = [value for branch in cand_branches.values() if isinstance(branch, dict) for value in branch.values()
                    if finite(value) is not None]
        physically_valid = all(
            (physical_low is None or float(value) >= physical_low)
            and (physical_high is None or float(value) <= physical_high)
            for value in observed
        )
        passed = complete and physically_valid and all(error <= relative for branch in errors.values() for error in branch.values())
        return {"status": "within_tolerance" if passed else "missing" if not complete else "out_of_tolerance",
                "relative_errors": errors, "relative_max": relative,
                "physical_bounds_pass": physically_valid, "physical_low": physical_low,
                "physical_high": physical_high}
    scalar_ref, scalar_cand = scalar_observation(reference), scalar_observation(candidate)
    if scalar_ref is not None and scalar_cand is not None:
        relative, floor = finite(tolerance.get("relative_max")), finite(tolerance.get("absolute_floor")) or 1e-12
        if relative is None:
            return {"status": "invalid_contract"}
        error = abs(scalar_cand - scalar_ref) / max(abs(scalar_ref), floor)
        physical_low, physical_high = finite(tolerance.get("physical_low")), finite(tolerance.get("physical_high"))
        physically_valid = (
            (physical_low is None or scalar_cand >= physical_low)
            and (physical_high is None or scalar_cand <= physical_high)
        )
        passed = error <= relative and physically_valid
        return {"status": "within_tolerance" if passed else "out_of_tolerance",
                "relative_error": error, "relative_max": relative, "physical_bounds_pass": physically_valid,
                "physical_low": physical_low, "physical_high": physical_high}
    return {"status": "invalid_contract", "reason": f"unsupported structured kind {kind!r}"}


def comparison_quality(result: dict[str, Any]) -> float:
    """Map comparison distance to [0, 1] without changing strict status."""
    status = result.get("status")
    if status == "within_tolerance":
        return 1.0
    if status in {"missing", "invalid_contract"}:
        return 0.0
    distances: list[float] = []
    for key in ("relative_error", "normalized_rmse", "normalized_l1", "maximum_cell_offset"):
        value = finite(result.get(key))
        limit = finite(result.get({
            "relative_error": "relative_max",
            "normalized_rmse": "normalized_rmse_max",
            "normalized_l1": "normalized_l1_max",
            "maximum_cell_offset": "allowed_cell_offset",
        }[key]))
        if value is not None and limit is not None and limit > 0:
            distances.append(value / limit)
    for value in result.get("fields", []) if isinstance(result.get("fields"), list) else []:
        if isinstance(value, dict):
            q = comparison_quality({
                "status": "within_tolerance" if value.get("normalized_l1", math.inf) <= (result.get("normalized_l1_max") or 0.0) else "out_of_tolerance",
                "normalized_l1": value.get("normalized_l1"),
                "normalized_l1_max": result.get("normalized_l1_max"),
            })
            distances.append(1.0 - q)
    for value in result.get("branches", {}).values() if isinstance(result.get("branches"), dict) else []:
        if isinstance(value, dict):
            distances.append(1.0 - comparison_quality(value))
    ratio = sum(distances) / len(distances) if distances else 1.0
    return max(0.0, min(1.0, 1.0 / (1.0 + ratio)))


def load_cases(path: Path) -> dict[str, Any]:
    data = json.loads(path.read_text(encoding="utf-8"))
    cases = data.get("cases") if isinstance(data, dict) else None
    if not isinstance(cases, dict):
        raise ValueError(f"JSON has no cases object: {path}")
    return cases


def write_json(path: Path, value: Any) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = path.with_name(path.name + ".tmp")
    temporary.write_text(json.dumps(value, ensure_ascii=False, indent=2, sort_keys=True) + "\n", encoding="utf-8")
    temporary.replace(path)


STAT_SUFFIX_RE = re.compile(r"_(?:min|max|mean|range)$")
SCORING_POLICY = "grouped_qois"
EXPLICIT_SCORING_POLICY = "explicit_principal_qoi_group"


def case_scoring_policy(reference: dict[str, Any]) -> str:
    return EXPLICIT_SCORING_POLICY if isinstance(reference.get("metric_roles"), dict) else SCORING_POLICY


def metric_role(name: str, explicit_roles: dict[str, Any] | None = None) -> str:
    """Classify metrics without changing the extracted raw values.

    Residual and Courant values remain useful diagnostics, while ``range`` is
    a deterministic derivative of min/max.  All other legacy measurements are
    scored, but related statistics are aggregated as one QoI group below.
    """
    explicit = explicit_roles.get(name) if explicit_roles else None
    if explicit in {"principal", "scored"}:
        return "scored"
    if explicit in {"diagnostic", "redundant"}:
        return explicit
    if "residual" in name or "courant" in name:
        return "diagnostic"
    if name.endswith("_range"):
        return "redundant"
    return "scored"


def metric_group(name: str, principal_group: str | None = None,
                 explicit_roles: dict[str, Any] | None = None) -> str:
    if principal_group and explicit_roles and explicit_roles.get(name) in {"principal", "scored"}:
        return principal_group
    if name in {"center_u", "center_v", "center_w", "center_speed"}:
        return "center_velocity"
    return STAT_SUFFIX_RE.sub("", name)


def comparison_outcome(*, missing: list[str], out_of_tolerance: list[str],
                       invalid_contract: list[str], accepted: bool) -> str:
    if invalid_contract:
        return "invalid_contract"
    if accepted:
        return "pass"
    if missing and out_of_tolerance:
        return "incomplete_and_out_of_tolerance"
    if missing:
        return "incomplete"
    return "out_of_tolerance"


def rollout_status(comparison: dict[str, Any]) -> str:
    """Map a QoI result to a rollout status after execution has passed."""
    return {
        "pass": "scientifically_validated",
        "incomplete": "execution_passed_qoi_incomplete",
        "out_of_tolerance": "execution_passed_qoi_out_of_tolerance",
        "incomplete_and_out_of_tolerance": "execution_passed_qoi_incomplete_and_out_of_tolerance",
        "invalid_contract": "execution_passed_qoi_evaluation_error",
        "error": "execution_passed_qoi_evaluation_error",
    }.get(str(comparison.get("status")), "execution_passed_qoi_evaluation_error")


def compare_case(reference: dict[str, Any], candidate: dict[str, Any], required_fraction: float) -> dict[str, Any]:
    references = reference.get("qois") if isinstance(reference.get("qois"), dict) else {}
    tolerances = reference.get("tolerances") if isinstance(reference.get("tolerances"), dict) else {}
    candidates = candidate.get("qois") if isinstance(candidate.get("qois"), dict) else {}
    explicit_roles = reference.get("metric_roles") if isinstance(reference.get("metric_roles"), dict) else None
    principal_group = reference.get("principal_qoi_group") if isinstance(reference.get("principal_qoi_group"), str) else None
    role_for = lambda name: metric_role(name, explicit_roles)
    metrics: dict[str, Any] = {}
    passed = 0
    out_of_tolerance: list[str] = []
    missing: list[str] = []
    invalid_contract: list[str] = []
    diagnostic_out_of_tolerance: list[str] = []
    diagnostic_missing: list[str] = []
    redundant_metric_count = 0
    groups: dict[str, dict[str, Any]] = {}
    for name, reference_value in sorted(references.items()):
        role = role_for(name)
        group = metric_group(name, principal_group, explicit_roles)
        if role == "redundant":
            redundant_metric_count += 1
            value = finite(candidates.get(name))
            metrics[name] = {
                "status": "available" if value is not None else "missing",
                "role": role,
                "group": group,
                "reference_value": reference_value,
                "candidate_value": value,
            }
            continue
        group_record = groups.setdefault(group, {
            "role": "scored" if role == "scored" else role,
            "metrics": [],
            "passed_metric_count": 0,
            "observed_metric_count": 0,
            "invalid_metric_count": 0,
            "quality_sum": 0.0,
            "coverage_fraction": 1.0,
        })
        group_record["metrics"].append(name)
        tolerance = tolerances.get(name) if isinstance(tolerances.get(name), dict) else {}
        if isinstance(reference_value, dict):
            result = compare_structured(reference_value, candidates.get(name), tolerance)
            result["quality"] = comparison_quality(result)
            status = result.get("status")
            is_missing = status == "missing"
            is_invalid = status == "invalid_contract"
            is_pass = status == "within_tolerance"
            structured_coverage = finite(result.get("coverage_fraction"))
            if structured_coverage is not None:
                group_record["coverage_fraction"] = min(
                    group_record["coverage_fraction"], structured_coverage
                )
            elif is_missing:
                group_record["coverage_fraction"] = 0.0
            if is_missing:
                missing.append(name)
                if role == "diagnostic":
                    diagnostic_missing.append(name)
            elif is_invalid and role == "scored":
                invalid_contract.append(name)
                group_record["invalid_metric_count"] += 1
            else:
                group_record["observed_metric_count"] += int(role == "scored")
                if role == "scored":
                    passed += int(is_pass)
                    group_record["passed_metric_count"] += int(is_pass)
                    group_record["quality_sum"] += float(result["quality"])
                    if not is_pass:
                        out_of_tolerance.append(name)
                elif role == "diagnostic" and not is_pass:
                    diagnostic_out_of_tolerance.append(name)
            metrics[name] = {"role": role, "group": group, "reference_value": reference_value,
                             "candidate_value": candidates.get(name), **result}
            continue
        value = finite(candidates.get(name))
        low, high = finite(tolerance.get("low")), finite(tolerance.get("high"))
        if value is None:
            missing.append(name)
            group_record["coverage_fraction"] = 0.0
            if role == "diagnostic":
                diagnostic_missing.append(name)
            metrics[name] = {
                "status": "missing",
                "role": role,
                "group": group,
                "reference_value": reference_value,
                "quality": 0.0,
            }
            continue
        if low is None or high is None:
            group_record["coverage_fraction"] = 0.0
            if role == "scored":
                invalid_contract.append(name)
                group_record["invalid_metric_count"] += 1
            metrics[name] = {
                "status": "invalid_contract" if role == "scored" else "available_without_tolerance",
                "role": role,
                "group": group,
                "reference_value": reference_value,
                "candidate_value": value,
                "quality": 0.0,
            }
            continue
        physical_low, physical_high = finite(tolerance.get("physical_low")), finite(tolerance.get("physical_high"))
        physical_pass = (
            (physical_low is None or value >= physical_low)
            and (physical_high is None or value <= physical_high)
        )
        is_pass = low <= value <= high and physical_pass
        tolerance_span = max(high - low, 1e-12)
        distance = 0.0 if is_pass else min(abs(value - min(max(value, low), high)) / tolerance_span, 1.0)
        quality = 1.0 if is_pass else max(0.0, 1.0 - distance)
        if role == "scored":
            passed += int(is_pass)
            group_record["observed_metric_count"] += 1
            group_record["passed_metric_count"] += int(is_pass)
            group_record["quality_sum"] += quality
            if not is_pass:
                out_of_tolerance.append(name)
        elif role == "diagnostic" and not is_pass:
            diagnostic_out_of_tolerance.append(name)
        metrics[name] = {
            "status": "within_tolerance" if is_pass else "out_of_tolerance",
            "role": role,
            "group": group,
            "reference_value": reference_value,
            "candidate_value": value,
            "low": low,
            "high": high,
            "absolute_error": abs(value - float(reference_value)),
            "criterion_role": tolerance.get("criterion_role"),
            "threshold_source": tolerance.get("threshold_source"),
            "reference_independent": tolerance.get("reference_independent", False),
            "provisional": tolerance.get("provisional"),
            "physical_bounds_pass": physical_pass,
            "physical_low": physical_low,
            "physical_high": physical_high,
            "physical_threshold_source": tolerance.get("physical_threshold_source"),
            "quality": quality,
        }
    scored_groups = {
        name: record for name, record in groups.items() if record["role"] == "scored"
    }
    scored_metrics = [name for name in references if role_for(name) == "scored"]
    scored_missing = [name for name in missing if role_for(name) == "scored"]
    scored_count = len(scored_metrics)
    extracted_count = sum(record["observed_metric_count"] for record in scored_groups.values())
    evaluated_count = extracted_count
    coverage = extracted_count / scored_count if scored_count else 0.0
    metric_value_pass_fraction = passed / evaluated_count if evaluated_count else None
    metric_joint_pass_fraction = passed / scored_count if scored_count else 0.0
    group_scores: dict[str, dict[str, Any]] = {}
    for group_name, record in sorted(scored_groups.items()):
        member_count = len(record["metrics"])
        group_score = record["quality_sum"] / member_count if member_count else 0.0
        group_coverage = (
            min(record["observed_metric_count"] / member_count, record["coverage_fraction"])
            if member_count else 0.0
        )
        group_scores[group_name] = {
            "score": group_score,
            "coverage_fraction": group_coverage,
            "metric_count": member_count,
            "observed_metric_count": record["observed_metric_count"],
            "passed_metric_count": record["passed_metric_count"],
            "metrics": record["metrics"],
        }
    qoi_pass_ratio = (
        sum(item["score"] for item in group_scores.values()) / len(group_scores)
        if group_scores else 0.0
    )
    qoi_coverage_fraction = (
        sum(item["coverage_fraction"] for item in group_scores.values()) / len(group_scores)
        if group_scores else 0.0
    )
    # Continuous quality is intentionally separate from the strict scientific
    # acceptance bit.  It exposes partial QoI agreement to Evolution without
    # weakening the all-groups physics-grounded contract.
    qoi_quality = qoi_pass_ratio * qoi_coverage_fraction
    physics_grounded_accepted = bool(
        scored_groups
        and not scored_missing
        and not invalid_contract
        and not out_of_tolerance
        and passed == scored_count
        and all(
            item["coverage_fraction"] == 1.0
            for item in group_scores.values()
        )
    )
    threshold_pass = bool(
        scored_groups
        and qoi_coverage_fraction == 1.0
        and qoi_pass_ratio >= required_fraction
    )
    outcome = comparison_outcome(
        missing=scored_missing,
        out_of_tolerance=out_of_tolerance,
        invalid_contract=invalid_contract,
        accepted=physics_grounded_accepted,
    )
    diagnostic_names = [name for name in references if role_for(name) == "diagnostic"]
    diagnostic_observed = [
        name for name in diagnostic_names
        if metrics.get(name, {}).get("status") not in {None, "missing", "invalid_contract"}
    ]
    diagnostic_passed = [
        name for name in diagnostic_names if metrics.get(name, {}).get("status") == "within_tolerance"
    ]
    return {
        "schema_version": "foambench.qoi.case_comparison.v3",
        "scoring_policy": case_scoring_policy(reference),
        "status": outcome,
        "coverage_status": "complete" if scored_count and not scored_missing else "incomplete",
        "value_status": (
            "not_assessed" if not scored_count
            else "within_tolerance" if metric_value_pass_fraction is not None and metric_value_pass_fraction >= required_fraction
            else "out_of_tolerance"
        ),
        "required_metric_count": scored_count,
        "extracted_metric_count": extracted_count,
        "evaluated_metric_count": evaluated_count,
        "passed_metric_count": passed,
        "coverage_fraction": coverage,
        "value_pass_fraction": metric_value_pass_fraction,
        "joint_pass_fraction": metric_joint_pass_fraction,
        "qoi_pass_ratio": qoi_pass_ratio,
        "qoi_quality": qoi_quality,
        "qoi_coverage_fraction": qoi_coverage_fraction,
        "group_count": len(group_scores),
        "group_scores": group_scores,
        "physics_grounded_qoi_pass": physics_grounded_accepted,
        "threshold_pass": threshold_pass,
        "diagnostic_metric_count": sum(len(record["metrics"]) for record in groups.values() if record["role"] == "diagnostic"),
        "diagnostic_observed_metric_count": len(diagnostic_observed),
        "diagnostic_passed_metric_count": len(diagnostic_passed),
        "diagnostic_reference_coverage_fraction": (
            len(diagnostic_observed) / len(diagnostic_names) if diagnostic_names else None
        ),
        "diagnostic_reference_pass_fraction": (
            len(diagnostic_passed) / len(diagnostic_observed) if diagnostic_observed else None
        ),
        "redundant_metric_count": redundant_metric_count,
        # Raw metric fractions remain available above; the canonical case-level
        # quality score is qoi_pass_ratio.
        "pass_fraction": metric_joint_pass_fraction,
        "required_fraction": required_fraction,
        "missing_metrics": missing,
        "scored_missing_metrics": scored_missing,
        "diagnostic_missing_metrics": diagnostic_missing,
        "out_of_tolerance_metrics": out_of_tolerance,
        "diagnostic_out_of_tolerance_metrics": diagnostic_out_of_tolerance,
        "invalid_contract_metrics": invalid_contract,
        "metrics": metrics,
    }


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--reference-qois", required=True, type=Path)
    parser.add_argument("--candidate-qois", required=True, type=Path)
    parser.add_argument("--case-id", action="append")
    parser.add_argument(
        "--required-fraction",
        type=float,
        default=1.0,
        help="Optional observed-value/QoI-ratio threshold; physics_grounded_qoi_pass always requires every scored group.",
    )
    parser.add_argument("--output", type=Path)
    parser.add_argument("--json", action="store_true")
    args = parser.parse_args()
    if not 0 < args.required_fraction <= 1:
        parser.error("--required-fraction must be in (0, 1]")

    references = load_cases(args.reference_qois.resolve(strict=True))
    candidates = load_cases(args.candidate_qois.resolve(strict=True))
    selected = args.case_id or sorted(references)
    unknown = sorted(set(selected) - set(references))
    if unknown:
        raise ValueError("unknown reference case IDs: " + ", ".join(unknown))

    results: dict[str, Any] = {}
    missing_cases: list[str] = []
    for case_id in selected:
        candidate = candidates.get(case_id)
        if not isinstance(candidate, dict):
            missing_cases.append(case_id)
            missing_metrics = sorted(references[case_id].get("qois", {}))
            results[case_id] = {
                "scoring_policy": case_scoring_policy(references[case_id]),
                "status": "missing_candidate_case",
                "coverage_status": "incomplete",
                "value_status": "not_assessed",
                "required_metric_count": len(missing_metrics),
                "extracted_metric_count": 0,
                "evaluated_metric_count": 0,
                "passed_metric_count": 0,
                "coverage_fraction": 0.0,
                "value_pass_fraction": None,
                "joint_pass_fraction": 0.0,
                "qoi_pass_ratio": 0.0,
                "qoi_coverage_fraction": 0.0,
                "group_count": 0,
                "pass_fraction": 0.0,
                "missing_metrics": missing_metrics,
                "out_of_tolerance_metrics": [],
                "invalid_contract_metrics": [],
            }
        else:
            results[case_id] = compare_case(references[case_id], candidate, args.required_fraction)

    family_rows: dict[str, list[dict[str, Any]]] = {}
    for case_id, result in results.items():
        if "pass_fraction" in result:
            reference_family = references.get(case_id, {}).get("family")
            family = reference_family if isinstance(reference_family, str) and reference_family else case_id.split("/", 1)[0]
            family_rows.setdefault(family, []).append(result)
    def summarize(rows: list[dict[str, Any]]) -> dict[str, Any]:
        assessed = [row["value_pass_fraction"] for row in rows if row.get("value_pass_fraction") is not None]
        qoi_ratios = [row["qoi_pass_ratio"] for row in rows if row.get("qoi_pass_ratio") is not None]
        return {
            "case_count": len(rows),
            "passed_case_count": sum(row["status"] == "pass" for row in rows),
            "incomplete_case_count": sum(bool(row.get("missing_metrics")) for row in rows),
            "out_of_tolerance_case_count": sum(bool(row.get("out_of_tolerance_metrics")) for row in rows),
            "macro_coverage_fraction": sum(row["coverage_fraction"] for row in rows) / len(rows),
            "macro_value_pass_fraction": sum(assessed) / len(assessed) if assessed else None,
            "macro_joint_pass_fraction": sum(row["joint_pass_fraction"] for row in rows) / len(rows),
            "macro_qoi_pass_ratio": sum(qoi_ratios) / len(qoi_ratios) if qoi_ratios else 0.0,
            "macro_qoi_coverage_fraction": sum(row.get("qoi_coverage_fraction", 0.0) for row in rows) / len(rows),
        }

    families = {family: summarize(rows) for family, rows in sorted(family_rows.items())}
    passed_cases = sum(result.get("status") == "pass" for result in results.values())
    aggregate = summarize(list(results.values())) if results else {
        "incomplete_case_count": 0,
        "out_of_tolerance_case_count": 0,
        "macro_coverage_fraction": 0.0,
        "macro_value_pass_fraction": None,
        "macro_joint_pass_fraction": 0.0,
        "macro_qoi_pass_ratio": 0.0,
        "macro_qoi_coverage_fraction": 0.0,
    }
    policies = {result.get("scoring_policy", SCORING_POLICY) for result in results.values()}
    report = {
        "schema_version": "foambench.qoi.comparison.v3",
        "scoring_policy": policies.pop() if len(policies) == 1 else "mixed",
        "generated_at": datetime.now(timezone.utc).isoformat(),
        "status": "pass" if passed_cases == len(selected) and not missing_cases else "fail",
        "case_count": len(selected),
        "passed_case_count": passed_cases,
        "case_pass_fraction": passed_cases / len(selected) if selected else 0.0,
        "incomplete_case_count": aggregate["incomplete_case_count"],
        "out_of_tolerance_case_count": aggregate["out_of_tolerance_case_count"],
        "macro_coverage_fraction": aggregate["macro_coverage_fraction"],
        "macro_value_pass_fraction": aggregate["macro_value_pass_fraction"],
        "macro_joint_pass_fraction": aggregate["macro_joint_pass_fraction"],
        "macro_qoi_pass_ratio": aggregate["macro_qoi_pass_ratio"],
        "macro_qoi_coverage_fraction": aggregate["macro_qoi_coverage_fraction"],
        "missing_cases": missing_cases,
        "families": families,
        "cases": results,
    }
    if args.output:
        write_json(args.output.resolve(), report)
    if args.json or not args.output:
        print(json.dumps(report, ensure_ascii=False, indent=2, sort_keys=True))
    else:
        print(
            f"comparison: {args.output.resolve()} "
            f"(physics_grounded={passed_cases}/{len(selected)}, "
            f"qoi_pass_ratio={report['macro_qoi_pass_ratio']:.4f})"
        )
    return 0 if report["status"] == "pass" else 1


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except (OSError, ValueError, json.JSONDecodeError) as exc:
        print(f"compare_foambench_qois.py: error: {exc}", file=sys.stderr)
        raise SystemExit(2)
