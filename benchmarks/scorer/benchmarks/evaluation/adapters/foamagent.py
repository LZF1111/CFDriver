from __future__ import annotations

from pathlib import Path

from ..io import read_object
from ..models import BenchmarkProfile, CaseArtifact
from .common import duration, token_usage


class FoamAgentAdapter:
    def __init__(self, run_root: Path, profile: BenchmarkProfile):
        self.run_root = run_root.resolve(strict=True)
        self.profile = profile

    def discover(self) -> dict[str, CaseArtifact]:
        artifacts: dict[str, CaseArtifact] = {}
        for path in sorted(self.run_root.glob("*/*/replicate_*/rollout_manifest.json")):
            manifest = read_object(path)
            case_id = manifest.get("case_id")
            if not isinstance(case_id, str) or case_id in artifacts:
                continue
            rollout = path.parent
            case_dir = rollout / "case"
            family, variant = self.profile.identity(case_id)
            logs = [item for item in case_dir.glob("log.*") if item.is_file()]
            logs.extend(item for item in (case_dir / "Allrun.out", case_dir / "Allrun.err") if item.is_file())
            process = manifest.get("process") if isinstance(manifest.get("process"), dict) else {}
            attempts = manifest.get("attempts") if isinstance(manifest.get("attempts"), list) else []
            last_attempt = attempts[-1] if attempts and isinstance(attempts[-1], dict) else {}
            normalized = dict(manifest)
            normalized["return_code"] = process.get(
                "return_code", last_attempt.get("return_code", manifest.get("return_code"))
            )
            normalized["timed_out"] = bool(process.get(
                "timed_out", last_attempt.get("timed_out", manifest.get("timed_out", False))
            ))
            normalized["duration_seconds"] = duration(manifest)
            normalized["token_usage"] = token_usage(manifest)
            for metrics_path in (rollout / "llm_metrics.json", rollout / "attempt_001.llm_metrics.json"):
                if metrics_path.is_file():
                    normalized["token_usage"] = token_usage({"token_usage": read_object(metrics_path)})
                    break
            if isinstance(manifest.get("execution"), dict):
                normalized["source_execution"] = manifest["execution"]
            artifacts[case_id] = CaseArtifact(
                case_id=case_id,
                dataset=self.profile.dataset,
                family=str(manifest.get("family") or family),
                variant=str(manifest.get("variant") or variant),
                replicate=int(manifest.get("replicate", 1)),
                rollout_dir=rollout,
                workspace_dir=None,
                case_dir=case_dir,
                manifest=normalized,
                solver_logs=tuple(sorted({item.resolve() for item in logs})),
            )
        return artifacts
