#!/usr/bin/env python3
"""Deterministic QoI recovery for already-finished Extended FoamBench runs.

This module deliberately has no solver or OpenFOAM command dependency.  It
reads only the retained case files named by an existing campaign artifact and
returns a new candidate document in memory.  The command-line driver writes
the audit products to a separate directory; neither the frozen run nor its
original QoI document is modified.
"""
from __future__ import annotations

import copy
import gzip
import hashlib
import json
import math
import re
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Iterable

from .comparison import compare_case
from .extbench import (
    extract_contract_case,
    evidence_path,
    field_dimensions,
    numeric_time_dirs,
    profile_event_locations,
    read_scalar_field_allow_uniform,
    read_vector_field_allow_uniform,
    structured_qoi_errors,
)
from .foam_arrays import foam_path, read_label_list, read_scalar_field, read_vector_list


RECOVERY_VERSION = "foambench.frozen_qoi_recovery.v1"


@dataclass
class RecoveryEvidence:
    """Values and audit information produced by one recovery branch."""

    values: dict[str, Any] = field(default_factory=dict)
    evidence: dict[str, list[str]] = field(default_factory=dict)
    methods: dict[str, str] = field(default_factory=dict)
    source_times: list[float] = field(default_factory=list)
    preflight: dict[str, Any] = field(default_factory=dict)
    reasons: list[str] = field(default_factory=list)


def sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        for block in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(block)
    return digest.hexdigest()


def _raw_bytes(path: Path) -> bytes:
    return gzip.decompress(path.read_bytes()) if path.suffix == ".gz" else path.read_bytes()


def _text(path: Path) -> str:
    return _raw_bytes(path).decode("utf-8", errors="ignore")


def _named_block(text: str, name: str, start: int = 0) -> str | None:
    match = re.search(r"(?m)^\s*" + re.escape(name) + r"\s*\{", text[start:])
    if match is None:
        return None
    left = start + match.end()
    depth, index = 1, left
    while index < len(text) and depth:
        char = text[index]
        if char == "{":
            depth += 1
        elif char == "}":
            depth -= 1
        index += 1
    return text[left : index - 1] if depth == 0 else None


def _boundary_block(case: Path, patch: str) -> str | None:
    path = foam_path(case / "constant/polyMesh", "boundary")
    if path is None:
        return None
    text = _text(path)
    anchor = text.find("object      boundary")
    return _named_block(text, patch, max(anchor, 0))


def _boundary_specs(case: Path) -> dict[str, dict[str, Any]]:
    path = foam_path(case / "constant/polyMesh", "boundary")
    if path is None:
        return {}
    text = _text(path)
    anchor = max(text.find("object      boundary"), 0)
    result: dict[str, dict[str, Any]] = {}
    names = re.finditer(r"(?m)^\s*([A-Za-z_][A-Za-z0-9_]*)\s*\{", text[anchor:])
    for match in names:
        name = match.group(1)
        block = _named_block(text, name, anchor + match.start())
        if block is None:
            continue
        start_match = re.search(r"\bstartFace\s+([0-9]+)\s*;", block)
        count_match = re.search(r"\bnFaces\s+([0-9]+)\s*;", block)
        if start_match and count_match:
            result[name] = {
                "start_face": int(start_match.group(1)),
                "n_faces": int(count_match.group(1)),
                "type": (re.search(r"\btype\s+([^;\s]+)\s*;", block) or [None, ""])[1],
            }
    return result


def _face_list(case: Path) -> list[list[int]]:
    path = foam_path(case / "constant/polyMesh", "faces")
    if path is None:
        return []
    text = _text(path)
    marker = re.search(r"\bobject\s+faces\s*;.*?\n\s*[0-9]+\s*\(\s*\n", text, re.S)
    if marker is None:
        return []
    body = text[marker.end() :]
    return [
        [int(value) for value in match.group(1).split()]
        for match in re.finditer(r"[0-9]+\(\s*([0-9\s]+)\)", body)
    ]


def _polygon_area(points: list[tuple[float, float, float]], indices: list[int]) -> float:
    if len(indices) < 3:
        return 0.0
    origin = points[indices[0]]
    area = 0.0
    for left, right in zip(indices[1:-1], indices[2:]):
        a = tuple(points[left][axis] - origin[axis] for axis in range(3))
        b = tuple(points[right][axis] - origin[axis] for axis in range(3))
        cross = (
            a[1] * b[2] - a[2] * b[1],
            a[2] * b[0] - a[0] * b[2],
            a[0] * b[1] - a[1] * b[0],
        )
        area += 0.5 * math.sqrt(sum(value * value for value in cross))
    return area


def _patch_geometry(case: Path, patch: str) -> tuple[list[float], list[int]]:
    specs = _boundary_specs(case)
    spec = specs.get(patch)
    mesh = case / "constant/polyMesh"
    points_path = foam_path(mesh, "points")
    owner_path = foam_path(mesh, "owner")
    if spec is None or points_path is None or owner_path is None:
        return [], []
    faces = _face_list(case)
    points = read_vector_list(points_path)
    owners = read_label_list(owner_path)
    start, count = spec["start_face"], spec["n_faces"]
    if start + count > len(faces) or start + count > len(owners):
        return [], []
    areas = [_polygon_area(points, faces[index]) for index in range(start, start + count)]
    return areas, owners[start : start + count]


def _scalar_boundary_values(path: Path, patch: str) -> list[float] | None:
    """Read one scalar patch's ``value`` entry without trusting field names."""
    text = _text(path)
    anchor = text.find("boundaryField")
    block = _named_block(text, patch, max(anchor, 0))
    if block is None:
        return None
    uniform = re.search(r"\bvalue\s+uniform\s+([-+0-9.eE]+)\s*;", block)
    if uniform:
        spec = _boundary_specs(path.parents[2] if len(path.parents) > 2 else path.parent)
        count = spec.get(patch, {}).get("n_faces", 1)
        return [float(uniform.group(1))] * int(count or 1)
    listed = re.search(
        r"\bvalue\s+nonuniform\s+(?:List<)?scalar>?\s+([0-9]+)\s*\((.*?)\)\s*;",
        block,
        re.S,
    )
    if listed is None:
        return None
    count = int(listed.group(1))
    values = [float(item) for item in re.findall(r"[-+]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][-+]?\d+)?", listed.group(2))]
    return values[:count] if len(values) >= count else None


def _field_boundary_scalar(path: Path, patch: str, face_count: int) -> list[float] | None:
    """Boundary scalar reader with an explicit face count from the mesh."""
    text = _text(path)
    anchor = text.find("boundaryField")
    block = _named_block(text, patch, max(anchor, 0))
    if block is None:
        return None
    uniform = re.search(r"\bvalue\s+uniform\s+([-+0-9.eE]+)\s*;", block)
    if uniform:
        return [float(uniform.group(1))] * face_count
    listed = re.search(
        r"\bvalue\s+nonuniform\s+(?:List<)?scalar>?\s+([0-9]+)\s*\((.*?)\)\s*;",
        block,
        re.S,
    )
    if listed is None:
        return None
    count = int(listed.group(1))
    values = [float(item) for item in re.findall(r"[-+]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][-+]?\d+)?", listed.group(2))]
    return values[:count] if len(values) >= count else None


def _patch_sum_history(case: Path, field: str, patch: str, targets: Iterable[float]) -> tuple[list[dict[str, float]], list[str], list[float], str | None]:
    specs = _boundary_specs(case)
    face_count = int(specs.get(patch, {}).get("n_faces", 0))
    if face_count <= 0:
        return [], [], [], "patch is absent from boundary contract"
    target_values = sorted({float(value) for value in targets})
    dirs = numeric_time_dirs(case)
    points: list[dict[str, float]] = []
    evidence: list[str] = []
    source_times: list[float] = []
    for target in target_values:
        nearest = min(dirs, key=lambda item: abs(item[0] - target), default=None)
        if nearest is None or abs(nearest[0] - target) > 1e-8 * max(1.0, abs(target)):
            continue
        actual_time, directory = nearest
        path = foam_path(directory, field)
        if path is None:
            continue
        values = _field_boundary_scalar(path, patch, face_count)
        if not values or any(not math.isfinite(value) for value in values):
            continue
        points.append({"time": actual_time, "value": float(sum(values))})
        evidence.append(evidence_path(case, path))
        source_times.append(actual_time)
    return points, sorted(set(evidence)), sorted(set(source_times)), None


def _patch_average_history(case: Path, field: str, patch: str, targets: Iterable[float]) -> tuple[list[dict[str, float]], list[str], list[float], str | None]:
    areas, owners = _patch_geometry(case, patch)
    if not areas or not owners or sum(areas) <= 0:
        return [], [], [], "patch geometry could not be reconstructed"
    target_values = sorted({float(value) for value in targets})
    dirs = numeric_time_dirs(case)
    points: list[dict[str, float]] = []
    evidence: list[str] = []
    source_times: list[float] = []
    for target in target_values:
        nearest = min(dirs, key=lambda item: abs(item[0] - target), default=None)
        if nearest is None or abs(nearest[0] - target) > 1e-8 * max(1.0, abs(target)):
            continue
        actual_time, directory = nearest
        path = foam_path(directory, field)
        if path is None:
            continue
        try:
            values = read_scalar_field_allow_uniform(path, max(owners) + 1)
        except (OSError, ValueError, RuntimeError):
            continue
        if len(values) <= max(owners):
            continue
        total_area = sum(areas)
        average = sum(area * values[owner] for area, owner in zip(areas, owners)) / total_area
        if not math.isfinite(average):
            continue
        points.append({"time": actual_time, "value": float(average)})
        evidence.append(evidence_path(case, path))
        source_times.append(actual_time)
    return points, sorted(set(evidence)), sorted(set(source_times)), None


def _reference_times(reference: dict[str, Any], metric_names: Iterable[str]) -> list[float]:
    times: set[float] = set()
    for metric in metric_names:
        value = reference.get("qois", {}).get(metric)
        if not isinstance(value, dict):
            continue
        if value.get("kind") == "time_history":
            for point in value.get("points", []):
                if isinstance(point, dict) and isinstance(point.get("time"), (int, float)):
                    times.add(float(point["time"]))
        elif value.get("kind") == "branched_time_histories":
            for branch in value.get("branches", {}).values():
                if isinstance(branch, dict):
                    for point in branch.get("points", []):
                        if isinstance(point, dict) and isinstance(point.get("time"), (int, float)):
                            times.add(float(point["time"]))
    return sorted(times)


def _history(quantity: str, points: list[dict[str, float]], dimensions: str | None = None) -> dict[str, Any]:
    value: dict[str, Any] = {"kind": "time_history", "quantity": quantity, "points": sorted(points, key=lambda item: item["time"])}
    if dimensions:
        value["field_dimensions"] = dimensions
    return value


def recover_ercofta(case: Path, reference: dict[str, Any], variant: str) -> RecoveryEvidence:
    result = RecoveryEvidence()
    reference_times = _reference_times(reference, ("mass_flow_rate", "pressure_rise"))
    available_times = [time for time, _ in numeric_time_dirs(case)]
    expected_latest = max(reference_times, default=None)
    observed_latest = max(available_times, default=None)
    result.preflight.update({
        "reference_latest_time": expected_latest,
        "retained_latest_time": observed_latest,
        "time_semantics": "numeric_directory_name_exact_match",
    })
    if variant != "1" and expected_latest is not None and (observed_latest is None or observed_latest < expected_latest - 1e-10 * max(1.0, expected_latest)):
        result.reasons.append(
            f"retained result ends at {observed_latest!r}, before reference time {expected_latest!r}; no time rescaling is permitted"
        )
        result.preflight["status"] = "fail"
        return result
    mass_points, mass_refs, mass_times, mass_error = _patch_sum_history(case, "phi", "inlet", reference_times)
    pressure_points_in, pressure_refs_in, pressure_times_in, pressure_error_in = _patch_average_history(case, "p", "inlet", reference_times)
    pressure_points_out, pressure_refs_out, pressure_times_out, pressure_error_out = _patch_average_history(case, "p", "outlet", reference_times)
    result.preflight.update({
        "status": "pass" if mass_points or pressure_points_in else "fail",
        "mass_point_count": len(mass_points),
        "pressure_inlet_point_count": len(pressure_points_in),
        "pressure_outlet_point_count": len(pressure_points_out),
    })
    if mass_points:
        result.values["mass_flow_rate"] = _history("explicit_mass_flow", mass_points, field_dimensions(case, "phi"))
        result.evidence["mass_flow_rate"] = mass_refs
        result.methods["mass_flow_rate"] = "retained_phi_boundary_sum.v1"
        result.source_times.extend(mass_times)
    if pressure_points_in and pressure_points_out:
        inlet = {round(point["time"], 12): point["value"] for point in pressure_points_in}
        outlet = {round(point["time"], 12): point["value"] for point in pressure_points_out}
        points = [{"time": time, "value": outlet[time] - inlet[time]} for time in sorted(set(inlet) & set(outlet))]
        if points:
            result.values["pressure_rise"] = {
                "kind": "time_history",
                "quantity": "pressure_rise",
                "definition": "outlet_minus_inlet_patch_owner_cell_area_average",
                "source_patches": {"inlet": "inlet", "outlet": "outlet"},
                "points": points,
            }
            result.evidence["pressure_rise"] = sorted(set(pressure_refs_in + pressure_refs_out))
            result.methods["pressure_rise"] = "retained_p_owner_cell_patch_area_average.v1"
            result.source_times.extend(pressure_times_in + pressure_times_out)
    for error in (mass_error, pressure_error_in, pressure_error_out):
        if error:
            result.reasons.append(error)
    if expected_latest is not None and not mass_points and not pressure_points_in:
        result.reasons.append(
            "no retained time directory matches the reference time grid; time units or scale are not inferred"
        )
    result.source_times = sorted(set(result.source_times))
    return result


def _case_branch_dirs(case: Path) -> dict[str, Path]:
    parent = case.parent
    result = {"pBack_101325": case}
    for path in parent.glob("case_pBack_*"):
        match = re.fullmatch(r"case_pBack_([0-9]+)", path.name)
        if match and path.is_dir():
            result[f"pBack_{match.group(1)}"] = path
    return result


def recover_nozzle(case: Path, reference: dict[str, Any], adapter: str, variant: str) -> RecoveryEvidence:
    result = RecoveryEvidence()
    reference_value = reference.get("qois", {}).get("mass_flow_rate", {})
    if variant == "4" and adapter == "easyfoam" and reference_value.get("kind") == "branched_time_histories":
        branches: dict[str, Any] = {}
        evidence: list[str] = []
        sources: dict[str, float] = {}
        for branch, history in reference_value.get("branches", {}).items():
            branch_case = _case_branch_dirs(case).get(branch)
            points = history.get("points", []) if isinstance(history, dict) else []
            target = [point.get("time") for point in points if isinstance(point, dict) and isinstance(point.get("time"), (int, float))]
            if branch_case is None or not target:
                result.reasons.append(f"missing retained branch directory or target time for {branch}")
                continue
            branch_points, refs, times, error = _patch_sum_history(branch_case, "phi", "inlet", target)
            if branch_points:
                branches[branch] = _history("explicit_mass_flow", branch_points, field_dimensions(branch_case, "phi"))
                # ``evidence_path`` is relative to each branch case.  Add the
                # sibling directory explicitly so three otherwise identical
                # ``0.005/phi`` paths cannot be confused in the manifest.
                if branch_case != case:
                    evidence.extend(f"../{branch_case.name}/{ref}" for ref in refs)
                else:
                    evidence.extend(refs)
                if times:
                    sources[branch] = max(times)
            elif error:
                result.reasons.append(f"{branch}: {error}")
        if branches:
            result.values["mass_flow_rate"] = {
                "kind": "branched_time_histories",
                "quantity": "explicit_mass_flow",
                "field_dimensions": field_dimensions(case, "phi"),
                "branches": branches,
            }
            result.evidence["mass_flow_rate"] = sorted(set(evidence))
            result.methods["mass_flow_rate"] = "retained_branch_phi_boundary_sum.v1"
            result.preflight.update({"status": "pass", "branches": sorted(branches), "source_times": sources})
            result.source_times.extend(sources.values())
        else:
            result.preflight["status"] = "fail"
        return result
    if variant == "2" and adapter == "foamagent" and reference_value.get("kind") == "time_history":
        targets = [point.get("time") for point in reference_value.get("points", []) if isinstance(point, dict) and isinstance(point.get("time"), (int, float))]
        points, refs, times, error = _patch_sum_history(case, "phi", "inlet", targets)
        if points:
            result.values["mass_flow_rate"] = _history("explicit_mass_flow", points, field_dimensions(case, "phi"))
            result.evidence["mass_flow_rate"] = refs
            result.methods["mass_flow_rate"] = "retained_phi_boundary_sum.v1"
            result.source_times.extend(times)
            result.preflight.update({"status": "pass", "point_count": len(points), "source_times": times})
        else:
            result.preflight["status"] = "fail"
            if error:
                result.reasons.append(error)
        return result
    result.preflight["status"] = "not_applicable"
    return result


def _final_fields(case: Path) -> tuple[float, Path] | None:
    for time, directory in reversed(numeric_time_dirs(case)):
        if all(foam_path(directory, name) is not None for name in ("C", "U", "rho", "p", "T")):
            return time, directory
    return None


def recover_riemann(case: Path) -> RecoveryEvidence:
    result = RecoveryEvidence()
    final = _final_fields(case)
    if final is None:
        result.preflight = {"status": "fail", "reason": "final C/U/rho/p/T fields are not all retained"}
        return result
    time, directory = final
    try:
        centres = read_vector_list(foam_path(directory, "C"))  # type: ignore[arg-type]
        velocity = read_vector_field_allow_uniform(foam_path(directory, "U"), len(centres))  # type: ignore[arg-type]
        rho = read_scalar_field_allow_uniform(foam_path(directory, "rho"), len(centres))  # type: ignore[arg-type]
        pressure = read_scalar_field_allow_uniform(foam_path(directory, "p"), len(centres))  # type: ignore[arg-type]
        temperature = read_scalar_field_allow_uniform(foam_path(directory, "T"), len(centres))  # type: ignore[arg-type]
    except (OSError, ValueError, RuntimeError) as exc:
        result.preflight = {"status": "fail", "reason": f"field decoding failed: {exc}"}
        return result
    if not all(len(values) == len(centres) for values in (velocity, rho, pressure, temperature)):
        result.preflight = {"status": "fail", "reason": "final fields have inconsistent cell counts"}
        return result
    x_target = min((point[0] for point in centres), key=lambda value: abs(value))
    y_target = min((point[1] for point in centres), key=lambda value: abs(value))
    horizontal_indices = [index for index, point in enumerate(centres) if abs(point[1] - y_target) <= 1e-10 * max(1.0, abs(y_target))]
    vertical_indices = [index for index, point in enumerate(centres) if abs(point[0] - x_target) <= 1e-10 * max(1.0, abs(x_target))]
    horizontal_indices.sort(key=lambda index: centres[index][0])
    vertical_indices.sort(key=lambda index: centres[index][1])
    columns_h = ["x", "rho", "U_x", "U_y", "U_z", "p", "T"]
    columns_v = ["y", "rho", "U_x", "U_y", "U_z", "p", "T"]
    rows_h = [[centres[i][0], rho[i], *velocity[i], pressure[i], temperature[i]] for i in horizontal_indices]
    rows_v = [[centres[i][1], rho[i], *velocity[i], pressure[i], temperature[i]] for i in vertical_indices]
    if len(rows_h) < 5 or len(rows_v) < 5:
        result.preflight = {"status": "fail", "reason": "centerline preflight retained fewer than five cells", "horizontal_count": len(rows_h), "vertical_count": len(rows_v)}
        return result
    root = evidence_path(case, directory / "C")
    refs = sorted({root, evidence_path(case, directory / "U"), evidence_path(case, directory / "rho"), evidence_path(case, directory / "p"), evidence_path(case, directory / "T")})
    profiles = {
        "kind": "named_profiles",
        "profiles": [
            {"profile_id": f"recovery/{time:g}/horizontal.xy", "columns": columns_h, "rows": rows_h},
            {"profile_id": f"recovery/{time:g}/vertical.xy", "columns": columns_v, "rows": rows_v},
        ],
    }
    result.values["centerline_profiles"] = profiles
    result.values["event_locations"] = profile_event_locations(profiles)
    result.evidence["centerline_profiles"] = refs
    result.evidence["event_locations"] = refs
    result.methods["centerline_profiles"] = "retained_final_cell_centerline_sampling.v1"
    result.methods["event_locations"] = "retained_final_cell_centerline_sampling_gradient_peaks.v1"
    result.source_times = [time]
    result.preflight = {
        "status": "pass",
        "source_time": time,
        "horizontal_cell_count": len(rows_h),
        "vertical_cell_count": len(rows_v),
        "selected_coordinates": {"x": x_target, "y": y_target},
    }
    if result.values["event_locations"] is None:
        result.values.pop("event_locations", None)
        result.evidence.pop("event_locations", None)
        result.methods.pop("event_locations", None)
        result.reasons.append("centerline profiles were available but no local pressure/rho gradient event was detected")
    return result


def _nu_value(case: Path) -> tuple[float | None, str | None]:
    for path in (case / "constant/physicalProperties", case / "constant/transportProperties", case / "constant/thermophysicalProperties"):
        if not path.is_file():
            continue
        match = re.search(r"(?m)^\s*nu\s+(?:\[[^]]+\]\s*)?([-+0-9.eE]+)\s*;", _text(path))
        if match:
            return float(match.group(1)), evidence_path(case, path)
    return None, None


def _vector_boundary_uniform(path: Path, patch: str) -> tuple[float, float, float] | None:
    text = _text(path)
    anchor = text.find("boundaryField")
    block = _named_block(text, patch, max(anchor, 0))
    if block is None:
        return None
    match = re.search(r"\bvalue\s+uniform\s*\(\s*([-+0-9.eE]+)\s+([-+0-9.eE]+)\s+([-+0-9.eE]+)\s*\)\s*;", block)
    return tuple(float(match.group(index)) for index in range(1, 4)) if match else None


def _first_cell_distance(case: Path) -> tuple[float | None, str | None]:
    candidates = sorted(case.glob("postProcessing/wallLawSets/*/yLine.csv"))
    for path in reversed(candidates):
        rows = []
        try:
            for line in path.read_text(encoding="utf-8", errors="ignore").splitlines()[1:]:
                parts = [float(item) for item in line.split(",")]
                if len(parts) >= 2:
                    rows.append(abs(parts[1]))
        except (OSError, ValueError):
            continue
        positive = [value for value in rows if value > 0 and math.isfinite(value)]
        if positive:
            return min(positive), evidence_path(case, path)
    return None, None


def recover_yplus(case: Path) -> RecoveryEvidence:
    result = RecoveryEvidence()
    final = next(((time, directory) for time, directory in reversed(numeric_time_dirs(case)) if foam_path(directory, "wallShearStress")), None)
    nu, nu_ref = _nu_value(case)
    distance, distance_ref = _first_cell_distance(case)
    if final is None or nu is None or distance is None:
        result.preflight = {"status": "fail", "final_wall_shear": bool(final), "nu": nu, "first_cell_distance": distance}
        result.reasons.append("wall shear, kinematic viscosity, or first-cell distance is absent")
        return result
    time, directory = final
    wall_patches = [name for name, spec in _boundary_specs(case).items() if str(spec.get("type")) == "wall"]
    values: list[float] = []
    shear_path = foam_path(directory, "wallShearStress")
    for patch in wall_patches:
        vector = _vector_boundary_uniform(shear_path, patch) if shear_path else None
        if vector is not None:
            values.append(math.sqrt(sum(component * component for component in vector)))
    if not values:
        result.preflight = {"status": "fail", "reason": "wallShearStress has no parseable wall patch value"}
        return result
    tau = statistics_mean(values)
    yplus = math.sqrt(max(tau, 0.0)) * distance / nu
    if not math.isfinite(yplus):
        result.preflight = {"status": "fail", "reason": "derived y+ is non-finite"}
        return result
    refs = [evidence_path(case, shear_path)] if shear_path else []
    refs.extend(item for item in (nu_ref, distance_ref) if item)
    result.values["first_cell_yplus"] = float(yplus)
    result.evidence["first_cell_yplus"] = sorted(set(refs))
    result.methods["first_cell_yplus"] = "retained_wall_shear_first_cell_distance.v1"
    result.source_times = [time]
    result.preflight = {"status": "pass", "source_time": time, "wall_patch_count": len(values), "tau_magnitude": tau, "nu": nu, "first_cell_distance": distance}
    result.reasons.append("derived endpoint is an auditable wall-shear estimate, not a substituted Spalding profile")
    return result


def statistics_mean(values: list[float]) -> float:
    return sum(values) / len(values) if values else math.nan


def _merge_candidate(candidate: dict[str, Any], recovery: RecoveryEvidence) -> dict[str, Any]:
    result = copy.deepcopy(candidate)
    qois = result.setdefault("qois", {})
    evidence = result.setdefault("evidence", {})
    methods = result.setdefault("metric_methods", {})
    resolver = result.setdefault("resolver_report", {})
    for metric, value in recovery.values.items():
        qois[metric] = value
        evidence[metric] = sorted(set(recovery.evidence.get(metric, [])))
        methods[metric] = recovery.methods.get(metric, "frozen_recovery.v1")
        resolver[metric] = {
            "status": "selected",
            "selected_evidence": evidence[metric],
            "method": methods[metric],
            "physical_validation": "metric_extractor_contract.v1",
        }
    required = list(result.get("required_metrics", []))
    missing = sorted(set(required) - set(qois))
    result["missing_metrics"] = missing
    result["status"] = "complete" if not missing and not result.get("extraction_errors") else "incomplete"
    health = result.setdefault("health", {})
    checks = health.setdefault("checks", {})
    checks["principal_qoi_complete"] = not missing
    checks["principal_extraction_error_free"] = not result.get("extraction_errors")
    validation_errors = [
        error for name, value in qois.items() if name in required for error in structured_qoi_errors(name, value)
    ]
    checks["structured_qoi_valid"] = not validation_errors
    health["status"] = "pass" if not missing and not validation_errors and not result.get("extraction_errors") else "incomplete"
    health["validation_errors"] = validation_errors + list(result.get("extraction_errors", []))
    return result


def recover_case(
    case_id: str,
    case: Path,
    reference: dict[str, Any],
    *,
    adapter: str,
    design: dict[str, Any],
) -> dict[str, Any]:
    """Re-extract and, where justified, recover one selected incomplete case."""
    original = extract_contract_case(case, case_id, design)
    original_comparison = compare_case(reference, original, 1.0)
    family, variant = case_id.split("/", 1)
    recovery = RecoveryEvidence(preflight={"status": "not_applicable"})
    if family == "ERCOFTA_pump":
        recovery = recover_ercofta(case, reference, variant)
    elif family == "nozzleCDV":
        recovery = recover_nozzle(case, reference, adapter, variant)
    elif family == "riemann2D":
        recovery = recover_riemann(case)
    elif family == "yPlusVerification" and variant == "1" and adapter == "easyfoam":
        recovery = recover_yplus(case)
    elif family == "supersonicCrossJet" and variant == "1":
        recovery.reasons.append("declared interior pressure window contains no valid retained cell; global extrema are not an allowed proxy")
        recovery.preflight = {"status": "fail", "check": "declared_internal_window_nonempty", "observed_cell_count": 0}
    merged = _merge_candidate(original, recovery)
    comparison = compare_case(reference, merged, 1.0)
    if "incomplete" in str(comparison.get("status")):
        recovery_status = "irrecoverable_incomplete"
    elif comparison.get("status") == "out_of_tolerance":
        recovery_status = "recovered_out_of_tolerance"
    elif comparison.get("status") == "pass":
        recovery_status = "recovered_complete"
    else:
        recovery_status = "recovery_evaluation_error"
    return {
        "case_id": case_id,
        "family": family,
        "variant": variant,
        "case_dir": str(case.resolve()),
        "original": {
            "reextract_status": original_comparison.get("status"),
            "reextract_missing_metrics": original_comparison.get("missing_metrics", []),
            "reextract_out_of_tolerance_metrics": original_comparison.get("out_of_tolerance_metrics", []),
            "reextract_candidate_missing_metrics": original.get("missing_metrics", []),
        },
        "recovery": {
            "status": recovery_status,
            "version": RECOVERY_VERSION,
            "methods": recovery.methods,
            "source_evidence": recovery.evidence,
            "source_times": recovery.source_times,
            "preflight": recovery.preflight,
            "reasons": recovery.reasons,
        },
        "candidate": merged,
        "comparison": comparison,
    }


def recovery_score_record(source: dict[str, Any], recovered: dict[str, Any]) -> dict[str, Any]:
    """Build a compact campaign-compatible record without rerunning checks."""
    original = source
    comparison = recovered["comparison"]
    execution = copy.deepcopy(original.get("execution", {}))
    numerical = copy.deepcopy(original.get("numerical", {}))
    execution_pass = execution.get("status") == "pass"
    numerical_pass = numerical.get("status") == "pass" or bool(numerical.get("pass"))
    qoi_pass = bool(comparison.get("physics_grounded_qoi_pass"))
    failure_categories: list[str] = []
    if not execution_pass:
        failure_categories.append("execution_failure")
    elif "incomplete" in str(comparison.get("status", "")):
        failure_categories.append("qoi_incomplete")
    elif comparison.get("status") == "out_of_tolerance":
        failure_categories.append("qoi_out_of_tolerance")
    return {
        "schema_version": "foambench.frozen_case_recovery.v1",
        "case_id": recovered["case_id"],
        "dataset": original.get("dataset", "extended"),
        "family": recovered["family"],
        "variant": recovered["variant"],
        "replicate": original.get("replicate", 1),
        "artifact": {
            "case_dir": recovered["case_dir"],
            "rollout_dir": original.get("artifact", {}).get("rollout_dir"),
            "workspace_dir": original.get("artifact", {}).get("workspace_dir"),
        },
        "execution": execution,
        "numerical": numerical,
        "qoi": {
            "status": "pass" if qoi_pass else comparison.get("status", "evaluation_error"),
            "physics_grounded_qoi_pass": qoi_pass,
            "effective_pass_ratio": float(comparison.get("qoi_pass_ratio", 0.0) or 0.0),
            "candidate": recovered["candidate"],
            "comparison": comparison,
        },
        "scores": {
            "execution_pass": execution_pass,
            "numerical_pass": numerical_pass,
            "physics_grounded_qoi_pass": qoi_pass,
            "end_to_end_pass": execution_pass and numerical_pass and qoi_pass,
        },
        "failure_categories": failure_categories,
        "recovery": recovered["recovery"],
    }


def document_checksum(path: Path) -> dict[str, Any]:
    return {"path": str(path.resolve()), "sha256": sha256_file(path), "size_bytes": path.stat().st_size}
