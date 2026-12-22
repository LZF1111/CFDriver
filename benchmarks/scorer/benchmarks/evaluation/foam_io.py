"""Small shared OpenFOAM file helpers used by evaluators and CLI extractors."""
from __future__ import annotations

import gzip
import math
from pathlib import Path


def read_text(path: Path) -> str:
    try:
        if path.suffix == ".gz":
            with gzip.open(path, "rt", encoding="utf-8", errors="ignore") as stream:
                return stream.read()
        return path.read_text(encoding="utf-8", errors="replace")
    except OSError:
        return ""


def field_path(time_dir: Path | None, name: str) -> Path | None:
    if time_dir is None:
        return None
    for candidate in (time_dir / name, time_dir / f"{name}.gz"):
        if candidate.is_file():
            return candidate
    return None


def magnitude(values: list[tuple[float, float, float]]) -> list[float]:
    return [math.sqrt(x * x + y * y + z * z) for x, y, z in values]
