from __future__ import annotations

import re
import subprocess
from pathlib import Path
from typing import Any

from .foam import FATAL_RE, NUMBER, read_text


def parse_mesh_log(text: str, *, source: str) -> dict[str, Any]:
    failed_values = [int(value) for value in re.findall(r"Failed\s+(\d+)\s+mesh checks", text, re.I)]
    min_volumes = [float(value) for value in re.findall(rf"Min volume\s*=\s*({NUMBER})", text)]
    markers = {
        "fatal": FATAL_RE.search(text) is not None,
        "non_positive_cell_volume": min(min_volumes, default=float("inf")) <= 0,
        "negative_or_zero_volume": re.search(r"(?:negative|zero)\s+(?:cell\s+)?volumes?", text, re.I) is not None,
        "illegal_face": re.search(r"illegal\s+faces?", text, re.I) is not None,
        "open_cell": re.search(r"open\s+cells?", text, re.I) is not None,
        "non_manifold": re.search(r"non[- ]manifold", text, re.I) is not None,
    }
    available = "Mesh OK." in text or bool(failed_values) or bool(min_volumes)
    hard_failure = any(markers.values()) or max(failed_values, default=0) > 0
    return {
        "status": "unavailable" if not available else "fail" if hard_failure else "pass",
        "source": source,
        "failed_mesh_checks": max(failed_values, default=0),
        "min_volume": min(min_volumes) if min_volumes else None,
        "critical_markers": markers,
    }


def mesh_evidence(log_paths: tuple[Path, ...]) -> dict[str, Any]:
    selected = [
        path for path in log_paths
        if "checkmesh" in path.name.lower() or "checkMesh" in read_text(path)[:4096]
    ]
    text = "\n".join(read_text(path) for path in selected)
    return parse_mesh_log(text, source=",".join(str(path) for path in selected))


def run_check_mesh(case_dir: Path | None, timeout: float = 120.0) -> dict[str, Any]:
    if case_dir is None:
        return {"status": "unavailable", "source": "read_only_replay", "reason": "case_directory_missing"}
    command = ["checkMesh", "-case", str(case_dir), "-allTopology", "-allGeometry", "-noFunctionObjects"]
    try:
        completed = subprocess.run(command, capture_output=True, text=True, check=False, timeout=timeout)
    except (OSError, subprocess.TimeoutExpired) as exc:
        return {"status": "fail", "source": "read_only_replay", "command": command, "error": str(exc)}
    result = parse_mesh_log(completed.stdout + "\n" + completed.stderr, source="read_only_replay")
    result.update({"command": command, "return_code": completed.returncode})
    if completed.returncode != 0:
        result["status"] = "fail"
    return result
