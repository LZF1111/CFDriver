from __future__ import annotations

from pathlib import Path
from typing import Any

from .basic_advanced import extract


def extract_field_candidate(
    case_dir: Path,
    case_id: str,
    requested_metrics: list[str],
    *,
    required_metrics: list[str] | None = None,
    log_paths: list[Path] | None = None,
) -> dict[str, Any]:
    return extract(
        case_dir,
        case_id,
        requested_metrics,
        required_metrics=required_metrics,
        log_paths=log_paths,
    )
