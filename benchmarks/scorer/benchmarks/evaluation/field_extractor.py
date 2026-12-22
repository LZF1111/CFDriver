#!/usr/bin/env python3
"""Extract the numeric signatures used by the FoamBench v13 QoI contracts.

The definitions in this module intentionally preserve the extractor that
produced the checked-in reference JSON files.  Candidate runs must use this
same implementation so reference and candidate values have identical field,
ordering, and proxy definitions.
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

ROOT = Path(__file__).resolve().parents[2]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from benchmarks.evaluation.foam_io import field_path, magnitude, read_text


NUMBER_RE = re.compile(r"[-+]?(?:\d+\.\d*|\.\d+|\d+)(?:[eE][-+]?\d+)?")
VECTOR_RE = re.compile(r"\(\s*([-+0-9.eE]+)\s+([-+0-9.eE]+)\s+([-+0-9.eE]+)\s*\)")
RESIDUAL_RE = re.compile(
    r"Solving for (?P<field>[^,]+), Initial residual = (?P<initial>[-+0-9.eE]+), "
    r"Final residual = (?P<final>[-+0-9.eE]+), No Iterations (?P<iterations>\d+)"
)
COURANT_RE = re.compile(r"Courant Number mean:\s*(?P<mean>[-+0-9.eE]+)\s+max:\s*(?P<max>[-+0-9.eE]+)")
FATAL_RE = re.compile(
    r"FOAM FATAL (?:ERROR|IO ERROR)|(?m:^\s*(?:Floating point exception|Segmentation fault)(?:\s|$))",
    re.I,
)

FAMILY_PROBLEM_TYPES = {
    "BernardCells": "buoyant_thermal_convection",
    "Cavity": "lid_driven_cavity",
    "Cylinder": "cylinder_wake",
    "counterFlowFlame2D": "counterflow_flame",
    "damBreakWithObstacle": "free_surface_vof",
    "forwardStep": "compressible_shock",
    "obliqueShock": "compressible_shock",
    "pitzDaily": "separated_internal_flow",
    "shallowWaterWithSquareBump": "shallow_water_bump",
    "squareBend": "compressible_bend",
    "wedge": "compressible_shock",
}
FAMILY_ALIASES = {name.lower(): name for name in FAMILY_PROBLEM_TYPES}


class ExtractionError(RuntimeError):
    """Raised when a field exists but cannot be interpreted safely."""


def utc_now() -> str:
    return datetime.now(timezone.utc).isoformat()


def write_json(path: Path, data: Any) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = path.with_name(path.name + ".tmp")
    temporary.write_text(json.dumps(data, ensure_ascii=False, indent=2, sort_keys=True) + "\n", encoding="utf-8")
    temporary.replace(path)


def strip_comments(text: str) -> str:
    return re.sub(r"//.*", "", re.sub(r"/\*.*?\*/", "", text, flags=re.S))


def foam_entry(text: str, key: str) -> str | None:
    match = re.search(rf"^\s*{re.escape(key)}\s+([^;\s]+)\s*;", strip_comments(text), re.M)
    return match.group(1) if match else None


def latest_time_dir(case_dir: Path) -> tuple[float | None, Path | None]:
    choices: list[tuple[float, Path]] = []
    if not case_dir.is_dir():
        return None, None
    for child in case_dir.iterdir():
        if not child.is_dir():
            continue
        try:
            choices.append((float(child.name), child))
        except ValueError:
            continue
    return max(choices, key=lambda item: item[0]) if choices else (None, None)


def clean_internal_field_text(text: str) -> str:
    marker = text.find("internalField")
    if marker < 0:
        return ""
    text = text[marker:]
    boundary = text.find("boundaryField")
    return text[:boundary] if boundary >= 0 else text


def ensure_ascii_field(path: Path, text: str) -> None:
    header = text[: min(len(text), 4096)]
    if re.search(r"\bformat\s+binary\s*;", header):
        raise ExtractionError(
            f"binary OpenFOAM field is not supported directly: {path}; "
            "convert the latest time to ASCII with foamFormatConvert before evaluation"
        )


def parse_scalar_field(path: Path) -> list[float]:
    raw = read_text(path)
    ensure_ascii_field(path, raw)
    text = clean_internal_field_text(raw)
    if not text:
        return []
    uniform = re.search(r"internalField\s+uniform\s+([-+0-9.eE]+)", text)
    if uniform:
        return [float(uniform.group(1))]
    start, end = text.find("("), text.rfind(")")
    body = text[start + 1 : end] if start >= 0 and end > start else text
    return [float(token) for token in NUMBER_RE.findall(body)]


def parse_vector_field(path: Path) -> list[tuple[float, float, float]]:
    raw = read_text(path)
    ensure_ascii_field(path, raw)
    text = clean_internal_field_text(raw)
    if not text:
        return []
    uniform = re.search(
        r"internalField\s+uniform\s+\(([-+0-9.eE]+)\s+([-+0-9.eE]+)\s+([-+0-9.eE]+)\)", text
    )
    if uniform:
        return [(float(uniform.group(1)), float(uniform.group(2)), float(uniform.group(3)))]
    return [(float(m.group(1)), float(m.group(2)), float(m.group(3))) for m in VECTOR_RE.finditer(text)]


def scalar(latest: Path | None, name: str) -> list[float]:
    path = field_path(latest, name)
    return parse_scalar_field(path) if path else []


def vector(latest: Path | None, name: str) -> list[tuple[float, float, float]]:
    path = field_path(latest, name)
    return parse_vector_field(path) if path else []


def finite_values(values: list[float]) -> list[float]:
    return [value for value in values if math.isfinite(value)]


def stats(values: list[float]) -> dict[str, float]:
    values = finite_values(values)
    if not values:
        return {}
    low, high = min(values), max(values)
    return {"min": low, "max": high, "mean": sum(values) / len(values), "range": high - low}


def add_stats(qois: dict[str, float], prefix: str, values: list[float]) -> None:
    qois.update({f"{prefix}_{suffix}": value for suffix, value in stats(values).items()})


def add_common_field_qois(qois: dict[str, float], latest: Path | None) -> None:
    velocities = vector(latest, "U")
    if velocities:
        add_stats(qois, "velocity_magnitude", magnitude(velocities))
        x, y, z = velocities[len(velocities) // 2]
        qois.update({"center_u": x, "center_v": y, "center_w": z, "center_speed": math.sqrt(x*x + y*y + z*z)})
    for name in ("p", "p_rgh", "T", "rho", "nut", "k", "epsilon", "omega", "nuTilda"):
        values = scalar(latest, name)
        if values:
            add_stats(qois, name.replace(".", "_"), values)
    vorticity = vector(latest, "vorticity")
    if vorticity:
        add_stats(qois, "vorticity_magnitude", magnitude(vorticity))


def add_compressible_qois(qois: dict[str, float], latest: Path | None) -> None:
    temperatures = scalar(latest, "T")
    speeds = magnitude(vector(latest, "U"))
    if temperatures and speeds:
        mach = [
            speed / math.sqrt(1.4 * 0.7143 * temperature)
            for speed, temperature in zip(speeds, temperatures)
            if temperature > 0
        ]
        add_stats(qois, "mach", mach)
    pressures = scalar(latest, "p")
    if pressures:
        summary = stats(pressures)
        mean, low, high = summary.get("mean"), summary.get("min"), summary.get("max")
        if mean is not None and low is not None and high is not None and abs(mean) > 1e-12:
            qois["pressure_ratio_max_over_mean"] = high / mean
            qois["pressure_ratio_max_over_min"] = high / max(abs(low), 1e-12)
        if len(pressures) > 1:
            qois["shock_strength_proxy_max_dp_index"] = max(abs(b - a) for a, b in zip(pressures, pressures[1:]))


def add_flame_qois(qois: dict[str, float], latest: Path | None) -> None:
    qdot = scalar(latest, "Qdot")
    if qdot:
        add_stats(qois, "Qdot", qdot)
        qois["integrated_Qdot_proxy"] = sum(finite_values(qdot))
    for species in ("CH4", "O2", "CO2", "H2O", "N2", "Ydefault"):
        values = scalar(latest, species)
        if values:
            add_stats(qois, species, values)


def add_vof_qois(qois: dict[str, float], latest: Path | None) -> None:
    alpha = scalar(latest, "alpha.water")
    if not alpha:
        return
    clipped = [min(1.0, max(0.0, value)) for value in alpha if math.isfinite(value)]
    add_stats(qois, "alpha_water", clipped)
    if clipped:
        qois["alpha_water_volume_proxy"] = sum(clipped)
        qois["alpha_water_wet_fraction"] = sum(value > 0.5 for value in clipped) / len(clipped)
        last_wet = max((index for index, value in enumerate(clipped) if value > 0.5), default=0)
        qois["alpha_water_front_index_fraction"] = last_wet / max(len(clipped) - 1, 1)


def add_shallow_water_qois(qois: dict[str, float], latest: Path | None) -> None:
    heights, total_heights, fluxes = scalar(latest, "h"), scalar(latest, "hTotal"), vector(latest, "hU")
    if heights:
        add_stats(qois, "h", heights)
    if total_heights:
        add_stats(qois, "hTotal", total_heights)
    velocities: list[float] = []
    froude: list[float] = []
    for height, flux in zip(heights, fluxes):
        if abs(height) <= 1e-12:
            continue
        speed = math.sqrt(sum(component * component for component in flux)) / abs(height)
        velocities.append(speed)
        if height > 0:
            froude.append(speed / math.sqrt(9.81 * height))
    add_stats(qois, "shallow_velocity", velocities)
    add_stats(qois, "froude", froude)


def infer_family(case_id: str) -> str:
    first = case_id.split("/", 1)[0]
    return FAMILY_ALIASES.get(first.lower(), first)


def infer_problem_type(family: str, latest: Path | None) -> str:
    if family in FAMILY_PROBLEM_TYPES:
        return FAMILY_PROBLEM_TYPES[family]
    names = {path.name.removesuffix(".gz") for path in latest.iterdir() if path.is_file()} if latest else set()
    if "alpha.water" in names:
        return "free_surface_vof"
    if {"h", "hU"} & names:
        return "shallow_water_bump"
    if "Qdot" in names or {"CH4", "O2"} & names:
        return "counterflow_flame"
    if {"p", "T", "U"} <= names:
        return "compressible_flow"
    return "generic_cfd"


def parse_log_metrics(case_dir: Path, log_paths: list[Path] | None = None) -> tuple[dict[str, float], list[str]]:
    """Extract residual/Courant metrics from case logs and optional run logs.

    FoamAgent writes solver output into ``case/log.*``. EasyFoam keeps the
    same output under ``workspace/runs/formal-*/`` and records the paths in
    ``run_record.json``. ``log_paths`` lets an offline evaluator consume that
    evidence without copying or modifying the generated case.
    """
    candidates = sorted(
        {path for pattern in ("log.foamRun*", "log.*") for path in case_dir.glob(pattern) if path.is_file()},
        key=lambda path: (path.name != "log.foamRun", path.name),
    )
    if log_paths:
        candidates.extend(path for path in log_paths if path.is_file() and path not in candidates)
    texts = [(path, read_text(path)) for path in candidates]
    residuals: list[float] = []
    courants: list[float] = []
    fatal_logs: list[str] = []
    for path, text in texts:
        if FATAL_RE.search(text):
            fatal_logs.append(path.name)
        residuals.extend(float(match.group("final")) for match in RESIDUAL_RE.finditer(text))
        courants.extend(float(match.group("max")) for match in COURANT_RE.finditer(text))
    qois: dict[str, float] = {}
    if residuals:
        qois.update({"max_final_residual": max(residuals), "last_final_residual": residuals[-1]})
    if courants:
        qois.update({"max_courant": max(courants), "last_courant": courants[-1]})
    return qois, fatal_logs


def required_metrics(reference_path: Path | None, case_id: str) -> tuple[list[str] | None, dict[str, Any] | None]:
    if reference_path is None:
        return None, None
    data = json.loads(reference_path.read_text(encoding="utf-8"))
    cases = data.get("cases") if isinstance(data, dict) else None
    if not isinstance(cases, dict) or not isinstance(cases.get(case_id), dict):
        raise ValueError(f"case {case_id!r} is absent from reference contract {reference_path}")
    record = cases[case_id]
    qois = record.get("qois")
    if not isinstance(qois, dict):
        raise ValueError(f"case {case_id!r} has no qois object in {reference_path}")
    return sorted(qois), record


def extract_case_qois(
    case_dir: Path,
    case_id: str,
    reference_path: Path | None = None,
    log_paths: list[Path] | None = None,
) -> dict[str, Any]:
    case_dir = case_dir.resolve(strict=True)
    latest_time, latest = latest_time_dir(case_dir)
    family = infer_family(case_id)
    problem_type = infer_problem_type(family, latest)
    required, reference = required_metrics(reference_path, case_id)
    if reference and isinstance(reference.get("problem_type"), str):
        problem_type = reference["problem_type"]

    qois, fatal_logs = parse_log_metrics(case_dir, log_paths=log_paths)
    add_common_field_qois(qois, latest)
    if problem_type in {"compressible_shock", "compressible_flow", "compressible_bend"}:
        add_compressible_qois(qois, latest)
    if problem_type == "counterflow_flame":
        add_flame_qois(qois, latest)
    if problem_type == "free_surface_vof":
        add_vof_qois(qois, latest)
    if problem_type == "shallow_water_bump":
        add_shallow_water_qois(qois, latest)
    qois = {name: value for name, value in sorted(qois.items()) if math.isfinite(float(value))}
    missing = sorted(set(required or []) - set(qois))
    unexpected = sorted(set(qois) - set(required or [])) if required is not None else []
    control = read_text(case_dir / "system" / "controlDict")
    return {
        "schema_version": "foambench.qoi.candidate.v1",
        "generated_at": utc_now(),
        "producer": "benchmarks/evaluation/qoi_reference.py",
        "case_id": case_id,
        "family": family,
        "problem_type": problem_type,
        "application": foam_entry(control, "application"),
        "solver": foam_entry(control, "solver"),
        "latest_time": latest_time,
        "qois": qois,
        "coverage": {
            "required_count": len(required) if required is not None else None,
            "extracted_required_count": len(required) - len(missing) if required is not None else None,
            "fraction": (len(required) - len(missing)) / len(required) if required else None,
            "missing_metrics": missing,
            "unexpected_metrics": unexpected,
        },
        "fatal_logs": fatal_logs,
        "status": "complete" if latest and not missing and not fatal_logs else "incomplete",
    }


def find_case_dirs(root: Path) -> list[Path]:
    return sorted({control.parents[1] for control in root.rglob("system/controlDict")})


def infer_case_id(case_dir: Path, root: Path) -> str:
    relative = case_dir.resolve().relative_to(root.resolve())
    parts = list(relative.parts)
    if parts and parts[-1] in {"case", "workspace"}:
        parts.pop()
    if len(parts) >= 2 and parts[-1].startswith("replicate_"):
        parts.pop()
    return "/".join(parts[-2:]) if len(parts) >= 2 else (parts[0] if parts else case_dir.name)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--case", type=Path, action="append", default=[])
    parser.add_argument("--case-id", action="append", default=[])
    parser.add_argument("--root", type=Path)
    parser.add_argument("--reference-qois", type=Path)
    parser.add_argument("--output", type=Path)
    parser.add_argument("--require-complete", action="store_true")
    parser.add_argument("--json", action="store_true")
    args = parser.parse_args()

    explicit_cases = [path.resolve(strict=True) for path in args.case]
    if args.case_id and len(args.case_id) != len(explicit_cases):
        parser.error("--case-id count must match --case count")
    selected = [(path, args.case_id[index]) for index, path in enumerate(explicit_cases)]
    if args.root:
        root = args.root.resolve(strict=True)
        selected.extend((path, infer_case_id(path, root)) for path in find_case_dirs(root) if path not in explicit_cases)
    if not selected:
        parser.error("provide --case or --root")

    records: dict[str, Any] = {}
    for case_dir, case_id in selected:
        records[case_id] = extract_case_qois(case_dir, case_id, args.reference_qois)
    incomplete = sorted(case_id for case_id, record in records.items() if record["status"] != "complete")
    report = {
        "schema_version": "foambench.qoi.candidates.v1",
        "generated_at": utc_now(),
        "case_count": len(records),
        "complete_count": len(records) - len(incomplete),
        "incomplete_cases": incomplete,
        "cases": records,
    }
    if args.output:
        write_json(args.output.resolve(), report)
    if args.json or not args.output:
        print(json.dumps(report, ensure_ascii=False, indent=2, sort_keys=True))
    else:
        print(f"qoi_report: {args.output.resolve()} ({report['complete_count']}/{len(records)} complete)")
    return 1 if args.require_complete and incomplete else 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except (OSError, ValueError, ExtractionError, json.JSONDecodeError) as exc:
        print(f"extract_foambench_qois.py: error: {exc}", file=sys.stderr)
        raise SystemExit(2)
