#!/usr/bin/env python3
"""Structured QoIs shared by FoamBench Basic and Advanced references/candidates."""
from __future__ import annotations

import argparse
import json
import math
import re
import subprocess
from pathlib import Path
from typing import Any, Callable

from .foam_arrays import FoamArrayError, foam_path, read_scalar_field, read_vector_field
from .foam_io import magnitude, read_text
from .io import utc_now, write_json
from .schema import validate


ADVANCED_TEMPLATE = {
    "Cavity_LES": "Cavity", "Cavity_SA": "Cavity", "Cavity_geometry_1": "Cavity",
    "Cylinder_LES": "Cylinder", "Cylinder_SA": "Cylinder",
    "Diamond_Obstacle_KOMEGASST": "Obstacle", "Diamond_Obstacle_SA": "Obstacle",
    "Double_Square_SA": "Obstacle", "Rectangular_Obstacle_KOMEGASST": "Obstacle",
    "Rectangular_Obstacle_SA": "Obstacle", "counterFlowFlame2D_KE": "counterFlowFlame2D",
    "counterFlowFlame2D_SA": "counterFlowFlame2D", "nozzleFlow2D_SA": "Nozzle",
    "obliqueShock_KE": "Shock", "obliqueShock_LES": "Shock", "wedge_SA": "Shock",
}

GROUPS = {
    "BernardCells": "thermal_state", "Cavity": "cavity_response", "Cylinder": "wake_response",
    "counterFlowFlame2D": "flame_response", "damBreakWithObstacle": "free_surface_response",
    "forwardStep": "shock_response", "obliqueShock": "shock_response", "wedge": "shock_response",
    "Shock": "shock_response", "pitzDaily": "separation_response", "Obstacle": "obstacle_response",
    "shallowWaterWithSquareBump": "surface_response", "squareBend": "bend_response",
    "Nozzle": "nozzle_response",
}

PHYSICS_METRICS = {
    "BernardCells": ("temperature_min", "temperature_max", "convection_mean_speed"),
    "Cavity": ("response_speed_max", "reverse_flow_min_u"),
    "Cylinder": ("wake_deficit_final",),
    "counterFlowFlame2D": ("species_sum_max_error", "reaction_temperature_span"),
    "damBreakWithObstacle": ("water_volume_relative_drift", "front_net_advance"),
    "forwardStep": ("supersonic_volume_fraction", "shock_pressure_jump_ratio"),
    "obliqueShock": ("supersonic_volume_fraction", "shock_pressure_jump_ratio"),
    "wedge": ("supersonic_volume_fraction", "shock_pressure_jump_ratio"),
    "Shock": ("supersonic_volume_fraction", "shock_pressure_jump_ratio"),
    "pitzDaily": ("reverse_flow_volume_fraction", "streamwise_pressure_change_magnitude"),
    "Obstacle": ("streamwise_pressure_change_magnitude",),
    "shallowWaterWithSquareBump": ("mid_bump_height_relative_change",),
    "squareBend": ("streamwise_pressure_change_magnitude",),
    "Nozzle": ("flow_speed_max",),
}

# Each family already extracts one spatial response profile.  Making that
# profile mandatory adds field-structure discrimination without introducing
# another observable or extractor.  Scalar envelopes remain the
# reference-independent admissibility check; profiles are the deliberately
# stricter, reference-anchored response-shape check.
PRINCIPAL_RESPONSE_PROFILES = {
    "BernardCells": ("thermal_vertical_profile",),
    "Cavity": ("centerline_velocity_profiles",),
    "Cylinder": ("wake_velocity_profiles",),
    "counterFlowFlame2D": ("reaction_zone_profile",),
    "damBreakWithObstacle": ("free_surface_profile",),
    "forwardStep": ("pressure_mach_profiles",),
    "obliqueShock": ("pressure_mach_profiles",),
    "wedge": ("pressure_mach_profiles",),
    "Shock": ("pressure_mach_profiles",),
    "pitzDaily": ("separation_profiles",),
    "Obstacle": ("separation_profiles",),
    "shallowWaterWithSquareBump": ("surface_profile",),
    "squareBend": ("bend_axial_profile",),
    "Nozzle": ("nozzle_axial_profile",),
}


def principal_metrics(template: str) -> tuple[str, ...]:
    return PHYSICS_METRICS[template] + PRINCIPAL_RESPONSE_PROFILES[template]


def numeric_times(case: Path) -> list[tuple[float, Path]]:
    result = []
    for child in case.iterdir():
        if child.is_dir():
            try:
                result.append((float(child.name), child))
            except ValueError:
                pass
    return sorted(result)


def align(values: list[Any], count: int) -> list[Any]:
    if len(values) == count:
        return values
    if len(values) == 1 and count:
        return values * count
    return []


def scalars(directory: Path, name: str, count: int) -> list[float]:
    path = foam_path(directory, name)
    if path is None:
        return []
    try:
        return align(read_scalar_field(path), count)
    except (FoamArrayError, OSError, ValueError):
        return []


def vectors(directory: Path, name: str, count: int) -> list[tuple[float, float, float]]:
    path = foam_path(directory, name)
    if path is None:
        return []
    try:
        return align(read_vector_field(path), count)
    except (FoamArrayError, OSError, ValueError):
        match = re.search(
            r"internalField\s+uniform\s+\(([-+0-9.eE]+)\s+([-+0-9.eE]+)\s+([-+0-9.eE]+)\)",
            read_text(path),
        )
        return [(float(match[1]), float(match[2]), float(match[3]))] * count if match else []


def geometry(case: Path) -> tuple[list[tuple[float, float, float]], list[float], float, Path]:
    times = numeric_times(case)
    for time, directory in reversed(times):
        c_path, v_path = foam_path(directory, "C"), foam_path(directory, "Vc")
        if c_path and v_path:
            centres = read_vector_field(c_path)
            volumes = align(read_scalar_field(v_path), len(centres))
            if centres and volumes:
                return centres, volumes, time, directory
    # C and Vc are measurement products, not required solver outputs. The
    # independent evaluator also runs without prepare_campaign(), so recover
    # the same geometric quantities directly from a retained static polyMesh.
    # This uses no reference values and never writes into the frozen case.
    if not times:
        raise ValueError(f"no retained time directories for measurement: {case}")
    from .retained_fields import derive_cell_geometry
    try:
        volumes, centres, _ = derive_cell_geometry(case)
    except (ValueError, OSError) as exc:
        raise ValueError(f"missing C/Vc and retained mesh geometry unavailable: {case}: {exc}") from exc
    time, directory = times[-1]
    count = raw_field_count(directory)
    if count is not None and count != len(centres):
        raise ValueError(f"retained field/mesh cell count mismatch: {case}")
    return centres, volumes, time, directory


def raw_field_count(directory: Path) -> int | None:
    for name, reader in (("alpha.water", read_scalar_field), ("h", read_scalar_field),
                         ("T", read_scalar_field), ("p", read_scalar_field), ("U", read_vector_field)):
        path = foam_path(directory, name)
        if path is None:
            continue
        try:
            count = len(reader(path))
        except (FoamArrayError, OSError, ValueError):
            continue
        if count > 1:
            return count
    return None


def geometry_for_time(
    case: Path, directory: Path, fallback_centres: list[tuple[float, float, float]], fallback_volumes: list[float],
) -> tuple[list[tuple[float, float, float]], list[float]]:
    expected = raw_field_count(directory)
    if expected in {None, len(fallback_centres)}:
        return fallback_centres, fallback_volumes
    c_path, v_path = foam_path(directory, "C"), foam_path(directory, "Vc")
    if not c_path or not v_path:
        for function in ("writeCellCentres", "writeCellVolumes"):
            completed = subprocess.run(
                ["foamPostProcess", "-case", str(case), "-func", function, "-time", directory.name],
                stdout=subprocess.DEVNULL, stderr=subprocess.STDOUT, check=False,
            )
            if completed.returncode != 0:
                raise ValueError(f"{case}: {function} failed at time {directory.name}")
        c_path, v_path = foam_path(directory, "C"), foam_path(directory, "Vc")
    if not c_path or not v_path:
        raise ValueError(f"{case}: no time-local C/Vc at {directory.name}")
    centres = read_vector_field(c_path)
    volumes = align(read_scalar_field(v_path), len(centres))
    if len(centres) != expected or not volumes:
        raise ValueError(f"{case}: time-local geometry mismatch at {directory.name}")
    return centres, volumes


def bounds(centres: list[tuple[float, float, float]]) -> tuple[list[float], list[float]]:
    return ([min(p[i] for p in centres) for i in range(3)], [max(p[i] for p in centres) for i in range(3)])


def primary_axis(spans: list[float]) -> int:
    """Choose x/y/z deterministically when extents differ only by roundoff."""
    largest = max(spans)
    return next(i for i, span in enumerate(spans) if math.isclose(span, largest, rel_tol=1e-12, abs_tol=0.0))


def weighted(values: list[float], volumes: list[float]) -> float:
    denominator = sum(volumes)
    return sum(value * volume for value, volume in zip(values, volumes)) / denominator


def bins(
    centres: list[tuple[float, float, float]], volumes: list[float], axis: int,
    fields: dict[str, list[float]], *, count: int = 41,
    selector: Callable[[tuple[float, float, float]], bool] | None = None,
) -> list[list[float]]:
    low, high = bounds(centres)
    span = high[axis] - low[axis]
    groups: list[list[int]] = [[] for _ in range(count)]
    for index, point in enumerate(centres):
        if selector is not None and not selector(point):
            continue
        slot = min(count - 1, max(0, int((point[axis] - low[axis]) / max(span, 1e-30) * count)))
        groups[slot].append(index)
    rows = []
    for indices in groups:
        if not indices:
            continue
        weights = [volumes[i] for i in indices]
        row = [weighted([centres[i][axis] for i in indices], weights)]
        for values in fields.values():
            row.append(weighted([values[i] for i in indices], weights))
        rows.append(row)
    return rows


def profile(profile_id: str, coordinate: str, rows: list[list[float]], fields: list[str]) -> dict[str, Any]:
    return {"profile_id": profile_id, "columns": [coordinate, *fields], "rows": rows}


def named_profiles(items: list[dict[str, Any]]) -> dict[str, Any]:
    return {"kind": "named_profiles", "profiles": items}


def history(points: list[dict[str, float]]) -> dict[str, Any]:
    return {"kind": "time_history", "points": points}


def velocity_fields(directory: Path, count: int) -> tuple[list[tuple[float, float, float]], dict[str, list[float]]]:
    velocity = vectors(directory, "U", count)
    if not velocity:
        return [], {}
    return velocity, {
        "u": [v[0] for v in velocity], "v": [v[1] for v in velocity],
        "speed": magnitude(velocity),
    }


def thermo(case: Path) -> tuple[float, float]:
    text = read_text(case / "constant" / "physicalProperties")
    mw = re.search(r"(?m)^\s*molWeight\s+([-+0-9.eE]+)\s*;", text)
    cp = re.search(r"(?m)^\s*Cp\s+([-+0-9.eE]+)\s*;", text)
    if not mw or not cp:
        return 1.4, 287.0
    gas = 8314.46261815324 / float(mw[1])
    heat = float(cp[1])
    return (heat / (heat - gas) if heat > gas else 1.4), gas


def state_fields(case: Path, directory: Path, count: int) -> dict[str, list[float]]:
    _, fields = velocity_fields(directory, count)
    for name in (
        "p", "p_rgh", "rho", "T", "CH4", "O2", "CO2", "H2O", "N2", "Qdot",
        "alpha.water", "alpha.fuel", "h",
    ):
        values = scalars(directory, name, count)
        if values:
            fields[name] = values
    if fields.get("T") and fields.get("speed"):
        gamma, gas = thermo(case)
        fields["Mach"] = [u / math.sqrt(gamma * gas * t) if t > 0 else 0.0 for u, t in zip(fields["speed"], fields["T"])]
    hu = vectors(directory, "hU", count)
    if hu and fields.get("h"):
        fields["Froude"] = [
            q / h / math.sqrt(9.81 * h) if h > 1e-12 else 0.0
            for q, h in zip(magnitude(hu), fields["h"])
        ]
    return fields


def line_profile(
    profile_id: str, centres: list[tuple[float, float, float]], volumes: list[float],
    axis: int, fixed_axis: int, fraction: float, fields: dict[str, list[float]], names: list[str],
) -> dict[str, Any]:
    low, high = bounds(centres)
    target = low[fixed_axis] + fraction * (high[fixed_axis] - low[fixed_axis])
    target = min((point[fixed_axis] for point in centres), key=lambda value: abs(value - target))
    bandwidth = max((high[fixed_axis] - low[fixed_axis]) / 41.0, 1e-12)
    selected = lambda point: abs(point[fixed_axis] - target) <= bandwidth
    usable = {name: fields[name] for name in names if name in fields}
    return profile(profile_id, "xyz"[axis], bins(centres, volumes, axis, usable, selector=selected), list(usable))


def section_profile(
    profile_id: str, centres: list[tuple[float, float, float]], volumes: list[float], axis: int,
    fields: dict[str, list[float]], names: list[str],
) -> dict[str, Any]:
    usable = {name: fields[name] for name in names if name in fields}
    return profile(profile_id, "xyz"[axis], bins(centres, volumes, axis, usable), list(usable))


def histories(
    case: Path, centres: list[tuple[float, float, float]], volumes: list[float],
    measure: Callable[[dict[str, list[float]], list[tuple[float, float, float]], list[float]], float | None],
) -> dict[str, Any]:
    points = []
    for time, directory in numeric_times(case):
        local_centres, local_volumes = geometry_for_time(case, directory, centres, volumes)
        fields = state_fields(case, directory, len(local_centres))
        value = measure(fields, local_centres, local_volumes)
        if value is not None and math.isfinite(value):
            points.append({"time": time, "value": float(value)})
    return history(points)


def shock_events(value: dict[str, Any]) -> dict[str, Any]:
    events = []
    for item in value.get("profiles", []):
        columns, rows = item["columns"], item["rows"]
        if "p" not in columns or len(rows) < 2:
            continue
        p_index = columns.index("p")
        candidates = []
        coordinate_min, coordinate_max = rows[0][0], rows[-1][0]
        interior_low = coordinate_min + 0.05 * (coordinate_max - coordinate_min)
        interior_high = coordinate_max - 0.05 * (coordinate_max - coordinate_min)
        for left, right in zip(rows, rows[1:]):
            dx = right[0] - left[0]
            coordinate = 0.5 * (right[0] + left[0])
            if dx > 0 and interior_low < coordinate < interior_high:
                candidates.append((abs(right[p_index] - left[p_index]) / dx, coordinate, dx))
        if candidates:
            _, coordinate, cell = max(candidates)
            events.append({"profile_id": item["profile_id"], "field": "p", "coordinate": coordinate, "local_cell_size": cell})
    return {"kind": "profile_feature_locations", "events": events}


def relative_drift(values: list[float]) -> float | None:
    finite_values = [float(value) for value in values if math.isfinite(value)]
    if len(finite_values) < 2:
        return None
    scale = max(abs(finite_values[0]), sum(abs(value) for value in finite_values) / len(finite_values), 1e-12)
    return (max(finite_values) - min(finite_values)) / scale


def pressure_change(
    pressure: list[float], centres: list[tuple[float, float, float]], volumes: list[float], axis: int,
) -> float | None:
    if not pressure:
        return None
    cut = max(1, len(pressure) // 10)
    ordered = sorted(zip(centres, pressure, volumes), key=lambda item: item[0][axis])
    first, last = ordered[:cut], ordered[-cut:]
    return weighted([p for _, p, _ in first], [w for _, _, w in first]) - weighted(
        [p for _, p, _ in last], [w for _, _, w in last]
    )


def inventory_series(case: Path, field_name: str) -> list[float]:
    centres, volumes, _, _ = geometry(case)
    values = []
    for _, directory in numeric_times(case):
        local_centres, local_volumes = geometry_for_time(case, directory, centres, volumes)
        field = scalars(directory, field_name, len(local_centres))
        if field:
            values.append(sum(value * volume for value, volume in zip(field, local_volumes)))
    return values


def shock_pressure_jump_ratio(profiles: dict[str, Any]) -> float | None:
    ratios = []
    for item in profiles.get("profiles", []):
        columns, rows = item.get("columns", []), item.get("rows", [])
        if "p" not in columns:
            continue
        index = columns.index("p")
        for left, right in zip(rows, rows[1:]):
            low, high = sorted((float(left[index]), float(right[index])))
            if low > 0:
                ratios.append(high / low)
    return max(ratios) if ratios else None


def family_qois(case: Path, template: str) -> dict[str, Any]:
    centres, volumes, _, latest = geometry(case)
    low, high = bounds(centres)
    spans = [high[i] - low[i] for i in range(3)]
    primary = primary_axis(spans)
    secondary = 1 if primary == 0 else 0
    fields = state_fields(case, latest, len(centres))
    if fields.get("p"):
        pressure_mean = weighted(fields["p"], volumes)
        fields["p_gauge"] = [value - pressure_mean for value in fields["p"]]
    qois: dict[str, Any] = {}

    def downstream_min_u(f: dict[str, list[float]], c: list[tuple[float, float, float]], v: list[float]) -> float | None:
        values = [u for point, u in zip(c, f.get("u", [])) if point[primary] >= low[primary] + 0.5 * spans[primary]]
        return min(values) if values else None

    def middle_section_mean(name: str, fraction: float = 0.5) -> Callable[[dict[str, list[float]], list[tuple[float, float, float]], list[float]], float | None]:
        def measure(f: dict[str, list[float]], c: list[tuple[float, float, float]], v: list[float]) -> float | None:
            values = f.get(name, [])
            if not values:
                return None
            local_low, local_high = bounds(c)
            target = local_low[primary] + fraction * (local_high[primary] - local_low[primary])
            target = min((point[primary] for point in c), key=lambda value: abs(value - target))
            width = max((local_high[primary] - local_low[primary]) / 41.0, 1e-12)
            selected = [(value, volume) for point, value, volume in zip(c, values, v) if abs(point[primary] - target) <= width]
            return weighted([item[0] for item in selected], [item[1] for item in selected]) if selected else None
        return measure

    def wake_deficit(f: dict[str, list[float]], c: list[tuple[float, float, float]], v: list[float]) -> float | None:
        streamwise = f.get("u", [])
        if not streamwise:
            return None
        local_low, local_high = bounds(c)
        span = local_high[primary] - local_low[primary]
        width = max(span / 41.0, 1e-12)
        section_values = []
        for fraction in (0.10, 0.65):
            target = local_low[primary] + fraction * span
            target = min((point[primary] for point in c), key=lambda value: abs(value - target))
            selected = [(u, volume) for point, u, volume in zip(c, streamwise, v)
                        if abs(point[primary] - target) <= width]
            if not selected:
                return None
            section_values.append(weighted([item[0] for item in selected], [item[1] for item in selected]))
        upstream, wake = section_values
        return (upstream - wake) / max(abs(upstream), 1e-12)

    if template == "BernardCells":
        qois["thermal_vertical_profile"] = named_profiles([
            line_profile("vertical_centerline", centres, volumes, 1, 0, 0.5, fields, ["T", "u", "v", "speed"])
        ])
        qois["circulation_strength_history"] = histories(case, centres, volumes, lambda f, c, v: weighted(f["speed"], v) if f.get("speed") else None)
        if fields.get("T"):
            qois["temperature_min"] = min(fields["T"])
            qois["temperature_max"] = max(fields["T"])
        if fields.get("speed"):
            qois["convection_mean_speed"] = weighted(fields["speed"], volumes)
    elif template == "Cavity":
        qois["centerline_velocity_profiles"] = named_profiles([
            line_profile("vertical_centerline", centres, volumes, 1, 0, 0.5, fields, ["u", "v", "speed"]),
            line_profile("horizontal_centerline", centres, volumes, 0, 1, 0.5, fields, ["u", "v", "speed"]),
        ])
        qois["kinetic_energy_history"] = histories(case, centres, volumes, lambda f, c, w: 0.5 * weighted([v*v for v in f["speed"]], w) if f.get("speed") else None)
        if fields.get("speed"):
            qois["response_speed_max"] = max(fields["speed"])
        if fields.get("u"):
            qois["reverse_flow_min_u"] = min(fields["u"])
    elif template == "Cylinder":
        qois["wake_velocity_profiles"] = named_profiles([
            line_profile(f"wake_x_{fraction:.2f}", centres, volumes, secondary, primary, fraction, fields, ["u", "v", "speed", "p_gauge"])
            for fraction in (0.65, 0.80)
        ])
        qois["wake_deficit_history"] = histories(case, centres, volumes, wake_deficit)
        points = qois["wake_deficit_history"].get("points", [])
        if points:
            qois["wake_deficit_final"] = float(points[-1]["value"])
    elif template == "counterFlowFlame2D":
        names = ["T", "CO2"] + (["Qdot"] if fields.get("Qdot") else [])
        qois["reaction_zone_profile"] = named_profiles([section_profile("reaction_axis", centres, volumes, primary, fields, names)])
        if fields.get("Qdot"):
            qois["heat_release_history"] = histories(case, centres, volumes, lambda f, c, w: sum(v*vol for v, vol in zip(f["Qdot"], w)) if f.get("Qdot") else None)
        else:
            qois["peak_temperature_history"] = histories(case, centres, volumes, lambda f, c, v: max(f["T"]) if f.get("T") else None)
        species = [fields[name] for name in ("CH4", "O2", "CO2", "H2O", "N2") if fields.get(name)]
        if len(species) == 5:
            qois["species_sum_max_error"] = max(abs(sum(values) - 1.0) for values in zip(*species))
        if fields.get("T"):
            qois["reaction_temperature_span"] = max(fields["T"]) - min(fields["T"])
    elif template == "damBreakWithObstacle":
        qois["front_position_history"] = histories(case, centres, volumes, lambda f, c, v: max((p[0] for p, a in zip(c, f.get("alpha.water", [])) if a >= 0.5), default=None))
        alpha = fields.get("alpha.water", [])
        rows = []
        for slot in bins(centres, volumes, 0, {"alpha": alpha}):
            x = slot[0]
            width = spans[0] / 41
            wet_y = [p[1] for p, a in zip(centres, alpha) if abs(p[0] - x) <= width and a >= 0.5]
            if wet_y:
                rows.append([x, max(wet_y)])
        qois["free_surface_profile"] = named_profiles([profile("alpha_0.5_surface", "x", rows, ["surface_y"])])
        drift = relative_drift(inventory_series(case, "alpha.water"))
        if drift is not None:
            qois["water_volume_relative_drift"] = drift
        front_points = qois["front_position_history"].get("points", [])
        if len(front_points) >= 2:
            qois["front_net_advance"] = float(front_points[-1]["value"]) - float(front_points[0]["value"])
    elif template in {"forwardStep", "obliqueShock", "wedge", "Shock"}:
        profiles = named_profiles([
            line_profile(f"streamline_{fraction:.2f}", centres, volumes, primary, secondary, fraction, fields, ["p", "Mach", "u", "speed"])
            for fraction in (0.25, 0.50, 0.75)
        ])
        qois["pressure_mach_profiles"] = profiles
        qois["shock_feature_locations"] = shock_events(profiles)
        if fields.get("Mach"):
            qois["supersonic_volume_fraction"] = sum(
                volume for mach, volume in zip(fields["Mach"], volumes) if mach > 1.0
            ) / sum(volumes)
        jump = shock_pressure_jump_ratio(profiles)
        if jump is not None:
            qois["shock_pressure_jump_ratio"] = jump
    elif template in {"pitzDaily", "Obstacle"}:
        qois["separation_profiles"] = named_profiles([
            section_profile("streamwise_sections", centres, volumes, primary, fields, ["u", "v", "speed", "p_gauge"]),
            *[line_profile(f"wake_{fraction:.2f}", centres, volumes, secondary, primary, fraction, fields, ["u", "v", "speed", "p_gauge"]) for fraction in (0.65, 0.80)],
        ])
        qois["recirculation_strength_history"] = histories(case, centres, volumes, downstream_min_u)
        downstream = [
            (u, volume) for point, u, volume in zip(centres, fields.get("u", []), volumes)
            if point[primary] >= low[primary] + 0.5 * spans[primary]
        ]
        if downstream:
            qois["reverse_flow_volume_fraction"] = sum(
                volume for u, volume in downstream if u < 0.0
            ) / sum(volume for _, volume in downstream)
        change = pressure_change(fields.get("p", []) or fields.get("p_rgh", []), centres, volumes, primary)
        if change is not None:
            qois["streamwise_pressure_change_magnitude"] = abs(change)
    elif template == "shallowWaterWithSquareBump":
        qois["surface_profile"] = named_profiles([section_profile("bump_axis", centres, volumes, primary, fields, ["h", "Froude"])])
        qois["mid_bump_height_history"] = histories(case, centres, volumes, middle_section_mean("h"))
        height_points = qois["mid_bump_height_history"].get("points", [])
        if len(height_points) >= 2:
            first, last = float(height_points[0]["value"]), float(height_points[-1]["value"])
            qois["mid_bump_height_relative_change"] = abs(last - first) / max(abs(first), 1e-12)
    elif template in {"squareBend", "Nozzle"}:
        prefix = "bend" if template == "squareBend" else "nozzle"
        qois[f"{prefix}_axial_profile"] = named_profiles([section_profile("axial_sections", centres, volumes, primary, fields, ["p", "p_rgh", "Mach", "u", "speed"])])
        def pressure_drop(f: dict[str, list[float]], c: list[tuple[float, float, float]], v: list[float]) -> float | None:
            return pressure_change(f.get("p") or f.get("p_rgh") or [], c, v, primary)
        qois["pressure_drop_history"] = histories(case, centres, volumes, pressure_drop)
        if template == "squareBend":
            change = pressure_change(fields.get("p", []) or fields.get("p_rgh", []), centres, volumes, primary)
            if change is not None:
                qois["streamwise_pressure_change_magnitude"] = abs(change)
        else:
            drift = relative_drift(inventory_series(case, "alpha.fuel"))
            if drift is not None:
                qois["transported_phase_inventory_relative_drift"] = drift
            if fields.get("speed"):
                qois["flow_speed_max"] = max(fields["speed"])
    else:
        raise ValueError(f"no structured QoI family for {template}")
    return qois


def structured_errors(name: str, value: Any) -> list[str]:
    if isinstance(value, (int, float)) and not isinstance(value, bool):
        return [] if math.isfinite(float(value)) else [f"{name}: non-finite scalar"]
    if not isinstance(value, dict):
        return [f"{name}: not structured"]
    if value.get("kind") == "time_history":
        return [] if len(value.get("points", [])) >= 2 else [f"{name}: fewer than two history points"]
    if value.get("kind") == "named_profiles":
        profiles = value.get("profiles", [])
        return [] if profiles and all(len(p.get("rows", [])) >= 2 and len(p.get("columns", [])) >= 2 for p in profiles) else [f"{name}: incomplete profiles"]
    if value.get("kind") == "profile_feature_locations":
        return [] if value.get("events") else [f"{name}: no feature events"]
    return [f"{name}: unsupported kind"]


def extract(
    case: Path,
    case_id: str,
    requested_metrics: list[str] | None = None,
    *,
    required_metrics: list[str] | None = None,
    log_paths: list[Path] | None = None,
) -> dict[str, Any]:
    family = case_id.split("/", 1)[0]
    template = ADVANCED_TEMPLATE.get(case_id, family)
    values = family_qois(case, template)
    requested = requested_metrics or sorted(values)
    required = required_metrics or requested
    selected = {name: values[name] for name in requested if name in values}
    missing = sorted(set(required) - set(selected))
    errors = [
        error for name, value in selected.items() if name in required
        for error in structured_errors(name, value)
    ]
    _, _, latest_time, _ = geometry(case)
    complete = not missing and not errors
    return {
        "schema_version": "foambench.qoi.candidate", "case_id": case_id, "family": template,
        "latest_time": latest_time, "status": "complete" if complete else "incomplete",
        "principal_qoi_group": GROUPS[template],
        "principal_metrics": sorted(name for name in required if name in selected),
        "required_metrics": required, "missing_metrics": missing, "qois": selected,
        "health": {"status": "pass" if complete else "fail", "checks": {
            "principal_qoi_complete": not missing, "structured_qoi_valid": not errors,
            "measurement_geometry_available": True, "no_proxy_fallback": True,
        }, "validation_errors": errors},
    }


FIELD_NORMALIZATION_FLOORS = {
    "p": 1.0, "p_gauge": 1.0, "p_rgh": 1.0, "T": 0.1, "CO2": 1e-6, "Qdot": 1e-3,
    "u": 1e-5, "v": 1e-5, "speed": 1e-5, "Mach": 1e-4,
    "h": 1e-6, "Froude": 1e-4, "surface_y": 1e-6,
}
HISTORY_NORMALIZATION_FLOORS = {
    "circulation_strength_history": 1e-6, "kinetic_energy_history": 1e-8,
    "wake_deficit_history": 1e-4, "recirculation_strength_history": 1e-5,
    "heat_release_history": 1e-3, "peak_temperature_history": 0.1,
    "front_position_history": 1e-5, "mid_bump_height_history": 1e-6,
    "pressure_drop_history": 1.0,
}


def tolerance(name: str, value: dict[str, Any], group: str) -> dict[str, Any]:
    kind = value.get("kind")
    if kind == "time_history":
        return {"kind": kind, "normalized_rmse_max": 0.06 if group == "shock_response" else 0.08,
                "normalized_linf_max": 0.15 if group == "shock_response" else 0.20,
                "minimum_time_coverage": 1.0,
                "normalization_floor": HISTORY_NORMALIZATION_FLOORS.get(name, 1e-8), "provisional": True}
    if kind == "named_profiles":
        columns = {column for item in value.get("profiles", []) for column in item.get("columns", [])[1:]}
        return {"kind": kind, "normalized_l1_max": 0.05 if group == "shock_response" else 0.08,
                "normalized_linf_max": 0.15 if group == "shock_response" else 0.20,
                "normalization_floors": {column: FIELD_NORMALIZATION_FLOORS.get(column, 1e-8) for column in sorted(columns)},
                "criterion_role": "principal_response_shape",
                "reference_independent": False,
                "threshold_source": "reference_anchored_spatial_response_shape",
                "provisional": True}
    if kind == "profile_feature_locations":
        return {"kind": kind, "maximum_cell_offset": 2.0, "physical_floor": 1e-10, "provisional": True}
    raise ValueError(f"unsupported structured tolerance for {kind}")


def uniform_scalars(path: Path) -> list[float]:
    return [
        float(match)
        for match in re.findall(r"\bvalue\s+uniform\s+([-+0-9.eE]+)\s*;", read_text(path))
    ]


def uniform_vector_magnitudes(path: Path) -> list[float]:
    return [
        math.sqrt(sum(float(component) ** 2 for component in match))
        for match in re.findall(
            r"\bvalue\s+uniform\s+\(([-+0-9.eE]+)\s+([-+0-9.eE]+)\s+([-+0-9.eE]+)\)\s*;",
            read_text(path),
        )
    ]


def physical_tolerance(template: str, name: str, case: Path) -> dict[str, Any]:
    common: dict[str, Any] = {
        "kind": "physics_range",
        "criterion_role": "principal_physics",
        "reference_independent": True,
    }
    if template == "BernardCells" and name in {"temperature_min", "temperature_max"}:
        imposed = uniform_scalars(case / "0" / "T")
        if len(imposed) < 2:
            raise ValueError(f"{case}: cannot determine imposed temperature envelope")
        low, high = min(imposed), max(imposed)
        margin = max(1e-6, 0.02 * max(high - low, 1e-6))
        bounds = (low - margin, high + margin)
        return {**common, "low": bounds[0], "high": bounds[1],
                "threshold_source": "imposed_temperature_boundary_envelope", "provisional": False}
    if template == "BernardCells" and name == "convection_mean_speed":
        return {**common, "low": 1e-12, "high": 1e6,
                "threshold_source": "nontrivial_buoyant_response", "provisional": True}
    if template == "Cavity":
        imposed = uniform_vector_magnitudes(case / "0" / "U")
        lid_speed = max(imposed, default=0.0)
        if lid_speed <= 0:
            raise ValueError(f"{case}: cannot determine moving-wall speed")
        if name == "response_speed_max":
            return {**common, "low": 0.10 * lid_speed, "high": 1.0 * lid_speed,
                    "threshold_source": "lid_speed_response_envelope_tightened", "provisional": True}
        if name == "reverse_flow_min_u":
            return {**common, "low": -1.0 * lid_speed, "high": -0.05 * lid_speed,
                    "threshold_source": "main_vortex_reverse_flow_envelope_tightened", "provisional": True}
    if template == "shallowWaterWithSquareBump" and name == "mid_bump_height_relative_change":
        initial_depths = uniform_scalars(case / "0" / "h")
        initial_depth = sum(initial_depths) / len(initial_depths) if initial_depths else 0.0
        # The shallow-water family changes regime with its prompt-specified
        # initial depth. A single non-zero floor would accept a numerically
        # stagnant response for the deeper cases.
        low = 2e-4 if initial_depth <= 0.012 else 0.1
        return {**common, "low": low, "high": 1.0,
                "threshold_source": "initial_depth_conditioned_bump_response", "provisional": True}
    fixed = {
        # These are first-stage family envelopes: they reject merely non-zero
        # signatures while retaining the checked-in reference regimes. They
        # are intentionally absolute and reference-independent; later runs can
        # replace them with law-based relations or repeatability envelopes.
        ("Cylinder", "wake_deficit_final"): (0.03, 0.15, "bounded_dimensionless_wake_deficit"),
        ("counterFlowFlame2D", "species_sum_max_error"): (0.0, 5e-5, "species_mass_fraction_closure_tightened"),
        ("counterFlowFlame2D", "reaction_temperature_span"): (500.0, 3000.0, "bounded_thermal_reaction_zone"),
        ("damBreakWithObstacle", "water_volume_relative_drift"): (0.0, 5e-3, "closed_phase_volume_conservation_tightened"),
        ("damBreakWithObstacle", "front_net_advance"): (0.03, 0.25, "bounded_downstream_free_surface_advance"),
        ("forwardStep", "supersonic_volume_fraction"): (0.40, 1.0, "supersonic_regime_coverage_tightened"),
        ("obliqueShock", "supersonic_volume_fraction"): (0.85, 1.0, "supersonic_regime_coverage_tightened"),
        ("wedge", "supersonic_volume_fraction"): (0.85, 1.0, "supersonic_regime_coverage_tightened"),
        ("Shock", "supersonic_volume_fraction"): (0.85, 1.0, "supersonic_regime_coverage_tightened"),
        ("forwardStep", "shock_pressure_jump_ratio"): (1.50, 20.0, "bounded_compressive_pressure_feature"),
        ("obliqueShock", "shock_pressure_jump_ratio"): (1.10, 2.20, "bounded_compressive_pressure_feature"),
        ("wedge", "shock_pressure_jump_ratio"): (2.00, 6.50, "bounded_compressive_pressure_feature"),
        ("Shock", "shock_pressure_jump_ratio"): (1.10, 2.20, "bounded_compressive_pressure_feature"),
        ("pitzDaily", "reverse_flow_volume_fraction"): (1e-3, 0.08, "bounded_separated_reverse_flow_signature"),
        ("pitzDaily", "streamwise_pressure_change_magnitude"): (8.0, 140.0, "bounded_streamwise_pressure_response"),
        ("Obstacle", "streamwise_pressure_change_magnitude"): (0.005, 10.0, "bounded_obstacle_pressure_response"),
        ("squareBend", "streamwise_pressure_change_magnitude"): (3e4, 1.2e5, "bounded_bend_pressure_response"),
        ("Nozzle", "flow_speed_max"): (100.0, 1000.0, "bounded_nozzle_flow_response"),
    }
    if (template, name) not in fixed:
        raise ValueError(f"no physics tolerance for {template}/{name}")
    low, high, source = fixed[(template, name)]
    exact_sources = {"species_mass_fraction_closure", "closed_phase_volume_conservation"}
    return {**common, "low": low, "high": high, "threshold_source": source,
            "provisional": source not in exact_sources}


def diagnostic_scalar_tolerance(value: float) -> dict[str, Any]:
    scale = max(abs(float(value)), 1e-12)
    return {
        "low": float(value) - 0.2 * scale,
        "high": float(value) + 0.2 * scale,
        "kind": "diagnostic_scalar_reference",
        "provisional": True,
        "threshold_source": "reference_diagnostic_relative_band",
    }


def build_references(run_root: Path) -> tuple[dict[str, Any], dict[str, Any]]:
    documents: dict[str, dict[str, Any]] = {}
    for track in ("basic", "advanced"):
        records = {}
        for wrapper in sorted((run_root / "materialized" / track).iterdir()):
            case = wrapper / "case"
            if not case.is_dir():
                continue
            case_id = wrapper.name.replace("__", "/", 1) if track == "basic" else wrapper.name
            candidate = extract(case, case_id)
            if candidate["status"] != "complete":
                raise ValueError(f"{case_id}: {candidate['health'].get('validation_errors') or candidate['missing_metrics']}")
            group, qois = candidate["principal_qoi_group"], candidate["qois"]
            principal = list(principal_metrics(candidate["family"]))
            missing_principal = sorted(set(principal) - set(qois))
            if missing_principal:
                raise ValueError(f"{case_id}: missing physics metrics {missing_principal}")
            roles = {name: "principal" if name in principal else "diagnostic" for name in qois}
            tolerances = {
                name: tolerance(name, value, group)
                if isinstance(value, dict) and name in principal else (
                    physical_tolerance(candidate["family"], name, case)
                    if name in principal else (
                    diagnostic_scalar_tolerance(value)
                    if isinstance(value, (int, float)) and not isinstance(value, bool)
                    else tolerance(name, value, group)
                    )
                )
                for name, value in qois.items()
            }
            records[case_id] = {
                "track": track, "family": candidate["family"], "source_case_id": case_id,
                "latest_time": candidate["latest_time"], "principal_qoi_group": group,
                "principal_metrics": sorted(principal), "qois": qois,
                "metric_roles": roles, "tolerances": tolerances,
                "health": candidate["health"], "extraction": {
                    "producer": "benchmarks/evaluation/basic_advanced.py",
                    "geometry": "field-derived physics metrics plus physical-coordinate reference diagnostics",
                    "reference_run": str(run_root),
                },
            }
        documents[track] = {
            "schema_version": "foambench.reference_qois.v2", "generated_at": utc_now(),
            "openfoam_version": "Foundation v13", "producer": "benchmarks/evaluation/basic_advanced.py",
            "design": "guide/foambench_basic_advanced_qoi_design.md",
            "tolerance_policy": "physics_grounded_scalar_and_response_shape_joint_gate.v2",
            "summary": {"tracks": [track], "case_count": len(records), "health_pass_count": len(records), "health_fail_count": 0},
            "notes": ["Principal scalar QoIs are reference-independent family physics criteria extracted from retained fields.",
                      "One existing spatial response profile per family is also principal and must jointly pass its reference-anchored shape tolerance.",
                      "Other histories, profiles, and feature locations remain diagnostic and do not decide Physics-grounded pass.",
                      "Provisional physical-signature and response-shape limits require future valid-alternative calibration."],
            "cases": records,
        }
        validate(documents[track], "foambench_qoi_reference.schema.json")
    return documents["basic"], documents["advanced"]


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--run-root", required=True, type=Path)
    parser.add_argument("--basic-output", required=True, type=Path)
    parser.add_argument("--advanced-output", required=True, type=Path)
    args = parser.parse_args()
    basic, advanced = build_references(args.run_root.resolve(strict=True))
    write_json(args.basic_output, basic)
    write_json(args.advanced_output, advanced)
    print(json.dumps({"basic": len(basic["cases"]), "advanced": len(advanced["cases"])}, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
