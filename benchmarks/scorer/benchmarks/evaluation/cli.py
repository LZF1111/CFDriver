from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

from .io import read_object
from .models import BenchmarkProfile
from .pipeline import evaluate_campaign
from .preparation import prepare_campaign
from .profiles import load_assets
from .reporting import summary_table
from .schema import validate


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description="Evaluate FoamBench rollouts with a dataset-independent scorer.")
    subparsers = parser.add_subparsers(dest="command", required=True)
    validate = subparsers.add_parser("validate-profile", help="validate benchmark profile assets")
    validate.add_argument("--profile", type=Path, required=True)
    evaluate = subparsers.add_parser("evaluate", help="evaluate one rollout campaign")
    evaluate.add_argument("--profile", type=Path, required=True)
    evaluate.add_argument("--adapter", choices=("easyfoam", "foamagent", "chatcfd", "coding-agent"), required=True)
    evaluate.add_argument("--run-root", type=Path, required=True)
    evaluate.add_argument("--output", type=Path, required=True)
    evaluate.add_argument(
        "--prepare", action="store_true",
        help="generate measurement-only C, Vc, and vorticity fields before evaluation",
    )
    evaluate.add_argument("--prepare-jobs", type=int, default=1)
    evaluate.add_argument(
        "--check-mesh", action="store_true",
        help="run read-only checkMesh when no retained mesh log is available",
    )
    evaluate.add_argument("--mesh-timeout", type=float, default=120.0)
    return parser


def main(argv: list[str] | None = None) -> int:
    args = build_parser().parse_args(argv)
    validate(read_object(args.profile), "benchmark_profile.schema.json")
    profile = BenchmarkProfile.load(args.profile)
    if args.command == "validate-profile":
        benchmark, references = load_assets(profile)
        print(json.dumps({
            "profile_id": profile.profile_id,
            "dataset": profile.dataset,
            "benchmark_case_count": len(benchmark),
            "reference_case_count": len(references),
            "status": "pass",
        }, indent=2, sort_keys=True))
        return 0
    if args.prepare:
        prepare_campaign(
            profile,
            adapter_name=args.adapter,
            run_root=args.run_root,
            output_root=args.output.resolve() / "preparation",
            jobs=args.prepare_jobs,
        )
    report = evaluate_campaign(
        profile,
        adapter_name=args.adapter,
        run_root=args.run_root,
        output_dir=args.output,
        check_mesh=args.check_mesh,
        mesh_timeout=args.mesh_timeout,
    )
    print(summary_table(report["overall"]))
    return 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except (OSError, ValueError, RuntimeError) as exc:
        print(f"foambench-evaluate: error: {exc}", file=sys.stderr)
        raise SystemExit(2)
