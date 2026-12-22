from __future__ import annotations

import re
import subprocess
from concurrent.futures import ThreadPoolExecutor, as_completed
from pathlib import Path
from typing import Any

from .foam import read_text
from .adapters import create_adapter
from .execution import evaluate_execution
from .io import write_json
from .models import BenchmarkProfile, CaseArtifact
from .profiles import expected_completion_time, load_assets


WRITE_FORMAT_RE = re.compile(r"(?m)^\s*writeFormat\s+(ascii|binary)\s*;")


def _patch_names(case_dir: Path) -> set[str]:
    boundary = case_dir / "constant" / "polyMesh" / "boundary"
    if not boundary.is_file():
        return set()
    text = boundary.read_text(encoding="utf-8", errors="ignore")
    return set(re.findall(r"(?m)^\s*([A-Za-z_][A-Za-z0-9_]*)\s*\n\s*\{", text))


def _run(command: list[str], log: Any, timeout: int) -> dict[str, Any]:
    try:
        completed = subprocess.run(
            command,
            stdout=log,
            stderr=subprocess.STDOUT,
            check=False,
            text=True,
            timeout=timeout,
        )
        return {"command": command, "return_code": completed.returncode, "timed_out": False}
    except subprocess.TimeoutExpired:
        return {"command": command, "return_code": None, "timed_out": True}
    except OSError as exc:
        return {"command": command, "return_code": 127, "timed_out": False, "error": str(exc)}


def prepare_case(artifact: CaseArtifact, output_root: Path) -> dict[str, Any]:
    case_dir = artifact.case_dir
    if case_dir is None:
        return {"case_id": artifact.case_id, "status": "skipped", "reason": "case_directory_missing"}
    case_output = output_root / artifact.family / artifact.variant
    case_output.mkdir(parents=True, exist_ok=True)
    log_path = case_output / "preparation.log"
    records: list[dict[str, Any]] = []
    control_path = case_dir / "system" / "controlDict"
    original_format_match = WRITE_FORMAT_RE.search(read_text(control_path))
    original_format = original_format_match.group(1) if original_format_match else None
    functions = ["writeCellCentres", "writeCellVolumes", "vorticity"]
    # Sampling is measurement-only and deterministic when the candidate has
    # explicitly declared the benchmark's system/sample dictionary.  Do not
    # invent sample coordinates for cases that did not provide this contract.
    if (case_dir / "system" / "sample").is_file():
        functions.append("sample")
    patches = _patch_names(case_dir)
    if artifact.family == "supersonicCrossJet":
        # Patch names vary between the fixed reference (inlet1/inlet2) and
        # agent cases (inlet/jet).  Resolve only semantically named patches.
        selected = sorted(name for name in patches if any(token in name.lower() for token in ("inlet", "jet")))
        functions.extend(f"patchFlowRate(phi,patch={name})" for name in selected)
    elif artifact.family in {"ERCOFTA_pump", "nozzleCDV"}:
        selected = sorted(name for name in patches if any(token in name.lower() for token in ("inlet", "outlet")))
        functions.extend(f"patchFlowRate(phi,patch={name})" for name in selected)
        functions.extend(f"patchAverage(p,patch={name})" for name in selected)
    with log_path.open("w", encoding="utf-8") as log:
        for function_name in functions:
            command = ["foamPostProcess", "-case", str(case_dir), "-func", function_name]
            # Preparation is intentionally endpoint-only.  A single retained
            # endpoint cannot support a transient-history claim, so histories
            # remain diagnostic unless the candidate already saved them.
            command.append("-latestTime")
            record = _run(command, log, 300)
            record["required"] = function_name != "sample"
            records.append(record)
        if original_format == "binary":
            set_ascii = [
                "foamDictionary", "-case", str(case_dir), "system/controlDict",
                "-entry", "writeFormat", "-set", "ascii",
            ]
            restore = [
                "foamDictionary", "-case", str(case_dir), "system/controlDict",
                "-entry", "writeFormat", "-set", "binary",
            ]
            record = _run(set_ascii, log, 60)
            record["required"] = True
            records.append(record)
            try:
                record = _run([
                    "foamFormatConvert", "-case", str(case_dir), "-latestTime",
                ], log, 300)
                record["required"] = True
                records.append(record)
            finally:
                record = _run(restore, log, 60)
                record["required"] = True
                records.append(record)
    failed = [
        record for record in records
        if record.get("required", True) and record.get("return_code") != 0
    ]
    optional_failures = [
        record for record in records
        if not record.get("required", True) and record.get("return_code") != 0
    ]
    result = {
        "case_id": artifact.case_id,
        "case_dir": str(case_dir),
        "status": "pass" if not failed else "fail",
        "role": "measurement_only",
        "original_write_format": original_format,
        "log": str(log_path),
        "commands": records,
        "optional_failures": optional_failures,
    }
    write_json(case_output / "preparation.json", result)
    return result


def prepare_cases(artifacts: list[CaseArtifact], output_root: Path, jobs: int) -> dict[str, Any]:
    output_root.mkdir(parents=True, exist_ok=True)
    records = []
    with ThreadPoolExecutor(max_workers=max(1, jobs)) as executor:
        futures = {executor.submit(prepare_case, artifact, output_root): artifact for artifact in artifacts}
        for future in as_completed(futures):
            artifact = futures[future]
            try:
                records.append(future.result())
            except Exception as exc:
                records.append({"case_id": artifact.case_id, "status": "error", "error": str(exc)})
    records.sort(key=lambda record: record["case_id"])
    report = {
        "role": "measurement_only",
        "case_count": len(records),
        "pass_count": sum(record["status"] == "pass" for record in records),
        "fail_count": sum(record["status"] != "pass" for record in records),
        "cases": records,
    }
    write_json(output_root / "preparation_summary.json", report)
    return report


def prepare_campaign(
    profile: BenchmarkProfile,
    *,
    adapter_name: str,
    run_root: Path,
    output_root: Path,
    jobs: int = 1,
) -> dict[str, Any]:
    """Prepare derived field QoIs for execution-complete field campaigns."""
    if profile.extractor not in {"field", "extended"}:
        raise ValueError("preparation is only applicable to field and Extended QoI profiles")
    benchmark, references = load_assets(profile)
    artifacts = create_adapter(adapter_name, run_root, profile).discover()
    eligible = []
    for case_id, artifact in artifacts.items():
        reference = references.get(case_id)
        if reference is None:
            continue
        execution = evaluate_execution(
            artifact, expected_completion_time(benchmark[case_id], reference)
        )
        if execution["status"] == "pass":
            eligible.append(artifact)
    return prepare_cases(eligible, output_root, jobs)
