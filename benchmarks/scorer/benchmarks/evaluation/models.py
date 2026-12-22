from __future__ import annotations

from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from .io import read_object


@dataclass(frozen=True)
class BenchmarkProfile:
    profile_id: str
    dataset: str
    benchmark_path: Path
    reference_qois_path: Path
    expected_case_count: int
    case_id_style: str = "family_variant"
    extractor: str = "field"
    required_qoi_fraction: float = 1.0
    reference_run_root: Path | None = None
    numerical_contract: dict[str, Any] = field(default_factory=dict)

    @classmethod
    def load(cls, path: Path, *, repository_root: Path | None = None) -> "BenchmarkProfile":
        path = path.resolve(strict=True)
        data = read_object(path)
        if repository_root:
            root = repository_root.resolve()
        else:
            root = next(
                (parent for parent in path.parents if (parent / "benchmarks").is_dir() and (parent / "schemas").is_dir()),
                path.parent,
            )

        def resolve(value: str | None) -> Path | None:
            if value is None:
                return None
            candidate = Path(value)
            return candidate.resolve() if candidate.is_absolute() else (root / candidate).resolve()

        membership = data.get("membership", {})
        qoi = data.get("qoi", {})
        return cls(
            profile_id=str(data["profile_id"]),
            dataset=str(data["dataset"]),
            benchmark_path=resolve(str(data["benchmark_path"])),  # type: ignore[arg-type]
            reference_qois_path=resolve(str(data["reference_qois_path"])),  # type: ignore[arg-type]
            expected_case_count=int(membership["expected_case_count"]),
            case_id_style=str(membership.get("case_id_style", "family_variant")),
            extractor=str(qoi.get("extractor", "field")),
            required_qoi_fraction=float(qoi.get("required_fraction", 1.0)),
            reference_run_root=resolve(data.get("reference_run_root")),
            numerical_contract=dict(data.get("numerical", {})),
        )

    def identity(self, case_id: str) -> tuple[str, str]:
        if "/" in case_id:
            return tuple(case_id.split("/", 1))  # type: ignore[return-value]
        return case_id, "1"


@dataclass(frozen=True)
class CaseArtifact:
    case_id: str
    dataset: str
    family: str
    variant: str
    replicate: int
    rollout_dir: Path
    case_dir: Path | None
    workspace_dir: Path | None = None
    manifest: dict[str, Any] = field(default_factory=dict)
    formal_run_records: tuple[Path, ...] = ()
    solver_logs: tuple[Path, ...] = ()
    workflow_path: Path | None = None
    evidence_summary_path: Path | None = None

    @property
    def duration_seconds(self) -> float | None:
        value = self.manifest.get("duration_seconds")
        return float(value) if isinstance(value, (int, float)) else None

    @property
    def token_usage(self) -> dict[str, Any]:
        value = self.manifest.get("token_usage")
        return dict(value) if isinstance(value, dict) else {}
