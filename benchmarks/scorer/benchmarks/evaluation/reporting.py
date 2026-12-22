from __future__ import annotations

import csv
from pathlib import Path
from typing import Any


CASE_COLUMNS = (
    "case_id", "dataset", "family", "variant", "replicate",
    "execution_pass", "numerical_pass", "physics_grounded_qoi_pass", "end_to_end_pass",
    "qoi_status", "qoi_pass_ratio", "failure_categories",
    "duration_seconds", "input_tokens", "output_tokens",
)


def _token(usage: dict[str, Any], *names: str) -> Any:
    for name in names:
        if isinstance(usage.get(name), (int, float)):
            return usage[name]
    return ""


def case_csv_row(result: dict[str, Any]) -> dict[str, Any]:
    scores = result["scores"]
    qoi = result["qoi"]
    resources = result.get("resources", {})
    usage = resources.get("token_usage") if isinstance(resources.get("token_usage"), dict) else {}
    return {
        "case_id": result["case_id"],
        "dataset": result["dataset"],
        "family": result["family"],
        "variant": result["variant"],
        "replicate": result["replicate"],
        "execution_pass": scores["execution_pass"],
        "numerical_pass": scores["numerical_pass"],
        "physics_grounded_qoi_pass": scores["physics_grounded_qoi_pass"],
        "end_to_end_pass": scores["end_to_end_pass"],
        "qoi_status": qoi.get("status", ""),
        "qoi_pass_ratio": qoi.get("effective_pass_ratio", ""),
        "failure_categories": ";".join(result.get("failure_categories", [])),
        "duration_seconds": resources.get("duration_seconds") or "",
        "input_tokens": _token(usage, "input_tokens", "prompt_tokens"),
        "output_tokens": _token(usage, "output_tokens", "completion_tokens"),
    }


def write_case_csv(path: Path, results: list[dict[str, Any]]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = path.with_name(path.name + ".tmp")
    with temporary.open("w", encoding="utf-8", newline="") as stream:
        writer = csv.DictWriter(stream, fieldnames=CASE_COLUMNS)
        writer.writeheader()
        writer.writerows(case_csv_row(result) for result in results)
    temporary.replace(path)


SUMMARY_COLUMNS = (
    "scope", "task_count", "execution_pass_count", "execution_pass_rate",
    "numerical_pass_count", "numerical_pass_rate_all_tasks",
    "physics_grounded_qoi_pass_count", "physics_grounded_qoi_pass_rate_all_tasks",
    "end_to_end_pass_count", "end_to_end_pass_rate",
)


def write_summary_csv(path: Path, overall: dict[str, Any], families: dict[str, Any]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = path.with_name(path.name + ".tmp")
    with temporary.open("w", encoding="utf-8", newline="") as stream:
        writer = csv.DictWriter(stream, fieldnames=SUMMARY_COLUMNS)
        writer.writeheader()
        for scope, summary in [("overall", overall), *sorted(families.items())]:
            writer.writerow({"scope": scope, **{key: summary.get(key) for key in SUMMARY_COLUMNS[1:]}})
    temporary.replace(path)


def summary_table(summary: dict[str, Any]) -> str:
    total = int(summary["task_count"])
    rows = (
        ("Execution", "execution_pass_count", "execution_pass_rate"),
        ("Numerical", "numerical_pass_count", "numerical_pass_rate_all_tasks"),
        ("QoI", "physics_grounded_qoi_pass_count", "physics_grounded_qoi_pass_rate_all_tasks"),
        ("End-to-end", "end_to_end_pass_count", "end_to_end_pass_rate"),
    )
    lines = ["Metric       Passed       Rate", "-----------  -----------  --------"]
    for label, count_key, rate_key in rows:
        rate = summary.get(rate_key)
        rendered = "n/a" if rate is None else f"{float(rate) * 100:.2f}%"
        lines.append(f"{label:<11}  {int(summary[count_key]):>4}/{total:<6}  {rendered:>8}")
    return "\n".join(lines)
