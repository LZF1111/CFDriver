"""Canonical evidence discovery for the Extended FoamBench contract.

The resolver deliberately separates *where/how an agent writes a file* from
the physical quantity represented by its contents.  Callers still validate
headers, units, time semantics, and dimensions before using a file as QoI
evidence; this module only provides deterministic semantic routing.
"""
from __future__ import annotations

import re
import json
from pathlib import Path
from typing import Any


CANONICAL_ALIASES: dict[str, tuple[str, ...]] = {
    "force_coefficients": ("forcecoeffs", "forcecoefficients", "forcecoefficient", "aerodynamicloads", "aeroloads", "loads"),
    "patch_flux": ("patchflowrate", "patchflow", "massflow", "massflux", "rhophi", "fluxhistory"),
    "patch_pressure": ("patchaverage", "patchintegrate", "pressurerise", "pressuredifference", "patchpressure"),
    "wall_law_profile": ("spaldingcomparison", "uplusyplus", "walllawprofile", "velocityprofile", "wallprofile"),
    "centerline_profile": ("centerline", "centreline", "horizontal", "vertical", "px0", "py0", "rhox0", "rhoy0"),
    "bubble_geometry": ("bubblegeometry", "bubblemetrics", "interfacegeometry"),
}

CONTRACT_VERSION = "foambench.evidence.contract.v1"
CONTRACT_FILE = Path(__file__).resolve().parents[1] / "extended_evidence_contract.json"

# A manifest may use the QoI name instead of the routing kind.  This mapping
# keeps that interface stable while allowing metric extractors to retain their
# own physical validation rules.
METRIC_KINDS = {
    "Cd": "force_coefficients", "Cl": "force_coefficients", "Cm": "force_coefficients",
    "Cd_mean": "force_coefficients", "Cd_rms": "force_coefficients",
    "Cl_mean": "force_coefficients", "Cl_rms": "force_coefficients",
    "first_cell_yplus": "wall_law_profile", "spalding_log_rmse": "wall_law_profile",
    "centerline_profiles": "centerline_profile", "event_locations": "centerline_profile",
    "mass_flow_rate": "patch_flux", "volumetric_flow_rate": "patch_flux",
    "pressure_rise": "patch_pressure", "pressure_rise_history": "patch_pressure",
}


def compact_name(value: str) -> str:
    return re.sub(r"[^a-z0-9]", "", value.lower())


def evidence_roots(case: Path) -> tuple[Path, ...]:
    parent = case.parent
    roots = (
        case / "postProcessing", case / "postprocessing", case / "results", case / "outputs",
        parent / "postProcessing", parent / "postprocessing", parent / "results", parent / "outputs",
        parent / "evidence", parent / "reports",
    )
    return tuple(dict.fromkeys(root for root in roots if root.is_dir()))


def _manifest_paths(case: Path) -> tuple[Path, ...]:
    """Locate the optional agent-emitted manifest without trusting its paths."""
    return tuple(dict.fromkeys((case / "evidence/qoi_manifest.v1.json", case.parent / "evidence/qoi_manifest.v1.json")))


def declared_evidence(case: Path, kind: str) -> list[Path]:
    """Return manifest-declared files for *kind* after path containment checks."""
    paths: list[Path] = []
    accepted_metrics = {kind, *[metric for metric, mapped in METRIC_KINDS.items() if mapped == kind]}
    for manifest_path in _manifest_paths(case):
        try:
            payload = json.loads(manifest_path.read_text(encoding="utf-8"))
        except (OSError, ValueError, TypeError):
            continue
        entries = payload.get("entries", []) if isinstance(payload, dict) else []
        if not isinstance(entries, list):
            continue
        for entry in entries:
            if not isinstance(entry, dict) or entry.get("metric") not in accepted_metrics and entry.get("kind") != kind:
                continue
            raw = entry.get("path")
            if not isinstance(raw, str) or not raw:
                continue
            candidate = (manifest_path.parent.parent / raw).resolve()
            allowed = tuple(root.resolve() for root in evidence_roots(case))
            if candidate.is_file() and any(candidate == root or root in candidate.parents for root in allowed):
                paths.append(candidate)
    return sorted(set(paths))


def resolve_evidence(case: Path, kind: str, *, suffixes: tuple[str, ...] = ()) -> list[Path]:
    """Return files whose path semantically addresses canonical evidence kind.

    This function never parses or promotes a file.  The metric-specific
    extractor remains responsible for schema/header/unit validation.
    """
    aliases = CANONICAL_ALIASES.get(kind, (kind,))
    paths: set[Path] = set(declared_evidence(case, kind))
    for root in evidence_roots(case):
        for path in root.rglob("*"):
            if not path.is_file():
                continue
            if suffixes and path.suffix.lower() not in suffixes:
                continue
            compact = compact_name(str(path))
            if any(compact_name(alias) in compact for alias in aliases):
                paths.add(path)
    return sorted(paths)


def canonical_evidence_manifest() -> dict[str, object]:
    """Machine-readable resolver contract for reports and future agents."""
    fallback = {
        "schema_version": CONTRACT_VERSION,
        "normalization": "lowercase_ascii_alphanumeric_path_matching",
        "kinds": {key: list(value) for key, value in CANONICAL_ALIASES.items()},
        "content_validation": "required_by_metric_extractor",
        "proxy_policy": "semantic routing never authorizes a proxy metric",
    }
    try:
        payload = json.loads(CONTRACT_FILE.read_text(encoding="utf-8"))
    except (OSError, ValueError, TypeError):
        return fallback
    return payload if isinstance(payload, dict) else fallback
