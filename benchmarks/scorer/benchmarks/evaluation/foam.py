from __future__ import annotations

import re
from pathlib import Path

from .foam_io import read_text

NUMBER = r"[-+]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][-+]?\d+)?"
TIME_RE = re.compile(rf"(?m)^\s*Time\s*=\s*({NUMBER})\s*s?\s*$")
FATAL_RE = re.compile(
    r"FOAM FATAL (?:ERROR|IO ERROR)|(?m:^\s*(?:Floating point exception|Segmentation fault)(?:\s|$))",
    re.I,
)
NONFINITE_RE = re.compile(r"(?<![A-Za-z])[-+]?(?:nan|inf(?:inity)?)(?![A-Za-z])", re.I)


def final_time_dirs(case_dir: Path | None) -> tuple[float | None, list[Path], str]:
    if case_dir is None or not case_dir.is_dir():
        return None, [], "missing"
    values: list[tuple[float, Path]] = []
    for path in case_dir.iterdir():
        if not path.is_dir():
            continue
        try:
            value = float(path.name)
        except ValueError:
            continue
        if value > 0:
            values.append((value, path))
    if values:
        latest = max(value for value, _ in values)
        return latest, [path for value, path in values if value == latest], "reconstructed"
    processors = sorted(
        (path for path in case_dir.iterdir() if path.is_dir() and re.fullmatch(r"processor\d+", path.name)),
        key=lambda path: int(path.name[9:]),
    )
    processor_times = []
    for processor in processors:
        found = []
        for path in processor.iterdir():
            if not path.is_dir():
                continue
            try:
                value = float(path.name)
            except ValueError:
                continue
            if value > 0:
                found.append((value, path))
        processor_times.append(sorted(found))
    if processors and all(processor_times):
        common = set(value for value, _ in processor_times[0])
        for values in processor_times[1:]:
            common.intersection_update(value for value, _ in values)
        if not common:
            return None, [], "missing"
        latest = max(common)
        selected = [
            next(path for value, path in values if value == latest)
            for values in processor_times
        ]
        return latest, selected, "decomposed"
    return None, [], "missing"


def latest_time_dir(case_dir: Path | None) -> tuple[float | None, Path | None]:
    latest, directories, _ = final_time_dirs(case_dir)
    return latest, directories[0] if directories else None


def read_logs(paths: tuple[Path, ...] | list[Path]) -> str:
    return "\n".join(read_text(path) for path in paths if path.is_file())


def normal_end(log_text: str) -> bool:
    return re.search(r"(?m)^\s*End\s*$", log_text) is not None


def converged_early(log_text: str) -> bool:
    return re.search(r"solution converged|convergence criterion satisfied", log_text, re.I) is not None


def final_log_time(log_text: str) -> float | None:
    values = [float(match.group(1)) for match in TIME_RE.finditer(log_text)]
    return values[-1] if values else None
