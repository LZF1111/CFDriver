from __future__ import annotations

from pathlib import Path

from ..foam import FATAL_RE, final_log_time, normal_end
from ..foam_io import read_text
from ..io import read_object
from ..models import BenchmarkProfile, CaseArtifact
from .common import duration, formal_records, logs_from_records, successful_formal_records, token_usage


class EasyFoamAdapter:
    """Normalize supported EasyFoam rollout layouts."""

    def __init__(self, run_root: Path, profile: BenchmarkProfile):
        self.run_root = run_root.resolve(strict=True)
        self.profile = profile

    def discover(self) -> dict[str, CaseArtifact]:
        artifacts: dict[str, CaseArtifact] = {}
        legacy = sorted(self.run_root.glob("*/*/replicate_*/rollout_manifest.json"))
        current = sorted(self.run_root.rglob("run_manifest.json")) if not legacy else []
        for path in [*legacy, *current]:
            manifest = read_object(path)
            case_id = manifest.get("case_id")
            if not isinstance(case_id, str) or case_id in artifacts:
                continue
            rollout = path.parent
            workspace = self._workspace(rollout, manifest)
            family, variant = self.profile.identity(case_id)
            coding_only = manifest.get("agent_mode") == "coding-only" or manifest.get("domain_assets_enabled") is False
            case_dir = workspace / "case" if workspace else None
            if coding_only and case_dir and case_dir.is_dir():
                # Coding-only rollouts intentionally do not retain EasyFoam
                # formal records. Avoid scanning their large workspaces for
                # workflow/run-record artifacts before using generic logs.
                records = ()
                generic_logs = [item for item in case_dir.glob("log.*") if item.is_file()]
                generic_logs.extend(
                    item for item in (case_dir / "Allrun.out", case_dir / "Allrun.err") if item.is_file()
                )
                logs = _successful_generic_logs(generic_logs)
            else:
                records = formal_records(workspace) if workspace and workspace.is_dir() else ()
                logs = logs_from_records(workspace, successful_formal_records(records)) if workspace else ()
            normalized = dict(manifest)
            normalized["duration_seconds"] = duration(manifest)
            normalized["token_usage"] = token_usage(manifest)
            artifacts[case_id] = CaseArtifact(
                case_id=case_id,
                dataset=self.profile.dataset,
                family=str(manifest.get("family") or family),
                variant=str(manifest.get("variant") or variant),
                replicate=int(manifest.get("replicate", 1)),
                rollout_dir=rollout,
                workspace_dir=workspace,
                case_dir=case_dir,
                manifest=normalized,
                formal_run_records=records,
                solver_logs=logs,
                workflow_path=workspace / "workflow.json" if workspace else None,
                evidence_summary_path=workspace / "evidence_summary.json" if workspace else None,
            )
        return artifacts

    def _workspace(self, rollout: Path, manifest: dict) -> Path | None:
        direct = rollout / "workspace"
        if direct.is_dir():
            return direct.resolve()
        ref = manifest.get("workspace_ref")
        if isinstance(ref, str):
            candidate = Path(ref)
            if not candidate.is_absolute():
                candidate = self.run_root / candidate
            return candidate.resolve()
        return None


def _successful_generic_logs(paths: list[Path]) -> tuple[Path, ...]:
    """Select final successful solver evidence without failed repair/postprocess logs."""
    canonical_paths = tuple(sorted({item.resolve() for item in paths if item.name == "log.foamRun"}))
    if canonical_paths:
        # log.foamRun is the runner's canonical solver log.  Do not read
        # multi-hundred-MB repair logs during artifact discovery; execution
        # and numerical gates perform the substantive log checks later.
        return canonical_paths
    if paths:
        # Avoid eagerly loading every repair/post-processing log merely to
        # choose evidence. Prefer the newest generic log; gate parsing will
        # validate its contents when it is actually evaluated.
        existing = [item.resolve() for item in paths if item.is_file()]
        if existing:
            return (max(existing, key=lambda item: item.stat().st_mtime),)
    evidence = []
    for path in sorted({item.resolve() for item in paths}):
        text = read_text(path)
        if FATAL_RE.search(text):
            continue
        evidence.append((path, text, final_log_time(text)))
    canonical = [item for item in evidence if item[0].name == "log.foamRun"]
    if canonical:
        return tuple(item[0] for item in canonical)
    timed = [item for item in evidence if item[2] is not None]
    if timed:
        latest = max(float(item[2]) for item in timed if item[2] is not None)
        return tuple(item[0] for item in timed if item[2] == latest)
    ended = [item for item in evidence if normal_end(item[1])]
    return tuple(item[0] for item in (ended or evidence))
