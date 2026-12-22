from __future__ import annotations

import math
import re
from pathlib import Path
from typing import Any

from .foam_io import read_text


def numerical_scheme(case_dir: Path) -> str:
    block = re.search(r"ddtSchemes\s*\{(?P<body>.*?)\}", read_text(case_dir / "system/fvSchemes"), re.S)
    default = re.search(r"\bdefault\s+([^;\s]+)", block.group("body")) if block else None
    return default.group(1) if default else "unknown"


def steady_plateau(
    qois: dict[str, Any],
    baseline_spans: dict[str, float] | None = None,
    *,
    final_window_fraction: float = 0.2,
    minimum_snapshots: int = 3,
) -> dict[str, Any]:
    metrics = {}
    passed = True
    for name, value in sorted(qois.items()):
        if not isinstance(value, dict) or value.get("kind") != "time_history":
            continue
        points = value.get("points", [])
        samples = [float(point["value"]) for point in points if isinstance(point, dict)
                   and isinstance(point.get("value"), (int, float))]
        if len(samples) < minimum_snapshots:
            metrics[name] = {"status": "fail", "sample_count": len(samples), "expected_minimum": minimum_snapshots}
            passed = False
            continue
        count = max(minimum_snapshots, math.ceil(len(samples) * final_window_fraction))
        selected = samples[-count:]
        span = (max(selected) - min(selected)) / max(abs(selected[-1]), 1e-12)
        limit = max(0.02, (baseline_spans or {}).get(name, 0.0) * 2.0)
        ok = span <= limit
        metrics[name] = {"status": "pass" if ok else "fail", "relative_span": span,
                         "limit": limit, "sample_count": count}
        passed = passed and ok
    return {
        "status": "pass" if metrics and passed else "fail" if metrics else "not_applicable",
        "applicable": bool(metrics),
        "metrics": metrics,
    }
