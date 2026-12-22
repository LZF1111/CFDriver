from __future__ import annotations

from pathlib import Path

from ..io import read_object
from ..models import BenchmarkProfile, CaseArtifact
from .common import duration, token_usage


class ChatCFDAdapter:
    """Normalize ChatCFD rollouts for the shared FoamBench scorer.

    ChatCFD writes a case_run.log and keeps its model accounting in either a
    rollout manifest or qa_logs.jsonl.  The adapter deliberately does not
    infer case identity from generated files: a manifest is the reproducible
    source of truth for benchmark membership.
    """

    def __init__(self, run_root: Path, profile: BenchmarkProfile):
        self.run_root = run_root.resolve(strict=True)
        self.profile = profile

    def discover(self) -> dict[str, CaseArtifact]:
        artifacts: dict[str, CaseArtifact] = {}
        for manifest_path in sorted(self.run_root.rglob("rollout_manifest.json")):
            manifest = read_object(manifest_path)
            case_id = manifest.get("case_id")
            if not isinstance(case_id, str) or case_id in artifacts:
                continue
            rollout = manifest_path.parent
            case_ref = manifest.get("case_path", "case")
            case_dir = Path(case_ref)
            if not case_dir.is_absolute():
                case_dir = rollout / case_dir
            case_dir = case_dir.resolve()
            family, variant = self.profile.identity(case_id)
            logs = [p.resolve() for p in case_dir.glob("log.*") if p.is_file()]
            logs.extend(p.resolve() for p in (case_dir / "case_run.log", case_dir / "Allrun.out", case_dir / "Allrun.err") if p.is_file())
            normalized = dict(manifest)
            normalized["duration_seconds"] = duration(manifest)
            normalized["token_usage"] = token_usage(manifest)
            if manifest.get("resource_measurement") == "request-journal-v1":
                # Shared CSV reporting uses input/output names. Preserve the
                # raw journal totals and completeness flags alongside aliases.
                usage = normalized["token_usage"]
                usage["input_tokens"] = usage["prompt_tokens"]
                usage["output_tokens"] = usage["response_tokens"]
            # Task selection and generation/repair have separate logs.
            qa_logs = {p.resolve() for p in (rollout / "qa_logs.jsonl", case_dir / "qa_logs.jsonl") if p.is_file()}
            if not normalized["token_usage"] and qa_logs:
                totals = {"calls": 0, "prompt_tokens": 0, "response_tokens": 0, "reasoning_tokens": 0}
                for path in sorted(qa_logs):
                    for key, value in self._qa_usage(path).items():
                        totals[key] += value
                normalized["token_usage"] = totals
            artifacts[case_id] = CaseArtifact(
                case_id=case_id,
                dataset=self.profile.dataset,
                family=str(manifest.get("family") or family),
                variant=str(manifest.get("variant") or variant),
                replicate=int(manifest.get("replicate", 1)),
                rollout_dir=rollout,
                # Like Foam-Agent, ChatCFD supplies generic solver evidence,
                # not an EasyFoam workflow workspace with formal run records.
                workspace_dir=None,
                case_dir=case_dir if case_dir.is_dir() else None,
                manifest=normalized,
                solver_logs=tuple(sorted(set(logs))),
            )
        return artifacts

    @staticmethod
    def _qa_usage(path: Path) -> dict[str, int]:
        import json
        totals = {"calls": 0, "prompt_tokens": 0, "response_tokens": 0, "reasoning_tokens": 0}
        for line in path.read_text(encoding="utf-8").splitlines():
            try:
                row = json.loads(line)
            except json.JSONDecodeError:
                continue
            totals["calls"] += 1
            totals["prompt_tokens"] += int(row.get("prompt_tokens", 0) or 0)
            totals["response_tokens"] += int(row.get("response_tokens", 0) or 0)
            totals["reasoning_tokens"] += int(row.get("reasoning_tokens", 0) or 0)
        return totals
