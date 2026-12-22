from __future__ import annotations

import statistics
from collections import Counter
from typing import Any


def _rate(count: int, denominator: int) -> float | None:
    return count / denominator if denominator else None


def aggregate_results(rows: list[dict[str, Any]]) -> dict[str, Any]:
    total = len(rows)
    execution = sum(bool(row.get("scores", {}).get("execution_pass")) for row in rows)
    numerical = sum(bool(row.get("scores", {}).get("numerical_pass")) for row in rows)
    qoi = sum(
        bool(
            row.get("scores", {}).get(
                "physics_grounded_qoi_pass",
                row.get("scores", {}).get("qoi_pass"),
            )
        )
        for row in rows
    )
    end_to_end = sum(bool(row.get("scores", {}).get("end_to_end_pass")) for row in rows)
    ratios = [float(row.get("qoi", {}).get("effective_pass_ratio", 0.0)) for row in rows]
    coverage = [
        float(comparison["qoi_coverage_fraction"])
        for row in rows
        for comparison in [row.get("qoi", {}).get("comparison")]
        if isinstance(comparison, dict) and isinstance(comparison.get("qoi_coverage_fraction"), (int, float))
    ]
    failures = Counter(
        failure
        for row in rows
        for failure in row.get("failure_categories", [])
    )
    return {
        "task_count": total,
        "execution_pass_count": execution,
        "execution_pass_rate": _rate(execution, total),
        "numerical_pass_count": numerical,
        "numerical_pass_rate_all_tasks": _rate(numerical, total),
        "numerical_pass_rate_execution_pass": _rate(numerical, execution),
        "physics_grounded_qoi_pass_count": qoi,
        "physics_grounded_qoi_pass_rate_all_tasks": _rate(qoi, total),
        "physics_grounded_qoi_pass_rate_execution_pass": _rate(qoi, execution),
        "end_to_end_pass_count": end_to_end,
        "end_to_end_pass_rate": _rate(end_to_end, total),
        "mean_qoi_pass_ratio_all_tasks": statistics.fmean(ratios) if ratios else None,
        "mean_qoi_coverage_evaluated": statistics.fmean(coverage) if coverage else None,
        "failure_taxonomy": dict(sorted(failures.items())),
    }


def aggregate_evolution(groups: dict[str, list[dict[str, Any]]]) -> dict[str, Any]:
    """Paired repeated-split reporting. Duplicate tasks remain group-qualified."""
    metrics = ("execution_pass", "numerical_pass", "physics_grounded_qoi_pass", "end_to_end_pass")

    def summarize(rows):
        for row in rows:
            for side in ("initial", "evolved"):
                scores = row.get("reporting_scores", {}).get(side)
                if not isinstance(scores, dict) or any(type(scores.get(key)) is not bool for key in metrics):
                    raise ValueError("independent reporting scores are missing; reward is not a pass metric")
                if scores["end_to_end_pass"] != all(scores[key] for key in metrics[:3]):
                    raise ValueError("TAR is inconsistent with the three task-level checks")
        return {metric: {
            side: {"count": sum(row["reporting_scores"][side][metric] for row in rows),
                   "rate": statistics.fmean(row["reporting_scores"][side][metric] for row in rows)}
            for side in ("initial", "evolved")
        } | {
            "gain": statistics.fmean(int(row["reporting_scores"]["evolved"][metric]) - int(row["reporting_scores"]["initial"][metric]) for row in rows),
            "failed_to_passed": sum(not row["reporting_scores"]["initial"][metric] and row["reporting_scores"]["evolved"][metric] for row in rows),
            "passed_to_failed": sum(row["reporting_scores"]["initial"][metric] and not row["reporting_scores"]["evolved"][metric] for row in rows),
        } for metric in metrics}

    per_group = {}
    all_rows = []
    for group_id, rows in groups.items():
        keys = {(row["dataset"], row["case_id"]) for row in rows}
        if not rows or len(keys) != len(rows):
            raise ValueError(f"empty or duplicate test tasks in group {group_id}")
        per_group[group_id] = {"task_count": len(rows), "metrics": summarize(rows)}
        all_rows.extend(dict(row, group_id=group_id) for row in rows)
    families = {family: summarize([row for row in all_rows if row["family"] == family])
                for family in sorted({row["family"] for row in all_rows})}
    means = {metric: {side: {
        "mean": statistics.fmean(group["metrics"][metric][side]["rate"] for group in per_group.values()),
        "min": min(group["metrics"][metric][side]["rate"] for group in per_group.values()),
        "max": max(group["metrics"][metric][side]["rate"] for group in per_group.values()),
    } for side in ("initial", "evolved")} for metric in metrics}
    return {"groups": per_group, "group_rates": means, "families": families,
            "family_equal_weight_rates": {metric: {side: statistics.fmean(family[metric][side]["rate"] for family in families.values())
                                                  for side in ("initial", "evolved")} for metric in metrics},
            "test_records_per_condition": len(all_rows),
            "unique_task_count": len({(row["dataset"], row["case_id"]) for row in all_rows}),
            "test_frequency": dict(Counter(f"{row['dataset']}::{row['case_id']}" for row in all_rows)),
            "interpretation": "Descriptive repeated splits; overlapping tasks and groups are not independent samples.",
            "cases": all_rows}
