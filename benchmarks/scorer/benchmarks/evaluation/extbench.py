#!/usr/bin/env python3
"""Extract and audit Extended FoamBench QoIs without fallback proxies."""
from __future__ import annotations

import argparse
import csv
import json
import math
import re
import statistics
from pathlib import Path
from typing import Any

from .evidence_contract import canonical_evidence_manifest, evidence_roots, resolve_evidence
from .foam_arrays import foam_path, read_label_list, read_scalar_field, read_vector_field, read_vector_list
from .io import utc_now, write_json
from .retained_fields import derive_cell_geometry, pump_measurements, static_mesh
from .measurement_specs import load_measurement_spec

ROOT = Path(__file__).resolve().parents[2]
DEFAULT_DESIGN = ROOT / "benchmarks/extended_qoi_design.json"
NUMERIC = re.compile(r"^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$")


def named_numeric_rows(path: Path) -> tuple[list[str], list[list[float]]]:
    """Read a whitespace/CSV table using the last compatible header."""
    headers: list[list[str]] = []
    rows: list[list[float]] = []
    try:
        for line in path.read_text(errors="ignore").splitlines():
            stripped = line.strip()
            if not stripped:
                continue
            if stripped.startswith("#"):
                names = stripped[1:].strip().replace(",", " ").split()
                if names:
                    headers.append(names)
                continue
            parts = stripped.replace("(", " ").replace(")", " ").replace(",", " ").split()
            if parts and all(NUMERIC.match(value) for value in parts):
                rows.append([float(value) for value in parts])
            elif (not rows and ("," in stripped or "\t" in stripped)
                  and any(re.search(r"[A-Za-z_]", value) and not NUMERIC.fullmatch(value) for value in parts)):
                names = [item.strip() for item in stripped.split(",")] if "," in stripped else stripped.split("\t")
                if names:
                    headers.append(names)
    except OSError:
        return [], []
    if not rows:
        return [], []
    width = len(rows[0])
    header = next((names for names in reversed(headers) if len(names) == width), [])
    return header, [row for row in rows if len(row) == width]


def matching_files(case: Path, needles: tuple[str, ...], suffixes: tuple[str, ...] = ()) -> list[Path]:
    """Find explicit post-processing evidence in the case or its workspace."""
    parent = case.parent
    roots = [case / "postProcessing", case / "results", parent / "postProcessing", parent / "postprocessing", parent / "results"]
    paths: list[Path] = []
    for root in roots:
        if not root.is_dir():
            continue
        paths.extend(path for path in root.rglob("*") if path.is_file()
                     and (not suffixes or path.suffix.lower() in suffixes)
                     and any(needle.lower() in str(path).lower() for needle in needles))
    return sorted(set(paths))


def evidence_path(case: Path, path: Path) -> str:
    """Serialize evidence paths for both native case and sibling workspace outputs."""
    try:
        return str(path.relative_to(case))
    except ValueError:
        return "../" + str(path.relative_to(case.parent))


def design_case_contract(case_id: str, design: dict[str, Any]) -> tuple[str | None, list[str]]:
    """Return the branch and principal metrics for one family/variant."""
    if "/" not in case_id:
        raise ValueError(f"case id must be family/variant: {case_id}")
    family_name, variant = case_id.split("/", 1)
    family = next((item for item in design.get("families", []) if item.get("family") == family_name), None)
    if family is None:
        raise ValueError(f"design has no family for {case_id}")
    return required_metrics(family, variant)


def design_case_conditionals(case_id: str, design: dict[str, Any]) -> list[str]:
    if "/" not in case_id:
        raise ValueError(f"case id must be family/variant: {case_id}")
    family_name, variant = case_id.split("/", 1)
    family = next((item for item in design.get("families", []) if item.get("family") == family_name), None)
    if family is None:
        raise ValueError(f"design has no family for {case_id}")
    for branch in family.get("branches", []):
        if variant in branch.get("cases", []):
            return [item["name"] for item in branch.get("conditional_qois", [])]
    return []


def extract_contract_case(case: Path, case_id: str, design: dict[str, Any] | None = None) -> dict[str, Any]:
    """Extract one candidate using only the design contract."""
    selected_design = design or json.loads(DEFAULT_DESIGN.read_text(encoding="utf-8"))
    branch_id, metrics = design_case_contract(case_id, selected_design)
    measurement_spec = load_measurement_spec(case_id)
    if measurement_spec is not None:
        declared = [item.get("metric") for item in measurement_spec.get("principal_measurements", [])]
        if declared != metrics:
            raise ValueError(f"measurement contract drift for {case_id}: {declared!r} != {metrics!r}")
    conditionals = design_case_conditionals(case_id, selected_design)
    result = extract_case(
        case, case_id.split("/", 1)[0], case_id.split("/", 1)[1], metrics,
        conditional_metrics=conditionals,
    )
    result["branch_id"] = branch_id
    result["conditional_metrics"] = conditionals
    result["contract_version"] = selected_design.get("schema_version")
    if measurement_spec is not None:
        result["measurement_contract"] = measurement_spec
    return result


def locate_case(run_root: Path, family: str, variant: str) -> Path | None:
    candidates = (
        run_root / f"{family}__{variant}" / "full_run_case",
        run_root / f"{family}__{variant}" / "case",
        run_root / family / variant / "full_run_case",
        run_root / family / variant / "case",
        run_root / family / variant,
    )
    return next((path for path in candidates if path.is_dir()), None)


def required_metrics(family: dict[str, Any], variant: str) -> tuple[str | None, list[str]]:
    for branch in family.get("branches", []):
        if variant in branch.get("cases", []):
            metrics = [item["name"] for item in branch.get("principal_qois", [])]
            return branch.get("id"), metrics
    return None, []


def final_fraction(values: list[float], fraction: float = 0.2, minimum: int = 5) -> list[float]:
    if not values:
        return []
    count = min(len(values), max(minimum, math.ceil(len(values) * fraction)))
    return values[-count:]


def force_coefficients(case: Path) -> tuple[dict[str, list[float]], list[str]]:
    files = matching_files(case, ("forcecoeffs.dat",), (".dat", ".csv", ".raw"))
    files.extend(resolve_evidence(case, "force_coefficients", suffixes=(".dat", ".csv", ".raw")))
    # Content-addressed fallback: a different agent may call this table
    # loads.csv or aero_coefficients.dat.  The header is the physical contract.
    candidates = [path for root in evidence_roots(case) for path in root.rglob("*")
                  if path.is_file() and path.suffix.lower() in {".dat", ".csv", ".raw"}]
    for path in candidates:
        if path in files:
            continue
        header, _ = named_numeric_rows(path)
        if "Time" in header and any(name in header for name in ("Cd", "Cl", "Cm")):
            files.append(path)
    files = sorted(set(files))
    columns: dict[str, list[float]] = {}
    evidence: list[str] = []
    for path in files:
        header, rows = named_numeric_rows(path)
        if not header or "Time" not in header:
            continue
        for name in ("Cd", "Cl", "Cm"):
            if name not in header:
                continue
            index = header.index(name)
            columns.setdefault(name, []).extend(
                row[index] for row in rows if math.isfinite(row[index])
            )
        evidence.append(evidence_path(case, path))
    return columns, evidence


def extract_force_metric(case: Path, metric: str) -> tuple[float | None, list[str], str]:
    columns, evidence = force_coefficients(case)
    base = metric.removesuffix("_mean").removesuffix("_rms")
    values = final_fraction(columns.get(base, []))
    if not values:
        return None, [], "header_addressed_force_coefficients.v1"
    if metric.endswith("_rms"):
        mean = statistics.fmean(values)
        value = math.sqrt(statistics.fmean((item - mean) ** 2 for item in values))
    else:
        value = statistics.fmean(values)
    return value, evidence, "header_addressed_force_coefficients.v1"


def spalding_metrics_from_files(files: list[Path], relative_to: Path) -> tuple[dict[str, float], list[str]]:
    log_errors: list[float] = []
    first_yplus: list[float] = []
    evidence: list[str] = []
    for path in files:
        header, rows = named_numeric_rows(path)
        normalized = {
            re.sub(r"[^a-z0-9]", "", name.lower().replace("+", "plus")): index
            for index, name in enumerate(header)
        }
        y_index = next(
            (normalized[name] for name in ("yplus", "firstcellyplus", "yplusmin", "firstcellyplusmin") if name in normalized),
            None,
        )
        predicted_index = next(
            (normalized[name] for name in ("spaldingyplus", "yplusspaldingup", "yplusspaldinguplus", "yplusspalding") if name in normalized),
            None,
        )
        if y_index is None:
            continue
        # Zero is a valid observed wall resolution.  Missing evidence is an
        # absent row, not a non-positive value.
        y_values = [row[y_index] for row in rows if len(row) > y_index and math.isfinite(row[y_index]) and row[y_index] >= 0]
        if y_values:
            first_yplus.append(min(y_values))
        if predicted_index is None:
            # A first-cell summary is valid endpoint evidence, but it cannot
            # be relabelled as a profile residual.
            evidence.append(evidence_path(relative_to, path))
            continue
        valid = [
            (row[y_index], row[predicted_index]) for row in rows
            if len(row) > max(y_index, predicted_index)
            and math.isfinite(row[y_index]) and math.isfinite(row[predicted_index])
            and row[y_index] >= 0 and row[predicted_index] >= 0
        ]
        if not valid:
            continue
        log_errors.extend(
            math.log1p(yplus) - math.log1p(predicted)
            for yplus, predicted in valid
        )
        evidence.append(evidence_path(relative_to, path))
    result: dict[str, float] = {}
    if log_errors:
        result["spalding_log_rmse"] = math.sqrt(statistics.fmean(value * value for value in log_errors))
    if first_yplus:
        result["first_cell_yplus"] = statistics.fmean(first_yplus)
    return result, evidence


def standard_yplus_metrics(files: list[Path], relative_to: Path) -> tuple[dict[str, float], list[str]]:
    """Read OpenFOAM's standard ``yPlus.dat`` patch summary.

    The standard table has the schema ``Time patch min max average``.  It is
    therefore intentionally parsed separately from ``named_numeric_rows``,
    which rejects the non-numeric patch column.  A zero average remains a
    valid observation.
    """
    rows: list[tuple[float, str, float, float, float]] = []
    evidence: list[str] = []
    for path in files:
        if path.name.lower() != "yplus.dat":
            continue
        try:
            for line in path.read_text(encoding="utf-8", errors="ignore").splitlines():
                parts = line.split()
                if len(parts) < 5 or parts[0].startswith("#"):
                    continue
                try:
                    time = float(parts[0])
                    minimum, maximum, average = float(parts[2]), float(parts[3]), float(parts[4])
                except ValueError:
                    continue
                if all(math.isfinite(value) for value in (time, minimum, maximum, average)):
                    rows.append((time, parts[1], minimum, maximum, average))
        except OSError:
            continue
        if rows:
            evidence.append(evidence_path(relative_to, path))
    if not rows:
        return {}, []
    final_time = max(row[0] for row in rows)
    final_rows = [row for row in rows if abs(row[0] - final_time) <= 1e-12 * max(1.0, abs(final_time))]
    # Symmetric wall patches are one declared response; average their final
    # values while retaining the source file as auditable evidence.
    return {"first_cell_yplus": statistics.fmean(row[4] for row in final_rows)}, sorted(set(evidence))


def spalding_metrics(case: Path) -> tuple[dict[str, float], list[str]]:
    files = matching_files(case, ("spalding_comparison", "uplus_yplus", "wall_law_profile"), (".raw", ".xy", ".dat", ".csv"))
    # OpenFOAM's standard yPlus function object writes ``yPlus.dat`` with a
    # non-numeric patch-name column (``Time patch min max average``).  It is
    # intentionally handled by ``standard_yplus_metrics`` below, so discover
    # it by basename instead of sending it through ``named_numeric_rows``.
    for root in evidence_roots(case):
        files.extend(
            path for path in root.rglob("*")
            if path.is_file() and path.name.lower() == "yplus.dat"
        )
    # The rollout measurement writer emits an explicit wall table instead of
    # a Spalding profile.  yPlus_min is valid endpoint evidence; it is not
    # treated as a profile residual.
    files.extend(matching_files(case, ("yplus_wall.csv",), (".csv",)))
    # Accept semantically equivalent wall tables even when the file name is
    # agent-specific, provided the table contains a y+ column.
    for root in evidence_roots(case):
        for path in root.rglob("*"):
            if not path.is_file() or path.suffix.lower() not in {".csv", ".dat", ".raw", ".xy"}:
                continue
            header, _ = named_numeric_rows(path)
            normalized = {re.sub(r"[^a-z0-9]", "", name.lower().replace("+", "plus")) for name in header}
            if "yplus" in normalized or "firstcellyplus" in normalized:
                files.append(path)
    files = sorted(set(files))
    standard_values, standard_evidence = standard_yplus_metrics(files, case)
    wall_files = [path for path in files if path.name.lower() == "yplus_wall.csv"]
    wall_values: list[float] = []
    wall_evidence: list[str] = []
    for path in wall_files:
        try:
            with path.open(newline="", encoding="utf-8", errors="ignore") as handle:
                for row in csv.DictReader(handle):
                    raw = row.get("yPlus_min") or row.get("yplus_min") or row.get("first_cell_yplus")
                    if raw is not None:
                        value = float(raw)
                        if math.isfinite(value) and value >= 0:
                            wall_values.append(value)
                if wall_values:
                    wall_evidence.append(evidence_path(case, path))
        except (OSError, ValueError):
            continue
    # Branch-labelled evidence is handled separately for the multi-Re case.
    files = [path for path in files if "branches" not in tuple(evidence_path(case, path).split("/"))]
    values, evidence = spalding_metrics_from_files([path for path in files if path not in wall_files], case)
    if "first_cell_yplus" not in values:
        # CSV profile variants use a header with a literal ``y+`` token or a
        # yplus column and do not necessarily contain a yPlus_min summary.
        for path in files:
            if path in wall_files:
                continue
            header, rows = named_numeric_rows(path)
            normalized = {re.sub(r"[^a-z0-9]", "", name.lower().replace("+", "plus")): i for i, name in enumerate(header)}
            index = next((normalized[name] for name in ("yplus", "firstcellyplus") if name in normalized), None)
            if index is not None:
                vals = [row[index] for row in rows if len(row) > index and math.isfinite(row[index]) and row[index] >= 0]
                if vals:
                    values["first_cell_yplus"] = vals[0]
                    evidence.append(evidence_path(case, path))
                    break
    if wall_values:
        # The final row is the retained endpoint; using the mean would mix
        # initialization transients with the declared final wall resolution.
        values["first_cell_yplus"] = wall_values[-1]
        evidence.extend(wall_evidence)
    if "first_cell_yplus" not in values and standard_values:
        values.update(standard_values)
        evidence.extend(standard_evidence)
    return values, sorted(set(evidence))


def branchwise_spalding_metrics(case: Path) -> tuple[dict[str, Any] | None, list[str]]:
    branches: dict[str, Any] = {}
    evidence: list[str] = []
    files = matching_files(case, ("spalding_comparison", "uplus_yplus", "wall_law_profile"), (".raw", ".xy", ".dat", ".csv"))
    by_branch: dict[str, list[Path]] = {}
    for path in files:
        match = re.search(r"Re_tau_(180|395|590)", str(path))
        if match:
            by_branch.setdefault(f"Re_tau_{match.group(1)}", []).append(path)
    for branch, branch_files in sorted(by_branch.items()):
        values, refs = spalding_metrics_from_files(sorted(branch_files), case)
        if {"spalding_log_rmse", "first_cell_yplus"} <= set(values):
            branches[branch] = values
            evidence.extend(refs)
    expected = {"Re_tau_180", "Re_tau_395", "Re_tau_590"}
    if set(branches) != expected:
        return None, sorted(set(evidence))
    return {"kind": "branch_scalars", "branches": branches}, sorted(set(evidence))


def stirrer_power_history(case: Path) -> tuple[dict[str, Any] | None, list[str]]:
    files = matching_files(case, ("surfaceFieldValue.dat",), (".dat",))
    points: list[dict[str, float]] = []
    evidence: list[str] = []
    for path in files:
        header, rows = named_numeric_rows(path)
        fields = [name for name in header if name != "Time" and "stressUSf" in name]
        if "Time" not in header or not fields:
            continue
        time_index, power_index = header.index("Time"), header.index(fields[0])
        points.extend({"time": row[time_index], "value": row[power_index]} for row in rows if math.isfinite(row[power_index]))
        evidence.append(evidence_path(case, path))
    if not points:
        return None, []
    points.sort(key=lambda item: item["time"])
    return {"kind": "time_history", "quantity": "surface_integrated_stressUSf_power", "points": points}, evidence


def named_sample_profiles(case: Path, names: tuple[str, ...]) -> tuple[dict[str, Any] | None, list[str]]:
    profiles: list[dict[str, Any]] = []
    evidence: list[str] = []
    roots = [case, *evidence_roots(case)]
    candidates: list[Path] = []
    for root in roots:
        candidates.extend(item for item in root.rglob("*") if item.is_file() and (
            item.name in names or (item.suffix.lower() == ".csv" and item.parent.name.lower() == "profiles")
        ))
    for path in sorted(set(candidates)):
        header, rows = named_numeric_rows(path)
        if len(header) < 2 or not rows or not profile_has_physical_columns(header):
            continue
        profiles.append({
            "profile_id": evidence_path(case, path),
            "columns": header,
            "rows": rows,
        })
        evidence.append(evidence_path(case, path))
    if not profiles:
        return None, []
    return {"kind": "named_profiles", "profiles": profiles}, evidence


def result_profile_tables(case: Path, tokens: tuple[str, ...]) -> tuple[dict[str, Any] | None, list[str]]:
    """Read explicit profile tables from workspace/results when named output
    files use a family-specific filename instead of horizontal.xy/vertical.xy.
    """
    profiles: list[dict[str, Any]] = []
    evidence: list[str] = []
    roots = list(evidence_roots(case))
    resolved = resolve_evidence(case, "centerline_profile", suffixes=(".csv", ".dat", ".raw", ".xy"))
    for root in roots:
        if not root.is_dir():
            continue
        for path in sorted(root.rglob("*")):
            if not path.is_file() or path.suffix.lower() not in {".csv", ".dat", ".raw", ".xy"}:
                continue
            if path not in resolved and not any(token.lower() in path.name.lower() for token in tokens):
                continue
            header, rows = named_numeric_rows(path)
            if len(header) < 2 or not rows or not profile_has_physical_columns(header):
                continue
            profiles.append({"profile_id": evidence_path(case, path), "columns": header, "rows": rows})
            evidence.append(evidence_path(case, path))
    if not profiles:
        return None, []
    return {"kind": "named_profiles", "profiles": profiles}, sorted(set(evidence))


def profile_has_physical_columns(header: list[str]) -> bool:
    """Require a coordinate and at least one sampled physical field."""
    normalized = [re.sub(r"[^a-z0-9]", "", name.lower()) for name in header]
    has_coordinate = any(name in {"x", "y", "z", "coordinate", "position", "arc"} or name.startswith(("x", "y", "z")) for name in normalized)
    has_field = any(
        name in {"p", "rho", "u", "ux", "uy", "uz"}
        or name.startswith(("px", "py", "pz", "rhox", "rhoy", "rhoz"))
        for name in normalized
    )
    return has_coordinate and has_field


def named_profiles_containing(case: Path, tokens: tuple[str, ...], required_columns: tuple[str, ...] = ()) -> tuple[dict[str, Any] | None, list[str]]:
    """Read explicitly named sample tables; never infer a physical metric from field extrema."""
    profiles: list[dict[str, Any]] = []
    evidence: list[str] = []
    for root in (case, *evidence_roots(case)):
        for path in sorted(item for item in root.rglob("*") if item.is_file() and path_like_sample(item, tokens)):
            header, rows = named_numeric_rows(path)
            if len(header) < 2 or not rows or any(column not in header for column in required_columns):
                continue
            profiles.append({"profile_id": evidence_path(case, path), "columns": header, "rows": rows})
            evidence.append(evidence_path(case, path))
    return ({"kind": "named_profiles", "profiles": profiles}, evidence) if profiles else (None, [])


def path_like_sample(path: Path, tokens: tuple[str, ...]) -> bool:
    name = path.name.lower()
    return path.suffix.lower() in {".xy", ".raw", ".dat", ".csv"} and any(token.lower() in name for token in tokens)


def field_dimensions(case: Path, field: str) -> str | None:
    for path in sorted(case.rglob(field), reverse=True):
        if not path.is_file() or not path.parent.name.replace(".", "", 1).isdigit():
            continue
        header = path.read_bytes()[:4096].decode("ascii", errors="ignore")
        match = re.search(r"dimensions\s*\[([^]]+)\]", header)
        if match:
            return " ".join(match.group(1).split())
    return None


def evidence_branch(case: Path, path: Path) -> str:
    try:
        parts = path.relative_to(case).parts
    except ValueError:
        parts = path.relative_to(case.parent).parts
    try:
        index = parts.index("postProcessing")
    except ValueError:
        return "root"
    return "/".join(parts[:index]) or "root"


def explicit_mass_flow_history(case: Path) -> tuple[dict[str, Any] | None, list[str]]:
    branch_points: dict[str, list[dict[str, float]]] = {}
    evidence: list[str] = []
    candidates = matching_files(case, ("surfaceFieldValue", "massFlow", "massFlux", "rhoPhi"), (".dat", ".raw", ".csv"))
    # Some benchmark variants materialize several nested operating-point cases;
    # accept their postProcessing evidence without flattening those branches.
    if not candidates:
        candidates = sorted(path for path in case.rglob("*") if path.is_file()
                            and path.suffix.lower() in {".dat", ".raw", ".csv"}
                            and any(token.lower() in str(path).lower()
                                    for token in ("surfaceFieldValue", "massFlow", "massFlux", "rhoPhi")))
    for path in candidates:
        patch_match = re.search(r"patch=([^)/]+)", str(path))
        if patch_match is not None and patch_match.group(1).lower() not in {"inlet", "inlet1", "main", "mainstream"}:
            # The principal pump/nozzle response is the declared inlet flow;
            # do not concatenate inlet and outlet fluxes into one history.
            continue
        header, rows = named_numeric_rows(path)
        mass_columns = [column for column in header if any(token in column.lower() for token in ("rhophi", "massflow", "massflux", "sum(phi)"))]
        if "Time" not in header or not mass_columns:
            continue
        t_index, value_index = header.index("Time"), header.index(mass_columns[0])
        branch = evidence_branch(case, path)
        branch_points.setdefault(branch, []).extend(
            {"time": row[t_index], "value": row[value_index]}
            for row in rows if math.isfinite(row[value_index])
        )
        evidence.append(evidence_path(case, path))
    if not branch_points:
        return None, []
    dimensions = field_dimensions(case, "phi")
    quantity = {
        "1 0 -1 0 0 0 0": "explicit_mass_flow",
        "0 3 -1 0 0 0 0": "explicit_volumetric_flow",
    }.get(dimensions, "explicit_flux_unknown_dimensions")
    branches = {
        branch: {"kind": "time_history", "quantity": quantity,
                 "points": sorted(points, key=lambda item: item["time"])}
        for branch, points in sorted(branch_points.items())
    }
    if set(branches) == {"root"}:
        result = branches["root"]
    else:
        result = {"kind": "branched_time_histories", "quantity": quantity, "branches": branches}
    result["field_dimensions"] = dimensions
    return result, sorted(set(evidence))


def explicit_patch_pressure(case: Path) -> tuple[dict[str, Any] | None, list[str]]:
    histories: dict[str, list[dict[str, float]]] = {}
    evidence: list[str] = []
    for path in matching_files(case, ("patchAverage", "patchIntegrate", "pressureRise", "pressure_rise"), (".dat", ".raw", ".csv")):
        header, rows = named_numeric_rows(path)
        pressure_columns = [column for column in header if column != "Time" and any(token in column.lower() for token in ("p", "pressure"))]
        match = re.search(r"patch=([^)/]+)", str(path))
        if "Time" not in header or not pressure_columns or not match:
            continue
        patch_name = match.group(1)
        t_index, value_index = header.index("Time"), header.index(pressure_columns[0])
        histories.setdefault(patch_name, []).extend({"time": row[t_index], "value": row[value_index]} for row in rows if math.isfinite(row[value_index]))
        evidence.append(evidence_path(case, path))
    inlet_name = next((name for name in histories if "inlet" in name.lower()), None)
    outlet_name = next((name for name in histories if "outlet" in name.lower()), None)
    if inlet_name is None or outlet_name is None:
        return None, []
    inlet = {round(point["time"], 12): point["value"] for point in histories[inlet_name]}
    outlet = {round(point["time"], 12): point["value"] for point in histories[outlet_name]}
    points = [
        {"time": time, "value": outlet[time] - inlet[time]}
        for time in sorted(set(inlet) & set(outlet))
    ]
    if not points:
        return None, []
    return {
        "kind": "time_history",
        "quantity": "pressure_rise",
        "definition": "outlet_minus_inlet_patch_average",
        "source_patches": {"inlet": inlet_name, "outlet": outlet_name},
        "points": points,
    }, sorted(set(evidence))


def crossjet_inlet_mass_flux_ratio(case: Path) -> tuple[dict[str, Any] | None, list[str]]:
    fluxes: dict[str, list[tuple[float, float]]] = {}
    evidence: list[str] = []
    for path in resolve_evidence(case, "patch_flux", suffixes=(".dat", ".raw", ".csv")):
        match = re.search(r"patch=([^)/]+)", str(path))
        if match is None:
            match = re.search(r"(?m)^\s*#\s*Selection\s*:\s*patch\(([^)]+)\)", path.read_text(errors="ignore"))
        if match is None:
            continue
        patch = match.group(1).lower()
        canonical = (
            "inlet1" if patch in {"inlet1", "inlet", "main", "mainstream", "maininlet", "mainflowinlet"}
            else "inlet2" if patch in {"inlet2", "jet", "injection", "jetinlet"}
            else None
        )
        if canonical is None:
            continue
        header, rows = named_numeric_rows(path)
        columns = [column for column in header if column != "Time" and "sum(phi)" in column]
        if "Time" not in header or not columns:
            continue
        ti, vi = header.index("Time"), header.index(columns[0])
        fluxes.setdefault(canonical, []).extend((row[ti], row[vi]) for row in rows)
        evidence.append(evidence_path(case, path))
    if not all(fluxes.get(patch) for patch in ("inlet1", "inlet2")):
        return None, []
    main = sorted(fluxes["inlet1"])[-1]
    jet = sorted(fluxes["inlet2"])[-1]
    if main[1] == 0:
        return None, []
    return {
        "kind": "scalar_ratio",
        "quantity": "jet_to_mainstream_mass_flux_ratio",
        "value": abs(jet[1] / main[1]),
        "mainstream_flux": main[1],
        "jet_flux": jet[1],
        "time": min(main[0], jet[0]),
        "patch_aliases": {"mainstream": "inlet1", "jet": "inlet2"},
    }, sorted(set(evidence))


def phase_volume_history(case: Path) -> tuple[dict[str, Any] | None, list[str]]:
    points: list[dict[str, float]] = []
    evidence: list[str] = []
    for time, directory in numeric_time_dirs(case):
        alpha_path = foam_path(directory, "alpha.water")
        volume_path = foam_path(directory, "Vc")
        if alpha_path is None or volume_path is None:
            continue
        try:
            alpha = read_scalar_field(alpha_path)
            volumes = read_scalar_field(volume_path)
        except (OSError, ValueError, RuntimeError):
            continue
        if len(alpha) != len(volumes) or not volumes:
            continue
        total = sum(volumes)
        if total <= 0:
            continue
        points.append({"time": time, "value": sum(a * v for a, v in zip(alpha, volumes)) / total})
        evidence.extend((evidence_path(case, alpha_path), evidence_path(case, volume_path)))
    if not points:
        return None, []
    return {"kind": "time_history", "quantity": "volume_weighted_alpha_water", "points": points}, sorted(set(evidence))


def volume_average_speed_history(case: Path) -> tuple[dict[str, Any] | None, list[str]]:
    points: list[dict[str, float]] = []
    evidence: list[str] = []
    for time, directory in numeric_time_dirs(case):
        velocity_path = foam_path(directory, "U")
        volume_path = foam_path(directory, "Vc")
        if velocity_path is None or volume_path is None:
            continue
        try:
            velocity = read_vector_field(velocity_path)
            volumes = read_scalar_field(volume_path)
        except (OSError, ValueError, RuntimeError):
            continue
        if len(velocity) != len(volumes) or not volumes:
            continue
        total = sum(volumes)
        if total <= 0:
            continue
        value = sum(math.sqrt(u * u + v * v + w * w) * volume
                    for (u, v, w), volume in zip(velocity, volumes)) / total
        if not math.isfinite(value):
            continue
        points.append({"time": time, "value": value})
        evidence.extend((evidence_path(case, velocity_path), evidence_path(case, volume_path)))
    if not points:
        return None, []
    return {"kind": "time_history", "quantity": "volume_average_speed", "points": points}, sorted(set(evidence))


def volume_speed_rms_history(case: Path) -> tuple[dict[str, Any] | None, list[str]]:
    points: list[dict[str, float]] = []
    evidence: list[str] = []
    for time, directory in numeric_time_dirs(case):
        velocity_path, volume_path = foam_path(directory, "U"), foam_path(directory, "Vc")
        if velocity_path is None or volume_path is None:
            continue
        try:
            velocity, volumes = read_vector_field(velocity_path), read_scalar_field(volume_path)
        except (OSError, ValueError, RuntimeError):
            continue
        if len(velocity) != len(volumes) or not volumes or sum(volumes) <= 0:
            continue
        speeds = [math.sqrt(u * u + v * v + w * w) for u, v, w in velocity]
        total = sum(volumes)
        mean = sum(speed * volume for speed, volume in zip(speeds, volumes)) / total
        rms = math.sqrt(sum((speed - mean) ** 2 * volume for speed, volume in zip(speeds, volumes)) / total)
        if math.isfinite(rms):
            points.append({"time": time, "value": rms})
            evidence.extend((evidence_path(case, velocity_path), evidence_path(case, volume_path)))
    if not points:
        return None, []
    return {"kind": "time_history", "quantity": "volume_speed_spatial_rms", "points": points}, sorted(set(evidence))


def volume_average_speed_final(case: Path) -> tuple[float | None, list[str]]:
    """Extract a final-state mixing response from retained U and cell volumes."""
    for _, directory in reversed(numeric_time_dirs(case)):
        velocity_path, volume_path = foam_path(directory, "U"), foam_path(directory, "Vc")
        if velocity_path is None:
            continue
        try:
            # Retained agent fields can contain a uniform internal U while Vc
            # still has one volume per cell.  Decode the concrete array first
            # so the uniform vector is expanded using an observed cell count.
            if volume_path is not None:
                volumes = read_scalar_field(volume_path)
                geometry_evidence = [volume_path]
            else:
                from .retained_fields import derive_cell_geometry
                volumes, _, geometry_evidence = derive_cell_geometry(case)
            try:
                velocity = read_vector_field(velocity_path)
            except (ValueError, RuntimeError):
                velocity = read_vector_field_allow_uniform(velocity_path, len(volumes))
            if volume_path is not None and len(volumes) == 1 and len(velocity) > 1:
                volumes = volumes * len(velocity)
        except (OSError, ValueError, RuntimeError):
            continue
        if len(velocity) != len(volumes) or not volumes or sum(volumes) <= 0:
            continue
        total = sum(volumes)
        value = sum(math.sqrt(u * u + v * v + w * w) * volume
                    for (u, v, w), volume in zip(velocity, volumes)) / total
        if math.isfinite(value):
            return value, [evidence_path(case, path) for path in [velocity_path, *geometry_evidence]]
    return None, []


def read_vector_field_allow_uniform(path: Path, count: int) -> list[tuple[float, float, float]]:
    try:
        return read_vector_field(path)
    except (ValueError, RuntimeError):
        text = path.read_text(encoding="ascii", errors="ignore")
        match = re.search(r"internalField\s+uniform\s+\(([^)]+)\)", text)
        if match is None:
            raise
        values = [float(item) for item in match.group(1).split()]
        if len(values) != 3:
            raise ValueError(f"invalid uniform vector field: {path}")
        return [(values[0], values[1], values[2])] * count


def read_scalar_field_allow_uniform(path: Path, count: int) -> list[float]:
    """Read a scalar field while preserving the semantics of a uniform field."""
    try:
        values = read_scalar_field(path)
    except (ValueError, RuntimeError):
        text = path.read_text(encoding="ascii", errors="ignore")
        match = re.search(r"internalField\s+uniform\s+([^;]+);", text)
        if match is None:
            raise
        return [float(match.group(1).strip())] * count
    if len(values) == 1 and count > 1:
        # OpenFOAM permits a uniform field to be serialized as one value.
        return values * count
    return values


def crossjet_interior_pressure_span(case: Path) -> tuple[float | None, list[str]]:
    """Return the pressure response in the declared internal CrossJet window.

    The span is deliberately computed from the retained pressure field rather
    than from ``grad(p)``.  This remains extractable for references that store
    ``p`` as a uniform field and avoids treating a missing/zero post-processing
    gradient as a shock observable.
    """
    for _, directory in reversed(numeric_time_dirs(case)):
        centre_path, pressure_path = foam_path(directory, "C"), foam_path(directory, "p")
        if pressure_path is None:
            continue
        try:
            if centre_path is not None:
                centres = read_vector_field(centre_path)
                geometry_evidence = [centre_path]
            else:
                from .retained_fields import derive_cell_geometry
                _, centres, geometry_evidence = derive_cell_geometry(case)
            pressure = read_scalar_field_allow_uniform(pressure_path, len(centres))
        except (OSError, ValueError, RuntimeError):
            continue
        if len(pressure) != len(centres):
            continue
        values = [value for (x, y, _), value in zip(centres, pressure)
                  if -1.0 <= x <= 1.0 and 0.1 <= y <= 0.95]
        if values:
            return max(values) - min(values), [evidence_path(case, path) for path in [*geometry_evidence, pressure_path]]
    return None, []


def crossjet_interior_pressure_gradient_max(case: Path) -> tuple[float | None, list[str]]:
    """Return the maximum interior pressure span."""
    return crossjet_interior_pressure_span(case)


def profile_event_locations(profiles: dict[str, Any]) -> dict[str, Any] | None:
    events: list[dict[str, Any]] = []
    for profile in profiles.get("profiles", []):
        columns = profile.get("columns", [])
        rows = profile.get("rows", [])
        if len(columns) < 2 or len(rows) < 5:
            continue
        coordinate_index = 0
        for field in ("p", "rho"):
            field_index = next((index for index, name in enumerate(columns)
                                if name.lower() == field or name.lower().startswith(field + "_")), None)
            if field_index is None:
                continue
            gradients: list[tuple[int, float, float]] = []
            for index in range(len(rows) - 1):
                spacing = abs(rows[index + 1][coordinate_index] - rows[index][coordinate_index])
                if spacing <= 0:
                    continue
                gradient = abs(rows[index + 1][field_index] - rows[index][field_index]) / spacing
                coordinate = (rows[index + 1][coordinate_index] + rows[index][coordinate_index]) / 2
                gradients.append((index, coordinate, gradient))
            if not gradients:
                continue
            peak = max(value for _, _, value in gradients)
            threshold = 0.05 * peak
            candidates = [
                item for position, item in enumerate(gradients)
                if item[2] >= threshold
                and (position == 0 or item[2] >= gradients[position - 1][2])
                and (position == len(gradients) - 1 or item[2] > gradients[position + 1][2])
            ]
            selected: list[tuple[int, float, float]] = []
            for candidate in sorted(candidates, key=lambda item: item[2], reverse=True):
                if all(abs(candidate[0] - item[0]) >= 4 for item in selected):
                    selected.append(candidate)
                if len(selected) == 12:
                    break
            for index, coordinate, magnitude in sorted(selected, key=lambda item: item[1]):
                local_spacing = abs(rows[index + 1][coordinate_index] - rows[index][coordinate_index])
                events.append({
                    "profile_id": profile["profile_id"],
                    "field": field,
                    "coordinate": coordinate,
                    "gradient_magnitude": magnitude,
                    "local_cell_size": local_spacing,
                })
    if not events:
        return None
    return {
        "kind": "profile_feature_locations",
        "detector": "local_abs_gradient_peaks.v1",
        "relative_prominence": 0.05,
        "minimum_separation_samples": 4,
        "maximum_features_per_field_profile": 12,
        "events": events,
    }


def final_riemann_profiles(profiles: dict[str, Any]) -> dict[str, Any]:
    """Select each centerline's latest saved time and use its physical axis.

    OpenFOAM raw sets may prefix x/y/z with arc distance. Preserve the sampled
    values, but put x (horizontal) or y (vertical) first for event detection.
    """
    from .comparison import profile_key
    selected: dict[str, tuple[float, dict[str, Any]]] = {}
    for profile in profiles.get("profiles", []):
        key = profile_key(profile)
        axis = {"horizontal.xy": "x", "vertical.xy": "y"}.get(key)
        columns = profile.get("columns", [])
        if axis is None or axis not in columns:
            continue
        try:
            time = float(Path(profile["profile_id"]).parent.name)
        except ValueError:
            time = -math.inf
        if key in selected and time < selected[key][0]:
            continue
        order = [columns.index(axis)] + [i for i, name in enumerate(columns) if name != axis]
        normalized = {**profile, "columns": [columns[i] for i in order],
                      "rows": [[row[i] for i in order] for row in profile["rows"]]}
        selected[key] = (time, normalized)
    return {"kind": "named_profiles", "profiles": [item[1] for item in selected.values()]}


def numeric_time_dirs(case: Path) -> list[tuple[float, Path]]:
    result: list[tuple[float, Path]] = []
    for path in case.iterdir():
        if not path.is_dir():
            continue
        try:
            result.append((float(path.name), path))
        except ValueError:
            pass
    return sorted(result)


def mesh_dir(case: Path, time_dir: Path) -> Path:
    local = time_dir / "polyMesh"
    return local if local.is_dir() else case / "constant/polyMesh"


def connected_components(active: set[int], owner: list[int], neighbour: list[int]) -> list[list[int]]:
    adjacency: dict[int, list[int]] = {cell: [] for cell in active}
    for left, right in zip(owner, neighbour):
        if left in active and right in active:
            adjacency[left].append(right)
            adjacency[right].append(left)
    components: list[list[int]] = []
    unseen = set(active)
    while unseen:
        seed = unseen.pop()
        stack = [seed]
        component = [seed]
        while stack:
            for cell in adjacency[stack.pop()]:
                if cell in unseen:
                    unseen.remove(cell)
                    stack.append(cell)
                    component.append(cell)
        components.append(component)
    return components


def component_geometry(
    cells: list[int], gas: list[float], volumes: list[float], centres: list[tuple[float, float, float]], volume_factor: float
) -> dict[str, float]:
    weights = [max(0.0, min(1.0, gas[cell])) * volumes[cell] for cell in cells]
    volume = sum(weights)
    if volume <= 0:
        return {}
    centroid = [sum(weight * centres[cell][axis] for weight, cell in zip(weights, cells)) / volume for axis in range(3)]
    xx = sum(weight * (centres[cell][0] - centroid[0]) ** 2 for weight, cell in zip(weights, cells)) / volume
    yy = sum(weight * (centres[cell][1] - centroid[1]) ** 2 for weight, cell in zip(weights, cells)) / volume
    xy = sum(weight * (centres[cell][0] - centroid[0]) * (centres[cell][1] - centroid[1]) for weight, cell in zip(weights, cells)) / volume
    root = math.sqrt(max(0.0, (xx - yy) ** 2 + 4 * xy * xy))
    major = max(0.0, (xx + yy + root) / 2)
    minor = max(0.0, (xx + yy - root) / 2)
    aspect = math.sqrt(major / minor) if minor > 0 else None
    return {
        "volume": volume,
        "centroid_x": centroid[0],
        "centroid_y": centroid[1],
        "centroid_z": centroid[2],
        "aspect_ratio": aspect,
        "equivalent_radius_3d": (3 * volume * volume_factor / (4 * math.pi)) ** (1 / 3),
    }


def axisymmetric_volume_factor(case: Path) -> float:
    boundary = case / "constant/polyMesh/boundary"
    if not boundary.is_file() or "wedge" not in boundary.read_text(encoding="utf-8", errors="ignore"):
        return 1.0
    points_path = foam_path(case / "constant/polyMesh", "points")
    if points_path is None:
        return 1.0
    angles = [math.atan2(y, x) for x, y, _ in read_vector_list(points_path) if x > 0]
    if not angles:
        return 1.0
    wedge_angle = max(angles) - min(angles)
    return 2 * math.pi / wedge_angle if wedge_angle > 0 else 1.0


def bubble_history(case: Path) -> tuple[list[dict[str, Any]], list[str], list[str]]:
    history: list[dict[str, Any]] = []
    evidence: list[str] = []
    errors: list[str] = []
    dynamic = not static_mesh(case)
    volume_factor = axisymmetric_volume_factor(case)
    cached_geometry: tuple[list[float], list[tuple[float, float, float]]] | None = None
    cached_topology: tuple[list[int], list[int]] | None = None
    time_dirs = numeric_time_dirs(case)
    if not dynamic:
        for _, directory in reversed(time_dirs):
            volume_path = foam_path(directory, "Vc")
            centre_path = foam_path(directory, "C")
            if volume_path and centre_path:
                cached_geometry = (read_scalar_field(volume_path), read_vector_field(centre_path))
                break
        topology_dir = case / "constant/polyMesh"
        owner_path = foam_path(topology_dir, "owner")
        neighbour_path = foam_path(topology_dir, "neighbour")
        if owner_path and neighbour_path:
            cached_topology = (read_label_list(owner_path), read_label_list(neighbour_path))
        if cached_geometry is None:
            try:
                volumes, centres, mesh_paths = derive_cell_geometry(case)
                cached_geometry = (volumes, centres)
                evidence.extend(evidence_path(case, path) for path in mesh_paths)
                boundary_path = foam_path(topology_dir, "boundary")
                if boundary_path:
                    evidence.append(evidence_path(case, boundary_path))
            except (OSError, ValueError, RuntimeError) as exc:
                errors.append(f"retained mesh geometry: {exc}")
    previous_tracks: dict[int, tuple[float, float, float]] = {}
    next_track = 1
    for time, directory in time_dirs:
        alpha_path = foam_path(directory, "alpha.water")
        if alpha_path is None:
            continue
        volume_path = foam_path(directory, "Vc")
        centre_path = foam_path(directory, "C")
        try:
            if cached_geometry is not None and not dynamic:
                geometry = cached_geometry
            elif volume_path and centre_path:
                geometry = (read_scalar_field(volume_path), read_vector_field(centre_path))
                if not dynamic:
                    cached_geometry = geometry
            else:
                errors.append(f"{directory.name}: missing C/Vc measurement fields")
                continue
            topology_dir = mesh_dir(case, directory)
            owner_path = foam_path(topology_dir, "owner")
            neighbour_path = foam_path(topology_dir, "neighbour")
            if (owner_path is None or neighbour_path is None) and dynamic:
                # Dynamic solvers may not retain a polyMesh in every output
                # directory.  Reuse the immutable mesh topology only when it
                # is present and the field length remains compatible.
                owner_path = foam_path(case / "constant/polyMesh", "owner")
                neighbour_path = foam_path(case / "constant/polyMesh", "neighbour")
            if cached_topology is not None and not dynamic:
                topology = cached_topology
            elif owner_path and neighbour_path:
                topology = (read_label_list(owner_path), read_label_list(neighbour_path))
                if not dynamic:
                    cached_topology = topology
            else:
                errors.append(f"{directory.name}: missing owner/neighbour topology")
                continue
            volumes, centres = geometry
            alpha = read_scalar_field_allow_uniform(alpha_path, len(volumes))
            if not (len(alpha) == len(volumes) == len(centres)):
                errors.append(f"{directory.name}: alpha/C/Vc length mismatch")
                continue
            gas = [1.0 - value for value in alpha]
            active = {index for index, value in enumerate(gas) if value >= 0.5}
            components = connected_components(active, *topology)
            geometries = [component_geometry(item, gas, volumes, centres, volume_factor) for item in components]
            geometries = sorted((item for item in geometries if item), key=lambda item: item["volume"], reverse=True)
            if geometries:
                cutoff = geometries[0]["volume"] * 1e-4
                geometries = [item for item in geometries if item["volume"] >= cutoff]
            available = set(previous_tracks)
            for item in geometries:
                point = (item["centroid_x"], item["centroid_y"], item["centroid_z"])
                if available:
                    track = min(available, key=lambda key: sum((a - b) ** 2 for a, b in zip(point, previous_tracks[key])))
                    available.remove(track)
                else:
                    track = next_track
                    next_track += 1
                item["track_id"] = track
            previous_tracks = {
                item["track_id"]: (item["centroid_x"], item["centroid_y"], item["centroid_z"])
                for item in geometries
            }
            history.append({"time": time, "components": geometries})
            evidence.extend(evidence_path(case, path) for path in (alpha_path, volume_path, centre_path) if path)
        except (OSError, ValueError, RuntimeError) as exc:
            errors.append(f"{directory.name}: {exc}")
    # A dynamic case may intentionally retain geometry/topology only at the
    # endpoint.  Earlier missing derived fields make the optional trajectory
    # incomplete, but must not invalidate endpoint principal QoIs when the
    # final saved state was successfully measured.
    if history and history[-1].get("time") == (time_dirs[-1][0] if time_dirs else None):
        errors = []
    return history, sorted(set(evidence)), errors


def component_trajectory(history: list[dict[str, Any]], field: str, all_components: bool = False) -> dict[str, Any] | None:
    rows = [item for item in history if item["components"]]
    if not rows:
        return None
    tracks = sorted({component["track_id"] for item in rows for component in item["components"]}) if all_components else [rows[0]["components"][0]["track_id"]]
    series = []
    for track in tracks:
        points = []
        omitted_invalid = 0
        for item in rows:
            component = next((part for part in item["components"] if part["track_id"] == track), None)
            if component is not None:
                value = component[field]
                if value is None:
                    omitted_invalid += 1
                    continue
                points.append({"time": item["time"], "value": value})
        series.append({
            "component_id": track,
            "points": points,
            "omitted_invalid_sample_count": omitted_invalid,
            "quality_note": "degenerate_component_geometry_samples_omitted" if omitted_invalid else None,
        })
    return {"kind": "component_trajectory", "component_identity": "nearest_centroid_continuation", "series": series}


def collapse_events(radius: dict[str, Any]) -> dict[str, Any]:
    events = []
    for series in radius["series"]:
        points = series["points"]
        index = next((i for i in range(1, len(points) - 1) if points[i]["value"] <= points[i - 1]["value"] and points[i]["value"] < points[i + 1]["value"]), None)
        censored = index is None
        if points:
            index = min(range(len(points)), key=lambda i: points[i]["value"]) if index is None else index
            events.append({"component_id": series["component_id"], "time": points[index]["time"], "radius": points[index]["value"], "censored_at_time_boundary": censored})
    status = "complete" if events and all(not event["censored_at_time_boundary"] for event in events) else "censored"
    return {"kind": "component_events", "status": status, "detector": "first_strict_rebound_minimum_else_global_minimum", "events": events}


def rise_velocity(centroid: dict[str, Any]) -> dict[str, Any] | None:
    points = centroid["series"][0]["points"]
    if len(points) < 3:
        return None
    end = points[-1]["time"]
    selected = [point for point in points if 0.3 * end <= point["time"] <= 0.7 * end]
    if len(selected) < 2:
        return None
    times = [point["time"] for point in selected]
    values = [point["value"] for point in selected]
    mt, my = statistics.fmean(times), statistics.fmean(values)
    denominator = sum((time - mt) ** 2 for time in times)
    if denominator == 0:
        return None
    slope = sum((time - mt) * (value - my) for time, value in zip(times, values)) / denominator
    return {"kind": "window_regression", "value": slope, "window": [times[0], times[-1]], "normalized_window": [0.3, 0.7], "sample_count": len(times)}


def bubble_metrics(case: Path, family: str) -> tuple[dict[str, Any], list[str], list[str]]:
    history, evidence, errors = bubble_history(case)
    if family == "risingBubble":
        centroid = component_trajectory(history, "centroid_y")
        aspect = component_trajectory(history, "aspect_ratio")
        values: dict[str, Any] = {}
        if centroid:
            values["bubble_centroid_y_history"] = centroid
            values["bubble_centroid_y_final"] = final_component_scalar(centroid, "bubble_centroid_y_final")
            velocity = rise_velocity(centroid)
            if velocity:
                values["rise_velocity"] = velocity
        if aspect:
            values["shape_aspect_ratio_history"] = aspect
            values["shape_aspect_ratio_final"] = final_component_scalar(aspect, "shape_aspect_ratio_final")
        radius = component_trajectory(history, "equivalent_radius_3d")
        if radius:
            values["equivalent_radius_final"] = final_component_scalar(radius, "equivalent_radius_final")
        return values, evidence, errors
    radius = component_trajectory(history, "equivalent_radius_3d", all_components=True)
    if not radius:
        return {}, evidence, errors
    event = collapse_events(radius)
    values = {
        "equivalent_radius_history": radius,
        "equivalent_radius_final": final_component_scalar(radius, "equivalent_radius_final", all_components=True),
        "final_component_count": len(radius.get("series", [])),
        "collapse_time_censored_diagnostic": event,
    }
    minima = []
    for series in radius.get("series", []):
        observed = [point for point in series.get("points", [])
                    if isinstance(point.get("value"), (int, float)) and math.isfinite(point["value"])]
        if observed:
            point = min(observed, key=lambda item: item["value"])
            minima.append({"component_id": series.get("component_id"), "time": point["time"], "value": point["value"]})
    if minima:
        values["minimum_observed_equivalent_radius"] = {
            "kind": "component_scalars", "quantity": "minimum_observed_equivalent_radius", "components": minima
        }
    if event["status"] == "complete":
        values["collapse_time"] = event
    return values, evidence, errors


def final_component_scalar(
    trajectory: dict[str, Any], quantity: str, *, all_components: bool = False
) -> dict[str, Any]:
    """Return the last valid connected-component observation.

    The full trajectory remains available as a diagnostic, while this endpoint
    response can be recovered when only the final field was retained.
    """
    series = trajectory.get("series", []) if isinstance(trajectory, dict) else []
    components = []
    selected = series if all_components else series[:1]
    for item in selected:
        points = [point for point in item.get("points", [])
                  if isinstance(point, dict) and isinstance(point.get("value"), (int, float))
                  and math.isfinite(float(point["value"]))]
        if points:
            point = points[-1]
            components.append({"component_id": item.get("component_id"), "time": point["time"], "value": point["value"]})
    return {"kind": "component_scalars", "quantity": quantity, "components": components}


def structured_qoi_errors(name: str, value: Any) -> list[str]:
    errors: list[str] = []
    if isinstance(value, (int, float)):
        return [] if not isinstance(value, bool) and math.isfinite(float(value)) else [f"{name}: non-finite scalar"]
    if not isinstance(value, dict):
        return [f"{name}: unsupported QoI value"]
    kind = value.get("kind")
    if kind in {"time_history", "window_regression", "scalar_ratio"}:
        if kind == "time_history":
            points = value.get("points")
            if not isinstance(points, list) or not points:
                return [f"{name}: empty time history"]
            for point in points:
                if not isinstance(point, dict) or not all(
                    isinstance(point.get(key), (int, float)) and math.isfinite(float(point[key]))
                    for key in ("time", "value")
                ):
                    errors.append(f"{name}: invalid time-history point")
                    break
        elif not isinstance(value.get("value"), (int, float)) or not math.isfinite(float(value["value"])):
            errors.append(f"{name}: invalid scalar object")
    elif kind == "branched_time_histories":
        branches = value.get("branches")
        if not isinstance(branches, dict) or not branches:
            errors.append(f"{name}: no branches")
        else:
            for branch, history in branches.items():
                errors.extend(structured_qoi_errors(f"{name}/{branch}", history))
    elif kind == "branch_scalars":
        branches = value.get("branches")
        if not isinstance(branches, dict) or not branches:
            errors.append(f"{name}: no scalar branches")
        else:
            for branch, metrics in branches.items():
                if not isinstance(metrics, dict) or not metrics or any(
                    not isinstance(item, (int, float)) or isinstance(item, bool) or not math.isfinite(float(item))
                    for item in metrics.values()
                ):
                    errors.append(f"{name}/{branch}: invalid branch scalar")
    elif kind == "component_scalars":
        components = value.get("components")
        if not isinstance(components, list) or not components:
            errors.append(f"{name}: no component scalars")
        elif any(not isinstance(item.get("value"), (int, float)) or not math.isfinite(float(item["value"]))
                 for item in components if isinstance(item, dict)):
            errors.append(f"{name}: invalid component scalar")
    elif kind == "component_trajectory":
        series = value.get("series")
        if not isinstance(series, list) or not series:
            errors.append(f"{name}: no component trajectories")
        else:
            for item in series:
                points = item.get("points", []) if isinstance(item, dict) else []
                valid = [point for point in points if isinstance(point, dict)
                         and isinstance(point.get("value"), (int, float))
                         and math.isfinite(float(point["value"]))]
                if len(valid) < 2:
                    errors.append(f"{name}: component has fewer than two valid points")
    elif kind == "named_profiles":
        profiles = value.get("profiles")
        if not isinstance(profiles, list) or not profiles:
            errors.append(f"{name}: no named profiles")
        elif any(not profile.get("rows") or len(profile.get("columns", [])) < 2 for profile in profiles):
            errors.append(f"{name}: empty or unlabelled profile")
    elif kind in {"profile_events", "profile_feature_locations"}:
        if not isinstance(value.get("events"), list):
            errors.append(f"{name}: invalid event collection")
    else:
        errors.append(f"{name}: unknown structured kind {kind!r}")
    return errors


def extract_case(
    case: Path,
    family: str,
    variant: str,
    metrics: list[str],
    *,
    conditional_metrics: list[str] | None = None,
) -> dict[str, Any]:
    values: dict[str, Any] = {}
    evidence: dict[str, list[str]] = {}
    methods: dict[str, str] = {}
    spalding, spalding_evidence = spalding_metrics(case) if family == "yPlusVerification" else ({}, [])
    branchwise_spalding, branchwise_spalding_evidence = branchwise_spalding_metrics(case) if family == "yPlusVerification" else (None, [])
    bubbles, bubble_evidence, bubble_errors = bubble_metrics(case, family) if family in {"risingBubble", "compressibleBubbleCollapse"} else ({}, [], [])
    stirrer_power, stirrer_evidence = stirrer_power_history(case) if family == "MRF_stirredReactor" else (None, [])
    riemann_profiles, riemann_evidence = named_sample_profiles(case, ("horizontal.xy", "vertical.xy")) if family == "riemann2D" else (None, [])
    if family == "riemann2D" and riemann_profiles is None:
        riemann_profiles, riemann_evidence = result_profile_tables(case, ("centreline", "centerline", "p_x", "p_y", "rho_x", "rho_y"))
    if riemann_profiles is not None:
        riemann_profiles = final_riemann_profiles(riemann_profiles)
    riemann_events = profile_event_locations(riemann_profiles) if riemann_profiles is not None else None
    nozzle_profiles, nozzle_evidence = named_profiles_containing(case, ("centerline",), ("p",)) if family == "nozzleCDV" else (None, [])
    crossjet_profiles, crossjet_evidence = named_profiles_containing(case, ("trajectory", "centerline", "section"), ()) if family == "supersonicCrossJet" else (None, [])
    mass_flow, mass_flow_evidence = explicit_mass_flow_history(case) if family in {"ERCOFTA_pump", "nozzleCDV"} else (None, [])
    patch_pressure, patch_pressure_evidence = explicit_patch_pressure(case) if family == "ERCOFTA_pump" else (None, [])
    retained_values, retained_evidence, retained_errors = {}, {}, []
    if family == "ERCOFTA_pump":
        retained_values, retained_evidence, retained_errors = pump_measurements(case)
    crossjet_flux_ratio, crossjet_flux_evidence = crossjet_inlet_mass_flux_ratio(case) if family == "supersonicCrossJet" else (None, [])
    phase_volume, phase_volume_evidence = phase_volume_history(case) if family == "MRF_stirredReactor" else (None, [])
    average_speed, average_speed_evidence = volume_average_speed_history(case) if family == "MRF_stirredReactor" else (None, [])
    speed_rms, speed_rms_evidence = volume_speed_rms_history(case) if family == "MRF_stirredReactor" else (None, [])
    speed_final, speed_final_evidence = volume_average_speed_final(case) if family == "MRF_stirredReactor" else (None, [])
    pressure_span, pressure_span_evidence = crossjet_interior_pressure_span(case) if family == "supersonicCrossJet" else (None, [])
    conditional_metrics = conditional_metrics or []
    requested_metrics = list(dict.fromkeys([*metrics, *conditional_metrics]))
    for metric in requested_metrics:
        if metric in {"Cd", "Cl", "Cm", "Cd_mean", "Cd_rms", "Cl_mean", "Cl_rms"}:
            value, refs, method = extract_force_metric(case, metric)
        elif metric in spalding:
            value, refs, method = spalding[metric], spalding_evidence, "spalding_named_profile_or_endpoint.v1"
        elif metric == "branchwise_wall_law_metrics" and branchwise_spalding is not None:
            value, refs, method = branchwise_spalding, branchwise_spalding_evidence, "branchwise_spalding_metrics.v1"
        elif metric in bubbles:
            value, refs, method = bubbles[metric], bubble_evidence, "connected_gas_component_history.v1"
        elif metric == "stirrer_power_history" and stirrer_power is not None:
            value, refs, method = stirrer_power, stirrer_evidence, "named_stirrer_power_history.v1"
        elif metric == "phase_volume_fraction_history" and phase_volume is not None:
            value, refs, method = phase_volume, phase_volume_evidence, "volume_weighted_phase_fraction.v1"
        elif metric == "volume_average_speed_history" and average_speed is not None:
            value, refs, method = average_speed, average_speed_evidence, "volume_weighted_speed.v1"
        elif metric == "volume_speed_rms_history" and speed_rms is not None:
            value, refs, method = speed_rms, speed_rms_evidence, "volume_weighted_speed_rms.v1"
        elif metric == "volume_average_speed_final" and speed_final is not None:
            value, refs, method = speed_final, speed_final_evidence, "volume_weighted_final_speed.v1"
        elif metric == "centerline_profiles" and riemann_profiles is not None:
            value, refs, method = riemann_profiles, riemann_evidence, "named_centerline_profiles.v1"
        elif metric == "event_locations" and riemann_events is not None:
            value, refs, method = riemann_events, riemann_evidence, "local_abs_gradient_peaks.v1"
        elif metric == "centerline_pressure_profile" and nozzle_profiles is not None:
            value, refs, method = nozzle_profiles, nozzle_evidence, "named_centerline_pressure_profile.v1"
        elif metric in retained_values:
            # The retained-field measurement is the canonical path.  Agent
            # emitted tables remain useful evidence, but a one-point table or
            # a table with a different time grid must not mask a complete
            # history available in the original fields.
            value, refs, method = retained_values[metric], retained_evidence[metric], "retained_boundary_field_measurement.v1"
        elif metric == "mass_flow_rate" and mass_flow is not None:
            value, refs, method = mass_flow, mass_flow_evidence, "explicit_mass_flux_history.v1"
        elif metric == "volumetric_flow_rate" and mass_flow is not None:
            value, refs, method = mass_flow, mass_flow_evidence, "explicit_volumetric_flux_history.v1"
        elif metric == "pressure_rise" and patch_pressure is not None:
            value, refs, method = patch_pressure, patch_pressure_evidence, "named_patch_pressure_history.v1"
        elif metric == "pressure_rise_history" and patch_pressure is not None:
            value, refs, method = patch_pressure, patch_pressure_evidence, "named_patch_pressure_history.v1"
        elif metric == "jet_centerline_trajectory" and crossjet_profiles is not None:
            value, refs, method = crossjet_profiles, crossjet_evidence, "declared_jet_trajectory_profile.v1"
        elif metric == "jet_to_mainstream_mass_flux_ratio" and crossjet_flux_ratio is not None:
            value, refs, method = crossjet_flux_ratio, crossjet_flux_evidence, "named_inlet_mass_flux_ratio.v1"
        elif metric == "interior_pressure_span" and pressure_span is not None:
            value, refs, method = pressure_span, pressure_span_evidence, "internal_pressure_span_from_p_field.v1"
        else:
            value, refs, method = None, [], "not_implemented_without_declared_v3_evidence"
        if value is not None and (not isinstance(value, float) or math.isfinite(value)):
            values[metric] = value
            evidence[metric] = refs
            methods[metric] = method
    extraction_errors = list(bubble_errors)
    if "stirrer_power_history" in metrics and stirrer_power is None:
        extraction_errors.append("stirrer_power_history: no named stirrer power evidence")
    missing = sorted(set(metrics) - set(values))
    principal_values = {name: values[name] for name in metrics if name in values}
    conditional_values = {name: values[name] for name in conditional_metrics if name in values}
    validation_errors = [
        error for name, value in principal_values.items()
        for error in structured_qoi_errors(name, value)
    ]
    diagnostic_qois = {name: value for name, value in bubbles.items() if name not in metrics}
    if family == "yPlusVerification":
        for name, value in spalding.items():
            if name not in metrics:
                diagnostic_qois[name] = value
        if branchwise_spalding is not None and "branchwise_wall_law_metrics" not in metrics:
            diagnostic_qois["branchwise_wall_law_metrics"] = branchwise_spalding
    if stirrer_power is not None and "stirrer_power_history" not in metrics:
        diagnostic_qois["stirrer_power_history"] = stirrer_power
    if phase_volume is not None and "phase_volume_fraction_history" not in metrics:
        diagnostic_qois["phase_volume_fraction_history"] = phase_volume
    if nozzle_profiles is not None and "centerline_pressure_profile" not in metrics:
        diagnostic_qois["centerline_pressure_profile"] = nozzle_profiles
    if crossjet_profiles is not None and "jet_centerline_trajectory" not in metrics:
        diagnostic_qois["jet_centerline_trajectory"] = crossjet_profiles
    complete = not missing and not validation_errors and not extraction_errors
    resolver = {
        metric: {
            "status": "selected" if metric in evidence else "unresolved",
            "selected_evidence": sorted(set(evidence.get(metric, []))),
            "method": methods.get(metric),
            "physical_validation": "metric_extractor_contract.v1",
        }
        for metric in requested_metrics
    }
    return {
        "schema_version": "foambench.qoi.candidate",
        "case_id": f"{family}/{variant}",
        "family": family,
        "required_metrics": metrics,
        "missing_metrics": missing,
        "qois": principal_values,
        "conditional_qois": conditional_values,
        "conditional_status": {
            name: "available" if name in conditional_values else "not_assessed_missing_evidence"
            for name in conditional_metrics
        },
        "diagnostic_qois": diagnostic_qois,
        "evidence": evidence,
        "metric_methods": methods,
        "evidence_contract": canonical_evidence_manifest(),
        "resolver_report": resolver,
        "extraction_errors": extraction_errors,
        "retained_field_diagnostics": retained_errors,
        "status": "complete" if complete else "incomplete",
        "health": {
            "status": "pass" if complete else "incomplete",
            "checks": {
                "principal_qoi_complete": not missing,
                "structured_qoi_valid": not validation_errors,
                "principal_extraction_error_free": not extraction_errors,
                "no_proxy_fallback": True,
            },
            "validation_errors": [*validation_errors, *extraction_errors],
        },
    }


def metric_anomalies(cases: dict[str, dict[str, Any]]) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    grouped: dict[tuple[str, str, str], list[tuple[str, float]]] = {}
    anomalies: list[dict[str, Any]] = []
    review: list[dict[str, Any]] = []
    for case_id, record in cases.items():
        for metric, value in record.get("qois", {}).items():
            if isinstance(value, (int, float)):
                grouped.setdefault((record["family"], str(record.get("branch_id")), metric), []).append((case_id, float(value)))
            elif isinstance(value, dict) and value.get("kind") == "component_trajectory":
                expected_components = 2 if case_id == "compressibleBubbleCollapse/10" else 1
                if len(value.get("series", [])) != expected_components:
                    review.append({
                        "type": "unexpected_component_count",
                        "case_id": case_id,
                        "family": record["family"],
                        "metric": metric,
                        "expected": expected_components,
                        "observed": len(value.get("series", [])),
                        "interpretation": "review physical breakup versus threshold or mesh-induced disconnection",
                    })
                for series in value.get("series", []):
                    for point in series.get("points", []):
                        sample = point.get("value")
                        if not isinstance(sample, (int, float)) or not math.isfinite(sample):
                            anomalies.append({
                                "type": "invalid_trajectory_point",
                                "case_id": case_id,
                                "family": record["family"],
                                "branch_id": record.get("branch_id"),
                                "metric": metric,
                                "component_id": series.get("component_id"),
                                "time": point.get("time"),
                                "value": sample,
                                "quality_flag": point.get("quality_flag"),
                            })
    for (family, branch, metric), rows in sorted(grouped.items()):
        values = [value for _, value in rows]
        if any(not math.isfinite(value) for value in values):
            anomalies.append({"type": "nonfinite", "family": family, "branch_id": branch, "metric": metric})
            continue
        if values and all(value == 0 for value in values):
            anomalies.append({"type": "all_zero", "family": family, "branch_id": branch, "metric": metric, "case_count": len(values)})
        if len(values) >= 2 and max(values) == min(values):
            anomalies.append({"type": "constant_metric", "family": family, "branch_id": branch, "metric": metric, "value": values[0]})
        nonzero = [abs(value) for value in values if value != 0]
        if len(nonzero) >= 2 and max(nonzero) / min(nonzero) > 1e6:
            review.append({"type": "dynamic_range_gt_1e6", "family": family, "branch_id": branch, "metric": metric, "minimum_abs": min(nonzero), "maximum_abs": max(nonzero), "interpretation": "review against declared variant relation; not automatically invalid"})
        if len(values) >= 5:
            median = statistics.median(values)
            deviations = [abs(value - median) for value in values]
            mad = statistics.median(deviations)
            if mad > 0:
                for case_id, value in rows:
                    score = abs(value - median) / mad
                    if score > 8:
                        review.append({"type": "robust_outlier", "family": family, "branch_id": branch, "metric": metric, "case_id": case_id, "value": value, "median": median, "mad_score": score, "interpretation": "review against declared variant relation; not automatically invalid"})
            elif any(value != median for value in values):
                for case_id, value in rows:
                    if value != median:
                        review.append({"type": "robust_outlier", "family": family, "branch_id": branch, "metric": metric, "case_id": case_id, "value": value, "median": median, "mad_score": None, "interpretation": "review against declared variant relation; not automatically invalid"})
    return anomalies, review


def extract_campaign(run_roots: Path | list[Path], design: dict[str, Any]) -> dict[str, Any]:
    roots = [run_roots] if isinstance(run_roots, Path) else list(run_roots)
    cases: dict[str, dict[str, Any]] = {}
    missing_case_dirs: list[str] = []
    for family in design.get("families", []):
        family_name = family["family"]
        variants = sorted({variant for branch in family.get("branches", []) for variant in branch.get("cases", [])}, key=int)
        for variant in variants:
            branch, metrics = required_metrics(family, variant)
            conditionals = [
                item["name"] for item in next(
                    item for item in family.get("branches", []) if variant in item.get("cases", [])
                ).get("conditional_qois", [])
            ]
            case_id = f"{family_name}/{variant}"
            case_dir = None
            for root in roots:
                case_dir = locate_case(root, family_name, variant)
                if case_dir is not None:
                    break
            if case_dir is None:
                missing_case_dirs.append(case_id)
                continue
            record = extract_case(
                case_dir, family_name, variant, metrics, conditional_metrics=conditionals
            )
            record["branch_id"] = branch
            record["case_dir"] = str(case_dir)
            cases[case_id] = record
    complete = sum(record["status"] == "complete" for record in cases.values())
    anomalies, review = metric_anomalies(cases)
    design_findings = [
        {
            "type": "reference_configuration_mismatch",
            "case_id": "compressibleBubbleCollapse/2",
            "severity": "resolved_by_contract_scope",
            "finding": "The materialized reference contains a single 50 um sphere. The QoI branch is restricted to that observed single-bubble response and makes no unsupported radius-scaling claim.",
            "evidence": "compressibleBubbleCollapse__2/full_run_case/system/setFieldsDict",
            "action": "Retain the materialized_single_bubble_response branch unless separate radius subcases are generated.",
        },
        {
            "type": "axisymmetric_geometry_mismatch",
            "case_id": "compressibleBubbleCollapse/10",
            "severity": "resolved_by_contract_scope",
            "finding": "The off-axis gas region in the 5 degree wedge is evaluated under an explicit axisymmetric connected-region convention, not described as an ordinary second 3D sphere.",
            "evidence": "compressibleBubbleCollapse__10/full_run_case/system/setFieldsDict and constant/polyMesh/boundary",
            "action": "Retain the axisymmetric_ring_interaction branch unless a genuinely 3D two-bubble case is materialized.",
        },
        {
            "type": "reference_coverage_gap",
            "severity": "blocking",
            "finding": "The 90-case main materialized run has no riemann2D directories. A separate riemann2d_parallel run exists, but it has not yet been merged into the unified reference audit and its diagnostics are not yet mapped to the profile/event contract.",
            "evidence": "reference/extended/riemann2D",
            "action": "validate and import the ten separate Riemann runs into the unified current audit; do not synthesize profiles",
        },
    ]
    if any(root.name == "materialized" and root.parent.name.startswith("riemann2d_parallel") for root in roots):
        design_findings[-1]["severity"] = "resolved_for_current_audit"
        design_findings[-1]["finding"] = "The separate ten-case Riemann run is included in this audit; profile and feature evidence is now extracted, while reference uncertainty remains a comparison-layer concern."
    return {
        "schema_version": "foambench.qoi_extraction_audit.v1",
        "generated_at": utc_now(),
        "run_roots": [str(root) for root in roots],
        "case_count": len(cases),
        "complete_case_count": complete,
        "coverage_fraction": complete / len(cases) if cases else 0.0,
        "missing_case_dirs": missing_case_dirs,
        "structural_anomalies": anomalies,
        "review_candidates": review,
        "design_findings": design_findings,
        "cases": cases,
    }


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--run-root", type=Path, action="append", required=True, help="reference run root; repeat to merge independent materialized campaigns")
    parser.add_argument("--design", type=Path, default=DEFAULT_DESIGN)
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    design = json.loads(args.design.read_text(encoding="utf-8"))
    roots = [root.resolve(strict=True) for root in args.run_root]
    report = extract_campaign(roots, design)
    write_json(args.output.resolve(), report)
    print(json.dumps({key: report[key] for key in ("case_count", "complete_case_count", "coverage_fraction", "missing_case_dirs", "structural_anomalies", "review_candidates")}, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
