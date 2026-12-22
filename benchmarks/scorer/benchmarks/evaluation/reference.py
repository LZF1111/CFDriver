from __future__ import annotations

from pathlib import Path

from .models import BenchmarkProfile


def reference_case_dir(profile: BenchmarkProfile, case_id: str) -> Path | None:
    root = profile.reference_run_root
    if root is None or not root.is_dir():
        return None
    safe = case_id.replace("/", "__")
    if profile.dataset in {"basic", "advanced"}:
        candidate = root / profile.dataset / safe / "case"
        return candidate if candidate.is_dir() else None
    parent = root / safe
    for name in ("full_run_case", "case"):
        candidate = parent / name
        if candidate.is_dir():
            return candidate
    return None


def reference_log_paths(profile: BenchmarkProfile, case_id: str) -> tuple[Path, ...]:
    case = reference_case_dir(profile, case_id)
    return tuple(sorted(path for path in case.glob("log.*") if path.is_file())) if case else ()


def reference_statistics(profile: BenchmarkProfile, case_id: str) -> dict | None:
    """Load compact reference diagnostics without a historical simulation tree."""
    import json
    from .numerical import DEFAULT_CONTRACT
    name = profile.numerical_contract.get("reference_statistics_path")
    if not name:
        return None
    path = Path(name)
    if not path.is_absolute():
        path = profile.benchmark_path.parent.parent / path
    data = json.loads(path.read_text(encoding="utf-8"))
    if data.get("parser_contract") != DEFAULT_CONTRACT:
        raise ValueError("Reference statistics parser contract differs from evaluator")
    if case_id not in data["cases"]:
        raise ValueError(f"Missing reference statistics for {case_id}")
    return data["cases"][case_id]
