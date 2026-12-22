from __future__ import annotations

from pathlib import Path
from typing import Any

from .foam import final_time_dirs
from .foam_field import scan_field
from .foam_io import field_path

SCALAR_FIELDS = (
    "p", "p_rgh", "T", "rho", "nut", "k", "epsilon", "omega", "nuTilda",
    "Qdot", "CH4", "O2", "CO2", "H2O", "N2", "alpha.water", "alpha.air",
    "h", "hTotal",
)
POSITIVE_FIELDS = {"T", "rho", "k", "epsilon", "omega", "nuTilda", "h", "hTotal"}


def final_field_health(case_dir: Path | None) -> dict[str, Any]:
    latest, time_dirs, layout = final_time_dirs(case_dir)
    if not time_dirs:
        return {
            "status": "unavailable",
            "latest_time": latest,
            "checks": {},
            "reason": "no_final_time_directory",
        }
    parsed: list[str] = []
    nonfinite: list[str] = []
    bound_failures: list[str] = []
    parse_errors: dict[str, str] = {}
    bounds: dict[str, dict[str, float]] = {}
    for name in SCALAR_FIELDS:
        paths = [path for time_dir in time_dirs for path in [field_path(time_dir, name)] if path is not None]
        if not paths:
            continue
        records = [scan_field(path, case_dir) for path in paths]
        invalid = [record for record in records if not record.get("parse_ok")]
        if invalid:
            parse_errors[name] = str(invalid[0].get("error") or invalid[0].get("reason") or "internalField is not parseable")
            continue
        if any(not record.get("finite") for record in records):
            nonfinite.append(name)
        extrema = [record.get("internal") for record in records]
        lows = [float(item["min"]) for item in extrema if isinstance(item, dict) and isinstance(item.get("min"), (int, float))]
        highs = [float(item["max"]) for item in extrema if isinstance(item, dict) and isinstance(item.get("max"), (int, float))]
        if not lows or not highs:
            continue
        parsed.append(name)
        low, high = min(lows), max(highs)
        bounds[name] = {"min": low, "max": high}
        if name in POSITIVE_FIELDS and low < -1e-12:
            bound_failures.append(name)
        if name.startswith("alpha.") and (low < -1e-3 or high > 1.0 + 1e-3):
            bound_failures.append(f"{name}_bounds")
    checks = {
        "parsed_fields_finite": not nonfinite and not parse_errors,
        "applicable_field_bounds_valid": not bound_failures,
    }
    return {
        "status": "pass" if all(checks.values()) else "fail",
        "latest_time": latest,
        "layout": layout,
        "checks": checks,
        "parsed_fields": sorted(parsed),
        "nonfinite_fields": sorted(nonfinite),
        "field_bound_failures": sorted(bound_failures),
        "parse_errors": parse_errors,
        "bounds": bounds,
    }
