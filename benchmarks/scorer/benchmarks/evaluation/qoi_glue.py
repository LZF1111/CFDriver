#!/usr/bin/env python3
"""Conservative LLM-assisted recovery for incomplete Extended QoI evidence.

The model is an evidence router only.  It selects an existing file/column and
an allow-listed deterministic operation; this module computes the observation
and validates the source locally.  Reference QoI values are never included in
the model packet.
"""
from __future__ import annotations

import copy
import csv
import hashlib
import json
import math
import os
import re
import subprocess
from pathlib import Path
from typing import Any


ROOT = Path(__file__).resolve().parents[2]
GLUE_VERSION = "foambench.qoi_glue.v1"
PLAN_SCHEMA = ROOT / "schemas/qoi_recovery_plan.schema.json"
TABLE_SUFFIXES = {".csv", ".dat", ".raw", ".xy"}
TIME_COLUMN = "Time"
MASS_COLUMNS = {
    "rhophi",
    "massflow",
    "massflux",
    "sumphi",
    "areaintegratephi",
}
EXPECTED_BRANCHES = {"Re_tau_180", "Re_tau_395", "Re_tau_590"}


def _enabled() -> bool:
    return os.environ.get("EVOLUTION_QOI_GLUE", "off").strip().lower() in {
        "1", "true", "on", "yes",
    }


def _model() -> str:
    return (
        os.environ.get("evolution_QOI_GLUE_MODEL")
        or os.environ.get("evolution_EVALUATION_MODEL")
        or "gpt-5.6-terra"
    )


def _reasoning() -> str | None:
    return (
        os.environ.get("evolution_QOI_GLUE_REASONING_EFFORT")
        or os.environ.get("evolution_EVALUATION_REASONING_EFFORT")
        or os.environ.get("evolution_REASONING_EFFORT")
    )


def _timeout() -> float:
    raw = os.environ.get("EVOLUTION_QOI_GLUE_TIMEOUT", "180")
    try:
        return max(5.0, float(raw))
    except ValueError:
        return 180.0


def _normalise(value: str) -> str:
    return re.sub(r"[^a-z0-9]", "", value.lower().replace("+", "plus"))


def _finite(value: Any) -> float | None:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    result = float(value)
    return result if math.isfinite(result) else None


def _safe_source(case_dir: Path, raw: Any) -> Path:
    if not isinstance(raw, str) or not raw or Path(raw).is_absolute():
        raise ValueError("source must be a relative case path")
    source = (case_dir / raw).resolve(strict=True)
    if not source.is_relative_to(case_dir.resolve(strict=True)):
        raise ValueError("source escapes the case directory")
    if not source.is_file():
        raise ValueError("source is not a file")
    return source


def _evidence_path(case_dir: Path, source: Path) -> str:
    return source.relative_to(case_dir.resolve(strict=True)).as_posix()


def _field_dimensions(case_dir: Path, field: str) -> str | None:
    for path in sorted(case_dir.rglob(field), reverse=True):
        if not path.is_file() or not path.parent.name.replace(".", "", 1).isdigit():
            continue
        text = path.read_bytes()[:4096].decode("ascii", errors="ignore")
        match = re.search(r"dimensions\s*\[([^]]+)\]", text)
        if match:
            return " ".join(match.group(1).split())
    return None


def _named_numeric_rows(path: Path) -> tuple[list[str], list[list[float]]]:
    """Read a compatible numeric table without accepting arbitrary prose."""
    headers: list[list[str]] = []
    rows: list[list[float]] = []
    for line in path.read_text(encoding="utf-8", errors="ignore").splitlines():
        stripped = line.strip()
        if not stripped:
            continue
        if stripped.startswith("#"):
            names = stripped[1:].strip().replace(",", " ").replace("\t", " ").split()
            if names:
                headers.append(names)
            continue
        parts = stripped.replace("(", " ").replace(")", " ").replace(",", " ").split()
        if parts and all(re.fullmatch(r"[-+0-9.eE]+", item) for item in parts):
            rows.append([float(item) for item in parts])
        elif not rows and ("," in stripped or "\t" in stripped):
            names = [item.strip() for item in stripped.split(",")] if "," in stripped else stripped.split("\t")
            if names:
                headers.append(names)
    if not rows:
        return [], []
    width = len(rows[0])
    header = next((names for names in reversed(headers) if len(names) == width), [])
    return header, [row for row in rows if len(row) == width]


def _case_fingerprint(case_dir: Path) -> str:
    digest = hashlib.sha256()
    for path in sorted(item for item in case_dir.rglob("*") if item.is_file()):
        relative = path.relative_to(case_dir).as_posix().encode("utf-8")
        digest.update(len(relative).to_bytes(8, "big"))
        digest.update(relative)
        digest.update(path.stat().st_size.to_bytes(8, "big"))
        with path.open("rb") as stream:
            for block in iter(lambda: stream.read(1024 * 1024), b""):
                digest.update(block)
    return digest.hexdigest()


def _inventory(case_dir: Path) -> list[dict[str, Any]]:
    entries: list[dict[str, Any]] = []
    candidates = [item for item in case_dir.rglob("*") if item.is_file()]
    candidates.sort(key=lambda item: (item.suffix.lower() not in TABLE_SUFFIXES, str(item)))
    for path in candidates[:180]:
        relative = path.relative_to(case_dir).as_posix()
        item: dict[str, Any] = {"path": relative, "bytes": path.stat().st_size}
        if path.suffix.lower() in TABLE_SUFFIXES and path.stat().st_size <= 512 * 1024:
            sample = path.read_text(encoding="utf-8", errors="ignore")[:1600]
            item["sample"] = sample
        elif path.name in {"phi", "C", "U", "Vc", "p", "alpha.water"}:
            sample = path.read_bytes()[:4096].decode("ascii", errors="ignore")
            match = re.search(r"dimensions\s*\[([^]]+)\]", sample)
            if match:
                item["dimensions"] = " ".join(match.group(1).split())
        entries.append(item)
    return entries


def build_packet(
    case_dir: Path,
    case_id: str,
    candidate: dict[str, Any],
    comparison: dict[str, Any],
) -> dict[str, Any]:
    """Create the small, reference-free packet supplied to the model."""
    return {
        "schema_version": GLUE_VERSION,
        "case_id": case_id,
        "family": case_id.split("/", 1)[0] if "/" in case_id else case_id,
        "required_metrics": list(candidate.get("required_metrics", [])),
        "missing_metrics": list(candidate.get("missing_metrics", [])),
        "extraction_errors": list(candidate.get("extraction_errors", [])),
        "comparison_status": comparison.get("status"),
        "allowed_operations": {
            "table_time_history": "Read an explicit Time plus one flux column; preserve signed values and phi dimensions.",
            "branch_spalding_table": "Split one labelled table by branch and compute branch wall-law scalars only when yPlus and spaldingYPlus columns exist.",
        },
        "files": _inventory(case_dir),
    }


def _prompt(packet: dict[str, Any]) -> str:
    return (
        "You are a conservative CFD measurement-evidence router.\n"
        "Reference QoI values are unavailable and must not be requested or inferred.\n"
        "Do not calculate or emit QoI numbers. Return only JSON matching the supplied schema.\n"
        "Select an existing file and columns only when they are physically equivalent to a declared principal metric.\n"
        "Use status=unrecoverable when evidence is absent, ambiguous, a proxy, or has the wrong physical quantity.\n"
        "Allowed operations are exactly table_time_history and branch_spalding_table.\n\n"
        "Evidence packet:\n" + json.dumps(packet, ensure_ascii=False, indent=2)
    )


def _cache_path(campaign_root: Path, case_dir: Path, case_id: str, missing: list[str], model: str) -> Path:
    identity = {
        "version": GLUE_VERSION,
        "case_id": case_id,
        "missing": sorted(missing),
        "model": model,
        "fingerprint": _case_fingerprint(case_dir),
    }
    key = hashlib.sha256(json.dumps(identity, sort_keys=True).encode("utf-8")).hexdigest()
    return campaign_root / "cache" / "qoi_glue" / f"{key}.json"


def _write_json(path: Path, value: Any) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = path.with_name(path.name + ".tmp")
    temporary.write_text(json.dumps(value, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    temporary.replace(path)


def _load_cached(path: Path) -> dict[str, Any] | None:
    if not path.is_file():
        return None
    try:
        value = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return None
    return value if isinstance(value, dict) else None


def _run_model(
    case_dir: Path,
    packet: dict[str, Any],
    artifact: Path,
) -> dict[str, Any]:
    from scripts.evolution_adapter_common import codex_exec_command

    model = _model()
    artifact.parent.mkdir(parents=True, exist_ok=True)
    final_message = artifact.with_suffix(".last_message.json")
    trajectory = artifact.with_suffix(".trajectory.jsonl")
    command = codex_exec_command(
        case_dir,
        final_message,
        model,
        output_schema=PLAN_SCHEMA if PLAN_SCHEMA.is_file() else None,
        reasoning_effort=_reasoning(),
        sandbox="read-only",
    )
    try:
        completed = subprocess.run(
            command,
            input=_prompt(packet),
            text=True,
            encoding="utf-8",
            errors="replace",
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            cwd=case_dir,
            timeout=_timeout(),
            check=False,
        )
    except (OSError, subprocess.TimeoutExpired) as exc:
        return {
            "status": "unavailable",
            "model": model,
            "error": str(exc),
            "command": command,
        }
    trajectory.write_text(completed.stdout, encoding="utf-8")
    if completed.returncode != 0:
        return {
            "status": "unavailable",
            "model": model,
            "return_code": completed.returncode,
            "stderr_tail": completed.stderr[-2000:],
            "command": command,
        }
    try:
        plan = json.loads(final_message.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        return {
            "status": "invalid_response",
            "model": model,
            "error": str(exc),
            "stderr_tail": completed.stderr[-2000:],
        }
    if not isinstance(plan, dict):
        return {"status": "invalid_response", "model": model, "error": "plan is not an object"}
    return {
        "status": "received",
        "model": model,
        "return_code": completed.returncode,
        "plan": plan,
        "stderr_tail": completed.stderr[-2000:],
    }


def _validate_mapping(mapping: dict[str, Any], required: set[str]) -> None:
    metric = mapping.get("metric")
    if not isinstance(metric, str) or metric not in required:
        raise ValueError("mapping metric is not a missing principal metric")
    operation = mapping.get("operation")
    if operation not in {"table_time_history", "branch_spalding_table"}:
        raise ValueError("operation is not allow-listed")
    if operation == "table_time_history":
        column = mapping.get("column")
        if not isinstance(column, str) or not column:
            raise ValueError("table_time_history requires a column")
    if operation == "branch_spalding_table":
        if metric != "branchwise_wall_law_metrics":
            raise ValueError("branch_spalding_table has one supported metric")
        if mapping.get("branch_column") != "branch":
            raise ValueError("branch_spalding_table requires a branch column")


def _execute_time_history(case_dir: Path, mapping: dict[str, Any]) -> tuple[dict[str, Any], list[str]]:
    source = _safe_source(case_dir, mapping.get("source"))
    header, rows = _named_numeric_rows(source)
    if TIME_COLUMN not in header:
        raise ValueError("table has no Time column")
    column = str(mapping["column"])
    if column not in header or _normalise(column) not in MASS_COLUMNS:
        raise ValueError("column is not an allow-listed explicit flux column")
    if "inlet" not in str(source).lower() and str(mapping.get("patch", "")).lower() not in {"inlet", "inlet1", "main"}:
        raise ValueError("mass-flow source is not identified as an inlet")
    dimensions = _field_dimensions(case_dir, "phi")
    quantity = {
        "1 0 -1 0 0 0 0": "explicit_mass_flow",
        "0 3 -1 0 0 0 0": "explicit_volumetric_flow",
    }.get(dimensions)
    if quantity is None:
        raise ValueError("phi dimensions are absent or unsupported")
    time_index, value_index = header.index(TIME_COLUMN), header.index(column)
    points = [
        {"time": row[time_index], "value": row[value_index]}
        for row in rows
        if math.isfinite(row[time_index]) and math.isfinite(row[value_index])
    ]
    if not points:
        raise ValueError("table has no finite history points")
    branch = "root"
    parent = source.relative_to(case_dir).parts
    if "postProcessing" in parent:
        branch = "/".join(parent[: parent.index("postProcessing")]) or "root"
    history: dict[str, Any] = {
        "kind": "time_history",
        "quantity": quantity,
        "field_dimensions": dimensions,
        "points": sorted(points, key=lambda item: item["time"]),
    }
    if branch != "root":
        history = {
            "kind": "branched_time_histories",
            "quantity": quantity,
            "field_dimensions": dimensions,
            "branches": {branch: history},
        }
    return history, [_evidence_path(case_dir, source)]


def _csv_rows(path: Path) -> tuple[list[str], list[dict[str, str]]]:
    with path.open(newline="", encoding="utf-8", errors="ignore") as stream:
        reader = csv.DictReader(stream)
        rows = [dict(row) for row in reader if row]
        return list(reader.fieldnames or []), rows


def _execute_branch_spalding(case_dir: Path, mapping: dict[str, Any]) -> tuple[dict[str, Any], list[str]]:
    source = _safe_source(case_dir, mapping.get("source"))
    columns, rows = _csv_rows(source)
    normalised = {_normalise(column): column for column in columns}
    branch_name = normalised.get("branch")
    y_name = normalised.get("yplus")
    predicted_name = normalised.get("spaldingyplus")
    if not branch_name or not y_name or not predicted_name:
        raise ValueError("branch table requires branch, yPlus, and spaldingYPlus columns")
    branches: dict[str, Any] = {}
    for branch in EXPECTED_BRANCHES:
        selected = [row for row in rows if row.get(branch_name) == branch]
        if not selected:
            raise ValueError(f"branch table is missing {branch}")
        errors: list[float] = []
        y_values: list[float] = []
        for row in selected:
            yplus = _finite(float(row[y_name])) if row.get(y_name) else None
            predicted = _finite(float(row[predicted_name])) if row.get(predicted_name) else None
            if yplus is None or predicted is None or yplus < 0 or predicted < 0:
                continue
            y_values.append(yplus)
            errors.append(math.log1p(yplus) - math.log1p(predicted))
        if not errors or not y_values:
            raise ValueError(f"branch {branch} has no finite wall-law rows")
        branches[branch] = {
            "first_cell_yplus": min(y_values),
            "spalding_log_rmse": math.sqrt(sum(item * item for item in errors) / len(errors)),
        }
    return {"kind": "branch_scalars", "branches": branches}, [_evidence_path(case_dir, source)]


def apply_plan(
    case_dir: Path,
    candidate: dict[str, Any],
    plan: dict[str, Any],
) -> tuple[dict[str, Any], dict[str, Any]]:
    """Apply a validated plan; any ambiguity leaves the candidate unchanged."""
    if plan.get("status") != "recoverable":
        return copy.deepcopy(candidate), {"status": str(plan.get("status", "unrecoverable")), "reason": plan.get("reason")}
    mappings = plan.get("mappings")
    required = set(candidate.get("missing_metrics", []))
    if not isinstance(mappings, list) or not mappings:
        return copy.deepcopy(candidate), {"status": "invalid_plan", "reason": "recoverable plan has no mappings"}
    result = copy.deepcopy(candidate)
    selected: dict[str, Any] = {}
    try:
        for mapping in mappings:
            if not isinstance(mapping, dict):
                raise ValueError("mapping is not an object")
            _validate_mapping(mapping, required)
            metric = str(mapping["metric"])
            if metric in selected:
                raise ValueError(f"duplicate mapping for {metric}")
            if mapping["operation"] == "table_time_history":
                value, evidence = _execute_time_history(case_dir, mapping)
                method = "qoi_glue.table_time_history.v1"
            else:
                value, evidence = _execute_branch_spalding(case_dir, mapping)
                method = "qoi_glue.branch_spalding_table.v1"
            selected[metric] = {"value": value, "evidence": evidence, "method": method}
    except (OSError, ValueError, TypeError, KeyError) as exc:
        return copy.deepcopy(candidate), {"status": "rejected", "reason": str(exc), "plan": plan}
    qois = result.setdefault("qois", {})
    evidence = result.setdefault("evidence", {})
    methods = result.setdefault("metric_methods", {})
    resolver = result.setdefault("resolver_report", {})
    for metric, item in selected.items():
        qois[metric] = item["value"]
        evidence[metric] = item["evidence"]
        methods[metric] = item["method"]
        resolver[metric] = {
            "status": "selected",
            "selected_evidence": item["evidence"],
            "method": item["method"],
            "physical_validation": "qoi_glue.allowlisted_operation.v1",
        }
    required_metrics = list(result.get("required_metrics", []))
    missing = sorted(set(required_metrics) - set(qois))
    result["missing_metrics"] = missing
    extraction_errors = list(result.get("extraction_errors", []))
    result["status"] = "complete" if not missing and not extraction_errors else "incomplete"
    health = result.setdefault("health", {})
    health["status"] = "pass" if not missing and not extraction_errors else "incomplete"
    checks = health.setdefault("checks", {})
    checks["principal_qoi_complete"] = not missing
    checks["principal_extraction_error_free"] = not extraction_errors
    return result, {
        "status": "recovered_complete" if not missing and not extraction_errors else "recovered_partial",
        "metrics": sorted(selected),
        "evidence": {metric: item["evidence"] for metric, item in selected.items()},
        "methods": {metric: item["method"] for metric, item in selected.items()},
        "plan": plan,
    }


def recover_with_llm(
    case_dir: Path,
    case_id: str,
    candidate: dict[str, Any],
    comparison: dict[str, Any],
    campaign_root: Path,
) -> tuple[dict[str, Any], dict[str, Any]]:
    """Recover one incomplete candidate, with one cached model call at most."""
    if not _enabled():
        return copy.deepcopy(candidate), {"status": "disabled", "version": GLUE_VERSION}
    missing = list(candidate.get("missing_metrics", []))
    if not missing:
        return copy.deepcopy(candidate), {"status": "not_needed", "version": GLUE_VERSION}
    model = _model()
    artifact = _cache_path(campaign_root, case_dir, case_id, missing, model)
    cached = _load_cached(artifact)
    if cached is None:
        packet = build_packet(case_dir, case_id, candidate, comparison)
        cached = _run_model(case_dir, packet, artifact)
        cached["version"] = GLUE_VERSION
        cached["case_id"] = case_id
        cached["missing_metrics"] = sorted(missing)
        _write_json(artifact, cached)
    plan = cached.get("plan") if isinstance(cached.get("plan"), dict) else {"status": cached.get("status", "unavailable")}
    recovered, detail = apply_plan(case_dir, candidate, plan)
    detail.update({
        "version": GLUE_VERSION,
        "artifact": str(artifact),
        "model": cached.get("model", model),
        "execution_status": cached.get("status"),
    })
    return recovered, detail
