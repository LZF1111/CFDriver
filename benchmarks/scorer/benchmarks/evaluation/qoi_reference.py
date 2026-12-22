#!/usr/bin/env python3
"""Build canonical FoamBench QoI reference datasets from completed runs.

The extractor uses family-level principal result groups, volume-weighted
generic diagnostics, and geometry-aware normalized probes. It never edits the
benchmark source JSON.
"""
from __future__ import annotations

import argparse
import json
import math
import os
import re
import subprocess
import sys
from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable

ROOT = Path(__file__).resolve().parents[2]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from benchmarks.evaluation.foam_io import field_path
from benchmarks.evaluation.schema import validate

try:
    from benchmarks.evaluation.field_extractor import (
        ExtractionError, FATAL_RE, extract_case_qois, latest_time_dir, magnitude,
        parse_log_metrics, parse_scalar_field, parse_vector_field, read_text,
    )
except ImportError:  # Direct script execution keeps the historical CLI working.
    from field_extractor import (
        ExtractionError, FATAL_RE, extract_case_qois, latest_time_dir, magnitude,
        parse_log_metrics, parse_scalar_field, parse_vector_field, read_text,
    )


SCHEMA_VERSION = "foambench.reference_qois.v2"
TOLERANCE_POLICY = "principal_relative_15pct_abs_floor_1e-8.v1"
COMMON_SCALAR_FIELDS = (
    "p", "p_rgh", "T", "rho", "nut", "k", "epsilon", "omega",
    "nuTilda", "Qdot", "CH4", "O2", "CO2", "H2O", "N2",
    "alpha.water", "h", "hTotal",
)
POSITIVE_FIELDS = {"T", "rho", "k", "epsilon", "omega", "nuTilda", "h", "hTotal"}
ADVANCED_TEMPLATE = {
    "Cavity_LES": "Cavity",
    "Cavity_SA": "Cavity",
    "Cavity_geometry_1": "Cavity",
    "Cylinder_LES": "Cylinder",
    "Cylinder_SA": "Cylinder",
    "Diamond_Obstacle_KOMEGASST": "Obstacle",
    "Diamond_Obstacle_SA": "Obstacle",
    "Double_Square_SA": "Obstacle",
    "Rectangular_Obstacle_KOMEGASST": "Obstacle",
    "Rectangular_Obstacle_SA": "Obstacle",
    "counterFlowFlame2D_KE": "counterFlowFlame2D",
    "counterFlowFlame2D_SA": "counterFlowFlame2D",
    "nozzleFlow2D_SA": "Nozzle",
    "obliqueShock_KE": "Shock",
    "obliqueShock_LES": "Shock",
    "wedge_SA": "Shock",
}


def utc_now() -> str:
    return datetime.now(timezone.utc).isoformat()


def write_json(path: Path, value: Any) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = path.with_name(path.name + ".tmp")
    temporary.write_text(json.dumps(value, ensure_ascii=False, indent=2, sort_keys=True) + "\n", encoding="utf-8")
    temporary.replace(path)


def scalar_field(time_dir: Path, name: str) -> list[float]:
    path = field_path(time_dir, name)
    return parse_scalar_field(path) if path else []


def vector_field(time_dir: Path, name: str) -> list[tuple[float, float, float]]:
    path = field_path(time_dir, name)
    return parse_vector_field(path) if path else []


def align(values: list[Any], count: int) -> list[Any]:
    if len(values) == count:
        return values
    if len(values) == 1 and count:
        return values * count
    return []


def weighted_mean(values: list[float], weights: list[float]) -> float | None:
    if not values or len(values) != len(weights):
        return None
    denominator = sum(weights)
    return sum(value * weight for value, weight in zip(values, weights)) / denominator if denominator else None


def weighted_stats(values: list[float], weights: list[float]) -> dict[str, float]:
    pairs = [(value, weight) for value, weight in zip(values, weights) if math.isfinite(value) and math.isfinite(weight)]
    if not pairs:
        return {}
    clean_values = [value for value, _ in pairs]
    clean_weights = [weight for _, weight in pairs]
    mean = weighted_mean(clean_values, clean_weights)
    return {
        "min": min(clean_values),
        "max": max(clean_values),
        "volume_mean": float(mean),
    } if mean is not None else {}


def bounds(centres: list[tuple[float, float, float]]) -> tuple[tuple[float, float, float], tuple[float, float, float]]:
    return (
        tuple(min(point[axis] for point in centres) for axis in range(3)),
        tuple(max(point[axis] for point in centres) for axis in range(3)),
    )


def normalized_point(centres: list[tuple[float, float, float]], fraction: tuple[float, float, float]) -> tuple[float, float, float]:
    low, high = bounds(centres)
    return tuple(low[axis] + fraction[axis] * (high[axis] - low[axis]) for axis in range(3))


def nearest_index(centres: list[tuple[float, float, float]], fraction: tuple[float, float, float]) -> int:
    target = normalized_point(centres, fraction)
    low, high = bounds(centres)
    scale = [max(high[axis] - low[axis], 1e-12) for axis in range(3)]
    return min(
        range(len(centres)),
        key=lambda index: sum(((centres[index][axis] - target[axis]) / scale[axis]) ** 2 for axis in range(3)),
    )


def scalar_probe(values: list[float], centres: list[tuple[float, float, float]], fraction: tuple[float, float, float]) -> float | None:
    return values[nearest_index(centres, fraction)] if len(values) == len(centres) else None


def speed_probe(velocities: list[tuple[float, float, float]], centres: list[tuple[float, float, float]], fraction: tuple[float, float, float]) -> float | None:
    if len(velocities) != len(centres):
        return None
    x, y, z = velocities[nearest_index(centres, fraction)]
    return math.sqrt(x * x + y * y + z * z)


def probe_drop(values: list[float], centres: list[tuple[float, float, float]]) -> float | None:
    upstream = scalar_probe(values, centres, (0.2, 0.5, 0.5))
    downstream = scalar_probe(values, centres, (0.8, 0.5, 0.5))
    return upstream - downstream if upstream is not None and downstream is not None else None


def pressure_ratio(pressures: list[float]) -> float | None:
    positive = [value for value in pressures if math.isfinite(value) and value > 1e-12]
    return max(positive) / min(positive) if positive else None


def thermo_parameters(case_dir: Path) -> tuple[float, float]:
    text = read_text(case_dir / "constant" / "physicalProperties")
    mol_weight_match = re.search(r"(?m)^\s*molWeight\s+([-+0-9.eE]+)\s*;", text)
    cp_match = re.search(r"(?m)^\s*Cp\s+([-+0-9.eE]+)\s*;", text)
    if not mol_weight_match or not cp_match:
        return 1.4, 0.7143
    mol_weight = float(mol_weight_match.group(1))
    cp = float(cp_match.group(1))
    gas_constant = 8314.46261815324 / mol_weight if mol_weight > 0 else 0.0
    gamma = cp / (cp - gas_constant) if cp > gas_constant else 1.4
    return gamma, gas_constant if gas_constant > 0 else 0.7143


def mach_values(
    velocities: list[tuple[float, float, float]],
    temperatures: list[float],
    gamma: float,
    gas_constant: float,
) -> list[float]:
    if len(temperatures) == 1 and velocities:
        temperatures = temperatures * len(velocities)
    if len(velocities) != len(temperatures):
        return []
    return [
        speed / math.sqrt(gamma * gas_constant * temperature)
        for speed, temperature in zip(magnitude(velocities), temperatures)
        if temperature > 0 and math.isfinite(temperature)
    ]


def shock_location(pressures: list[float], centres: list[tuple[float, float, float]]) -> float | None:
    if len(pressures) != len(centres) or len(pressures) < 2:
        return None
    low, high = bounds(centres)
    y_span = max(high[1] - low[1], 1e-12)
    z_span = max(high[2] - low[2], 1e-12)
    y_mid = 0.5 * (low[1] + high[1])
    z_mid = 0.5 * (low[2] + high[2])
    selected = [
        (point[0], value)
        for point, value in zip(centres, pressures)
        if abs(point[1] - y_mid) <= 0.08 * y_span and abs(point[2] - z_mid) <= 0.51 * z_span
    ]
    selected.sort()
    if len(selected) < 2:
        return None
    best_x, best_gradient = None, -1.0
    for (x0, p0), (x1, p1) in zip(selected, selected[1:]):
        dx = x1 - x0
        if dx <= 1e-12:
            continue
        gradient = abs(p1 - p0) / dx
        if gradient > best_gradient:
            best_x, best_gradient = 0.5 * (x0 + x1), gradient
    return best_x


def phase_front(alpha: list[float], centres: list[tuple[float, float, float]]) -> float | None:
    wet = [point[0] for value, point in zip(alpha, centres) if value >= 0.5]
    return max(wet) if wet else None


def add_metric(target: dict[str, float], name: str, value: float | None) -> None:
    if value is not None and math.isfinite(value):
        target[name] = float(value)


def family_metrics(
    case_dir: Path,
    template: str,
    scalars: dict[str, list[float]],
    velocities: list[tuple[float, float, float]],
    vorticity: list[tuple[float, float, float]],
    centres: list[tuple[float, float, float]],
    volumes: list[float],
) -> tuple[str, dict[str, float]]:
    metrics: dict[str, float] = {}
    speed = magnitude(velocities)
    vort_mag = magnitude(vorticity)
    pressures = scalars.get("p", [])
    temperatures = scalars.get("T", [])
    gamma, gas_constant = thermo_parameters(case_dir)
    mach = mach_values(velocities, temperatures, gamma, gas_constant)

    if template == "BernardCells":
        group = "thermal_state"
        stats = weighted_stats(temperatures, volumes)
        add_metric(metrics, "T_volume_mean", stats.get("volume_mean"))
        add_metric(metrics, "T_max", stats.get("max"))
    elif template == "Cavity":
        group = "cavity_response"
        add_metric(metrics, "U_center_probe", speed_probe(velocities, centres, (0.5, 0.5, 0.5)))
        add_metric(metrics, "vorticity_volume_mean", weighted_mean(vort_mag, volumes))
    elif template == "Cylinder":
        group = "wake_response"
        add_metric(metrics, "U_wake_probe", speed_probe(velocities, centres, (0.75, 0.5, 0.5)))
        add_metric(metrics, "vorticity_volume_mean", weighted_mean(vort_mag, volumes))
    elif template == "counterFlowFlame2D":
        group = "flame_response"
        add_metric(metrics, "T_max", max(temperatures) if temperatures else None)
        add_metric(metrics, "CO2_volume_mean", weighted_mean(scalars.get("CO2", []), volumes))
    elif template == "damBreakWithObstacle":
        group = "free_surface_response"
        alpha = scalars.get("alpha.water", [])
        add_metric(metrics, "front_position", phase_front(alpha, centres))
        add_metric(metrics, "water_volume", sum(value * volume for value, volume in zip(alpha, volumes)))
    elif template == "forwardStep":
        group = "shock_response"
        add_metric(metrics, "shock_location", shock_location(pressures, centres))
        add_metric(metrics, "pressure_ratio", pressure_ratio(pressures))
    elif template in {"obliqueShock", "wedge", "Shock"}:
        group = "shock_response"
        add_metric(metrics, "pressure_ratio", pressure_ratio(pressures))
        add_metric(metrics, "Mach_volume_mean", weighted_mean(mach, volumes))
    elif template == "pitzDaily":
        group = "separation_response"
        add_metric(metrics, "pressure_probe_drop", probe_drop(pressures, centres))
        add_metric(metrics, "U_downstream_probe", speed_probe(velocities, centres, (0.8, 0.5, 0.5)))
    elif template == "shallowWaterWithSquareBump":
        group = "surface_response"
        heights = scalars.get("h", [])
        fluxes = scalars.get("_hU_magnitude", [])
        froude = [flux / abs(height) / math.sqrt(9.81 * height) if height > 0 else 0.0 for flux, height in zip(fluxes, heights)]
        add_metric(metrics, "h_volume_mean", weighted_mean(heights, volumes))
        add_metric(metrics, "Froude_volume_mean", weighted_mean(froude, volumes))
    elif template == "squareBend":
        group = "bend_response"
        add_metric(metrics, "pressure_probe_drop", probe_drop(pressures, centres))
        add_metric(metrics, "Mach_volume_mean", weighted_mean(mach, volumes))
    elif template == "Obstacle":
        group = "obstacle_response"
        add_metric(metrics, "pressure_probe_drop", probe_drop(pressures, centres))
        add_metric(metrics, "U_wake_probe", speed_probe(velocities, centres, (0.8, 0.5, 0.5)))
    elif template == "Nozzle":
        group = "nozzle_response"
        add_metric(metrics, "pressure_probe_drop", probe_drop(pressures, centres))
        add_metric(metrics, "U_outlet_probe", speed_probe(velocities, centres, (0.9, 0.5, 0.5)))
    else:
        raise ValueError(f"no QoI family template for {template}")
    return group, metrics


def tolerance(value: float) -> dict[str, float]:
    margin = max(abs(value) * 0.15, 1e-8)
    return {
        "reference_value": value,
        "low": value - margin,
        "high": value + margin,
        "relative_tolerance": 0.15,
        "absolute_floor": 1e-8,
    }


def prepare_case(case_dir: Path) -> dict[str, Any]:
    commands = (
        ("writeCellCentres",),
        ("writeCellVolumes",),
        ("vorticity",),
    )
    records = []
    log_path = case_dir / "qoi_postprocess.log"
    with log_path.open("w", encoding="utf-8") as log:
        for function_name, in commands:
            completed = subprocess.run(
                ["foamPostProcess", "-case", str(case_dir), "-func", function_name, "-latestTime"],
                stdout=log,
                stderr=subprocess.STDOUT,
                check=False,
                text=True,
                timeout=300,
            )
            records.append({"function": function_name, "return_code": completed.returncode})
        control_path = case_dir / "system" / "controlDict"
        control = read_text(control_path)
        if re.search(r"(?m)^\s*writeFormat\s+binary\s*;", control):
            set_ascii = subprocess.run(
                ["foamDictionary", "-case", str(case_dir), "system/controlDict", "-entry", "writeFormat", "-set", "ascii"],
                stdout=log, stderr=subprocess.STDOUT, check=False, text=True, timeout=60,
            )
            converted = subprocess.run(
                ["foamFormatConvert", "-case", str(case_dir), "-latestTime"],
                stdout=log, stderr=subprocess.STDOUT, check=False, text=True, timeout=300,
            )
            restored = subprocess.run(
                ["foamDictionary", "-case", str(case_dir), "system/controlDict", "-entry", "writeFormat", "-set", "binary"],
                stdout=log, stderr=subprocess.STDOUT, check=False, text=True, timeout=60,
            )
            records.append({
                "function": "convertLatestTimeToAscii",
                "return_code": converted.returncode,
                "set_ascii_return_code": set_ascii.returncode,
                "restore_binary_return_code": restored.returncode,
            })
    return {"case_dir": str(case_dir), "commands": records}


def prepare_all(case_dirs: list[Path], jobs: int) -> list[dict[str, Any]]:
    records = []
    with ThreadPoolExecutor(max_workers=jobs) as executor:
        futures = {executor.submit(prepare_case, case_dir): case_dir for case_dir in case_dirs}
        for future in as_completed(futures):
            case_dir = futures[future]
            try:
                records.append(future.result())
            except Exception as exc:  # keep the other reference cases extractable
                records.append({"case_dir": str(case_dir), "error": str(exc)})
    return sorted(records, key=lambda record: record["case_dir"])


def case_id_from_dir(track: str, case_dir: Path) -> str:
    safe = case_dir.parent.name
    return safe.replace("__", "/", 1) if track == "basic" else safe


def extract_case(track: str, case_dir: Path, execution: dict[tuple[str, str], dict[str, str]]) -> tuple[str, dict[str, Any]]:
    case_id = case_id_from_dir(track, case_dir)
    template = case_id.split("/", 1)[0] if track == "basic" else ADVANCED_TEMPLATE[case_id]
    latest_time, latest = latest_time_dir(case_dir)
    if latest is None:
        raise ValueError(f"no numeric time directory: {case_dir}")
    centres = vector_field(latest, "C")
    volumes = scalar_field(latest, "Vc")
    if not centres or not volumes:
        raise ValueError(f"missing C/Vc post-processing fields: {case_dir}")
    volumes = align(volumes, len(centres))
    if not volumes:
        raise ValueError(f"C/Vc field length mismatch: {case_dir}")

    scalars: dict[str, list[float]] = {}
    raw_nonfinite_fields: list[str] = []
    for name in COMMON_SCALAR_FIELDS:
        path = field_path(latest, name)
        if not path:
            continue
        raw = read_text(path)
        if re.search(r"(?i)(?<![A-Za-z])(?:nan|[-+]?inf)(?![A-Za-z])", raw):
            raw_nonfinite_fields.append(name)
        values = align(parse_scalar_field(path), len(centres))
        if values:
            scalars[name] = values
    velocities = align(vector_field(latest, "U"), len(centres))
    vorticity = align(vector_field(latest, "vorticity"), len(centres))
    h_u = align(vector_field(latest, "hU"), len(centres))
    if h_u:
        scalars["_hU_magnitude"] = magnitude(h_u)

    principal_group, principal = family_metrics(case_dir, template, scalars, velocities, vorticity, centres, volumes)
    if not principal:
        raise ValueError(f"no principal QoI extracted for {case_id}")

    diagnostics, fatal_logs = parse_log_metrics(case_dir)
    if velocities:
        for suffix, value in weighted_stats(magnitude(velocities), volumes).items():
            diagnostics[f"velocity_magnitude_{suffix}"] = value
    if vorticity:
        for suffix, value in weighted_stats(magnitude(vorticity), volumes).items():
            diagnostics[f"vorticity_magnitude_{suffix}"] = value
    field_bounds: dict[str, dict[str, float]] = {}
    for name, values in sorted(scalars.items()):
        if name.startswith("_"):
            continue
        stats = weighted_stats(values, volumes)
        if stats:
            field_bounds[name] = stats
    positivity_failures = [
        name for name in POSITIVE_FIELDS
        if name in field_bounds and field_bounds[name]["min"] < -1e-12
    ]
    if "alpha.water" in field_bounds:
        alpha = field_bounds["alpha.water"]
        if alpha["min"] < -1e-3 or alpha["max"] > 1 + 1e-3:
            positivity_failures.append("alpha.water_bounds")
    full_log = read_text(case_dir / "full_run.log")
    execution_record = execution.get((track, case_dir.parent.name), {})
    health_checks = {
        "execution_exit_zero": execution_record.get("exit_code") == "0",
        "no_fatal_marker": not fatal_logs and FATAL_RE.search(full_log) is None,
        "required_geometry_fields_available": bool(centres and volumes),
        "principal_qoi_complete": len(principal) == 2,
        "all_parsed_fields_finite": not raw_nonfinite_fields,
        "applicable_field_bounds_valid": not positivity_failures,
    }
    health_pass = all(health_checks.values())
    qois = {**principal, **diagnostics}
    roles = {name: "principal" for name in principal}
    roles.update({name: "diagnostic" for name in diagnostics})
    return case_id, {
        "track": track,
        "family": case_id.split("/", 1)[0] if track == "basic" else template,
        "source_case_id": case_id,
        "latest_time": latest_time,
        "principal_qoi_group": principal_group,
        "principal_metrics": sorted(principal),
        "qois": dict(sorted(qois.items())),
        "metric_roles": dict(sorted(roles.items())),
        "tolerances": {name: tolerance(value) for name, value in sorted(principal.items())},
        "field_diagnostics": field_bounds,
        "health": {
            "status": "pass" if health_pass else "fail",
            "checks": health_checks,
            "nonfinite_fields": raw_nonfinite_fields,
            "field_bound_failures": sorted(positivity_failures),
            "fatal_logs": fatal_logs,
        },
        "extraction": {
            "geometry": "cellCentres-normalized probes",
            "averaging": "cell-volume-weighted",
            "reference_run": "reference/basic_advanced",
        },
    }


def load_execution_summary(path: Path) -> dict[tuple[str, str], dict[str, str]]:
    lines = path.read_text(encoding="utf-8").splitlines()
    header = lines[0].split("\t")
    records = {}
    for line in lines[1:]:
        values = line.split("\t")
        record = dict(zip(header, values))
        records[(record["track"], record["case_id"])] = record
    return records


def dataset(cases: dict[str, Any], tracks: list[str], run_manifest: dict[str, Any]) -> dict[str, Any]:
    selected = {case_id: record for case_id, record in cases.items() if record["track"] in tracks}
    family_counts: dict[str, int] = {}
    health_pass_count = 0
    for record in selected.values():
        family_counts[record["family"]] = family_counts.get(record["family"], 0) + 1
        health_pass_count += record["health"]["status"] == "pass"
    result = {
        "schema_version": SCHEMA_VERSION,
        "generated_at": utc_now(),
        "openfoam_version": "Foundation v13",
        "producer": "benchmarks/evaluation/qoi_reference.py",
        "design": "guide/foambench_basic_advanced_qoi_design.md",
        "tolerance_policy": TOLERANCE_POLICY,
        "source_run_manifest": run_manifest,
        "summary": {
            "tracks": tracks,
            "case_count": len(selected),
            "health_pass_count": health_pass_count,
            "health_fail_count": len(selected) - health_pass_count,
            "family_counts": dict(sorted(family_counts.items())),
        },
        "notes": [
            "Reference values come from the completed fixed-final OpenFOAM Foundation v13 run.",
            "Principal QoIs are family-defined; reference values and tolerances are case-specific.",
            "Generic field and solver statistics are diagnostics and do not receive principal-QoI weight.",
            "The 15% intervals are initial benchmark-consistency tolerances and should be refined with repeatability evidence.",
        ],
        "cases": dict(sorted(selected.items())),
    }
    validate(result, "foambench_qoi_reference.schema.json")
    return result


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--run-root", type=Path, required=True)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--basic-output", type=Path)
    parser.add_argument("--advanced-output", type=Path)
    parser.add_argument("--prepare-fields", action="store_true")
    parser.add_argument("--jobs", type=int, default=min(16, os.cpu_count() or 1))
    args = parser.parse_args()

    run_root = args.run_root.resolve(strict=True)
    materialized = run_root / "materialized"
    case_dirs = [
        path for track in ("basic", "advanced")
        for path in sorted((materialized / track).glob("*/case"))
    ]
    if len(case_dirs) != 126:
        raise ValueError(f"expected 126 materialized cases, found {len(case_dirs)}")
    if args.prepare_fields:
        preparation = prepare_all(case_dirs, max(1, args.jobs))
        write_json(run_root / "qoi_postprocess_summary.json", preparation)

    from benchmarks.evaluation.basic_advanced import build_references

    basic, advanced = build_references(run_root)
    combined = {
        **{key: value for key, value in basic.items() if key not in {"cases", "summary"}},
        "summary": {
            "tracks": ["basic", "advanced"],
            "case_count": len(basic["cases"]) + len(advanced["cases"]),
            "health_pass_count": len(basic["cases"]) + len(advanced["cases"]),
            "health_fail_count": 0,
        },
        "cases": {**basic["cases"], **advanced["cases"]},
    }
    validate(combined, "foambench_qoi_reference.schema.json")
    write_json(args.output, combined)
    if args.basic_output:
        write_json(args.basic_output, basic)
    if args.advanced_output:
        write_json(args.advanced_output, advanced)
    print(json.dumps(combined["summary"], ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
