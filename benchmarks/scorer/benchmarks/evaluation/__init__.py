"""Dataset-independent FoamBench evaluation framework."""

from pathlib import Path
from typing import Any

from .aggregate import aggregate_results
from .models import BenchmarkProfile, CaseArtifact


def evaluate_campaign(
    profile: BenchmarkProfile,
    *,
    adapter_name: str,
    run_root: Path,
    output_dir: Path | None = None,
    check_mesh: bool = False,
    mesh_timeout: float = 120.0,
) -> dict[str, Any]:
    """Evaluate a campaign without importing the full pipeline at package import time."""
    from .pipeline import evaluate_campaign as run_evaluation

    return run_evaluation(
        profile,
        adapter_name=adapter_name,
        run_root=run_root,
        output_dir=output_dir,
        check_mesh=check_mesh,
        mesh_timeout=mesh_timeout,
    )

__all__ = ["BenchmarkProfile", "CaseArtifact", "aggregate_results", "evaluate_campaign"]
