from __future__ import annotations

from pathlib import Path
from typing import Any

from .adapters import create_adapter
from .aggregate import aggregate_results
from .execution import evaluate_execution
from .io import utc_now, write_json
from .models import BenchmarkProfile, CaseArtifact
from .numerical import evaluate_numerical
from .profiles import expected_completion_time, load_assets
from .qoi import evaluate_qoi
from .reference import reference_case_dir, reference_log_paths, reference_statistics
from .reporting import write_case_csv, write_summary_csv
from .schema import validate


def missing_artifact(case_id: str, profile: BenchmarkProfile, run_root: Path) -> CaseArtifact:
    family, variant = profile.identity(case_id)
    return CaseArtifact(
        case_id=case_id,
        dataset=profile.dataset,
        family=family,
        variant=variant,
        replicate=1,
        rollout_dir=run_root / family / variant / "replicate_001",
        case_dir=None,
        manifest={"status": "missing_rollout"},
    )


def failure_categories(result: dict[str, Any]) -> list[str]:
    categories = []
    if not result["scores"]["execution_pass"]:
        categories.append("execution_failure")
    elif not result["scores"]["numerical_pass"]:
        categories.append("numerical_failure")
    if result["scores"]["execution_pass"] and not result["scores"]["physics_grounded_qoi_pass"]:
        qoi_status = result["qoi"].get("status")
        if qoi_status == "evaluation_error":
            categories.append("qoi_evaluation_error")
        else:
            categories.append("qoi_incomplete" if "incomplete" in str(qoi_status) else "qoi_out_of_tolerance")
    return categories


def evaluate_case(
    artifact: CaseArtifact,
    profile: BenchmarkProfile,
    benchmark_case: dict[str, Any],
    reference: dict[str, Any],
    *,
    check_mesh: bool = False,
    mesh_timeout: float = 120.0,
) -> dict[str, Any]:
    execution = evaluate_execution(artifact, expected_completion_time(benchmark_case, reference))
    execution_pass = execution["status"] == "pass"
    qoi = evaluate_qoi(artifact, profile, reference, execution_pass=execution_pass)
    numerical = evaluate_numerical(
        artifact,
        execution_pass=execution_pass,
        qoi_candidate=qoi["candidate"],
        reference_logs=reference_log_paths(profile, artifact.case_id),
        reference_statistics=reference_statistics(profile, artifact.case_id),
        reference_case_dir=reference_case_dir(profile, artifact.case_id),
        # Numerical plateau is a stability check over available histories. It is
        # deliberately separate from the principal Physics-grounded QoI roles.
        reference_qois=dict(reference.get("qois", {})),
        steady_plateau_enabled=bool(profile.numerical_contract.get("steady_qoi_plateau")),
        check_mesh=check_mesh,
        mesh_timeout=mesh_timeout,
    )
    numerical_pass = bool(numerical.get("pass"))
    physics_grounded_qoi_pass = bool(qoi.get("physics_grounded_qoi_pass"))
    result = {
        "schema_version": "foambench.case_evaluation.v1",
        "case_id": artifact.case_id,
        "dataset": artifact.dataset,
        "family": artifact.family,
        "variant": artifact.variant,
        "replicate": artifact.replicate,
        "execution": execution,
        "numerical": numerical,
        "qoi": qoi,
        "scores": {
            "execution_pass": execution_pass,
            "numerical_pass": numerical_pass,
            "physics_grounded_qoi_pass": physics_grounded_qoi_pass,
            "end_to_end_pass": execution_pass and numerical_pass and physics_grounded_qoi_pass,
        },
        "resources": {
            "duration_seconds": artifact.duration_seconds,
            "token_usage": artifact.token_usage,
        },
        "artifact": {
            "rollout_dir": str(artifact.rollout_dir),
            "workspace_dir": str(artifact.workspace_dir) if artifact.workspace_dir else None,
            "case_dir": str(artifact.case_dir) if artifact.case_dir else None,
        },
    }
    result["failure_categories"] = failure_categories(result)
    return result


def evaluate_campaign(
    profile: BenchmarkProfile,
    *,
    adapter_name: str,
    run_root: Path,
    output_dir: Path | None = None,
    check_mesh: bool = False,
    mesh_timeout: float = 120.0,
) -> dict[str, Any]:
    benchmark, references = load_assets(profile)
    adapter = create_adapter(adapter_name, run_root, profile)
    discovered = adapter.discover()
    unknown = sorted(set(discovered) - set(references))
    if unknown:
        raise ValueError("run contains cases outside the benchmark profile: " + ", ".join(unknown))
    results = []
    for case_id in sorted(references):
        artifact = discovered.get(case_id) or missing_artifact(case_id, profile, run_root)
        results.append(evaluate_case(
            artifact, profile, benchmark[case_id], references[case_id],
            check_mesh=check_mesh, mesh_timeout=mesh_timeout,
        ))
    overall = aggregate_results(results)
    families = {
        family: aggregate_results([row for row in results if row["family"] == family])
        for family in sorted({row["family"] for row in results})
    }
    report = {
        "schema_version": "foambench.campaign_evaluation.v1",
        "generated_at": utc_now(),
        "profile_id": profile.profile_id,
        "dataset": profile.dataset,
        "adapter": adapter_name,
        "run_root": str(run_root.resolve()),
        "reference_qois": str(profile.reference_qois_path),
        "definitions": {
            "execution_pass": "independent execution contract passed",
            "numerical_pass": "execution passed and independent numerical contract passed",
            "physics_grounded_qoi_pass": "execution passed and every principal Physics-grounded QoI passed its physical contract",
            "end_to_end_pass": "execution_pass AND numerical_pass AND physics_grounded_qoi_pass",
        },
        "overall": overall,
        "families": families,
        "cases": {row["case_id"]: row for row in results},
    }
    validate(report, "benchmark_evaluation.schema.json")
    if output_dir is not None:
        output_dir = output_dir.resolve()
        write_json(output_dir / "campaign_evaluation.json", report)
        write_json(output_dir / "summary.json", {
            key: report[key] for key in (
                "schema_version", "generated_at", "profile_id", "dataset", "adapter",
                "run_root", "definitions", "overall", "families",
            )
        })
        case_root = output_dir / "cases"
        for row in results:
            write_json(case_root / row["family"] / f"{row['variant']}.json", row)
        write_case_csv(output_dir / "cases.csv", results)
        write_summary_csv(output_dir / "summary.csv", overall, families)
    return report
