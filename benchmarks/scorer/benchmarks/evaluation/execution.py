from __future__ import annotations

from typing import Any

from .adapters.common import successful_formal_records
from .foam import FATAL_RE, converged_early, final_log_time, latest_time_dir, normal_end, read_logs
from .models import CaseArtifact


def evaluate_execution(artifact: CaseArtifact, expected_time: float | None) -> dict[str, Any]:
    case_dir = artifact.case_dir
    latest, _ = latest_time_dir(case_dir)
    logs = artifact.solver_logs
    text = read_logs(logs)
    log_time = final_log_time(text)
    successful = successful_formal_records(artifact.formal_run_records)
    requires_formal_record = (
        artifact.workspace_dir is not None
        and artifact.manifest.get("agent_mode") != "coding-only"
        and artifact.manifest.get("domain_assets_enabled") is not False
    )
    manifest_status = str(artifact.manifest.get("status", ""))
    timed_out = bool(artifact.manifest.get("timed_out")) or manifest_status == "timed_out"
    process_ok = artifact.manifest.get("return_code") in {None, 0}
    observed_time = max(value for value in (latest, log_time) if value is not None) if any(
        value is not None for value in (latest, log_time)
    ) else None
    reached = observed_time is not None and (
        expected_time is None
        or observed_time >= expected_time - max(1e-12, abs(expected_time) * 1e-9)
        or converged_early(text)
    )
    checks = {
        "case_directory_exists": bool(case_dir and case_dir.is_dir()),
        "control_dict_exists": bool(case_dir and (case_dir / "system" / "controlDict").is_file()),
        "agent_not_timed_out": not timed_out,
        "agent_process_succeeded": process_ok,
        "formal_run_succeeded": bool(successful) if requires_formal_record else True,
        "solver_log_exists": bool(logs),
        "no_fatal_log_marker": FATAL_RE.search(text) is None,
        "latest_time_exists": latest is not None,
        "stop_condition_reached": reached,
    }
    # Some retained run records omit the literal OpenFOAM "End" line from the
    # selected stdout ref. Keep it as evidence rather than a hard requirement.
    evidence = {
        "normal_end_marker": normal_end(text),
        "converged_early_marker": converged_early(text),
        "formal_run_records": [str(path) for path in successful],
        "solver_logs": [str(path) for path in logs],
    }
    failed = [name for name, passed in checks.items() if not passed]
    return {
        "schema_version": "foambench.execution.v2",
        "status": "pass" if not failed else "fail",
        "expected_latest_time": expected_time,
        "candidate_latest_time": latest,
        "candidate_final_log_time": log_time,
        "checks": checks,
        "failed_checks": failed,
        "evidence": evidence,
    }
