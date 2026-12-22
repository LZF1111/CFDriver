from __future__ import annotations

from pathlib import Path
from typing import Any

from ..io import read_object


def formal_records(workspace: Path) -> tuple[Path, ...]:
    paths: list[Path] = []
    workflow_path = workspace / "workflow.json"
    if workflow_path.is_file():
        workflow = read_object(workflow_path)
        refs = workflow.get("artifacts", {}).get("run_records", [])
        for ref in refs if isinstance(refs, list) else []:
            if isinstance(ref, str):
                paths.append(workspace / ref)
    paths.extend(workspace.glob("runs/formal-*/run_record.json"))
    unique = {path.resolve() for path in paths if path.is_file()}
    return tuple(sorted(unique))


def successful_formal_records(paths: tuple[Path, ...]) -> tuple[Path, ...]:
    successful = []
    for path in paths:
        record = read_object(path)
        if record.get("mode") == "formal" and record.get("terminal_status") == "succeeded":
            successful.append(path)
    return tuple(successful)


def logs_from_records(workspace: Path, records: tuple[Path, ...]) -> tuple[Path, ...]:
    logs: list[Path] = []
    for path in records:
        record = read_object(path)
        for command in record.get("commands", []) if isinstance(record.get("commands"), list) else []:
            if not isinstance(command, dict):
                continue
            for key in ("stdout_ref", "stderr_ref"):
                ref = command.get(key)
                if isinstance(ref, str):
                    candidate = workspace / ref
                    if candidate.is_file():
                        logs.append(candidate.resolve())
    return tuple(dict.fromkeys(logs))


def token_usage(manifest: dict[str, Any]) -> dict[str, Any]:
    usage = manifest.get("token_usage")
    if isinstance(usage, dict):
        return dict(usage)
    attempts = manifest.get("attempts")
    if isinstance(attempts, list) and attempts and isinstance(attempts[-1], dict):
        usage = attempts[-1].get("token_usage")
    return dict(usage) if isinstance(usage, dict) else {}


def duration(manifest: dict[str, Any]) -> float | None:
    value = manifest.get("duration_seconds")
    if isinstance(value, (int, float)):
        return float(value)
    process = manifest.get("process")
    if isinstance(process, dict) and isinstance(process.get("duration_seconds"), (int, float)):
        return float(process["duration_seconds"])
    attempts = manifest.get("attempts")
    values = [
        float(item["duration_seconds"])
        for item in attempts if isinstance(attempts, list) and isinstance(item, dict)
        and isinstance(item.get("duration_seconds"), (int, float))
    ] if isinstance(attempts, list) else []
    return sum(values) if values else None
