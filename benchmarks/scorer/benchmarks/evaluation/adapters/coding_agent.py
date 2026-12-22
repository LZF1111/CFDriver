from __future__ import annotations

from pathlib import Path

from ..io import read_object
from ..models import BenchmarkProfile, CaseArtifact


class CodingAgentAdapter:
    """Use externally recorded output discovery; impose no agent-side file contract."""

    def __init__(self, run_root: Path, profile: BenchmarkProfile):
        self.run_root = run_root.resolve(strict=True)
        self.profile = profile

    def discover(self) -> dict[str, CaseArtifact]:
        result = {}
        for path in sorted(self.run_root.glob("*/*/replicate_001/rollout_manifest.json")):
            manifest = read_object(path)
            if manifest.get("experiment_kind") != "requirement_only_coding_agent.v1":
                raise ValueError(f"Unexpected experiment manifest: {path}")
            case_id = manifest["case_id"]
            if case_id in result:
                raise ValueError(f"Duplicate case: {case_id}")
            rollout = path.parent
            workspace = rollout / "workspace"
            ref = manifest.get("output_discovery", {}).get("case_ref")
            case_dir = None
            if isinstance(ref, str):
                candidate = (workspace / ref).resolve()
                if not candidate.is_relative_to(workspace.resolve()):
                    raise ValueError(f"Case escapes workspace: {ref}")
                case_dir = candidate
            logs = []
            for ref in manifest.get("solver_log_refs", []):
                candidate = (rollout / ref).resolve()
                if not candidate.is_relative_to(rollout.resolve()):
                    raise ValueError(f"Log escapes rollout: {ref}")
                if candidate.is_file():
                    logs.append(candidate)
            family, variant = self.profile.identity(case_id)
            result[case_id] = CaseArtifact(
                case_id=case_id, dataset=self.profile.dataset, family=family, variant=variant,
                replicate=1, rollout_dir=rollout, workspace_dir=workspace, case_dir=case_dir,
                manifest={**manifest, "agent_mode": "coding-only", "domain_assets_enabled": False},
                solver_logs=tuple(logs),
            )
        return result
