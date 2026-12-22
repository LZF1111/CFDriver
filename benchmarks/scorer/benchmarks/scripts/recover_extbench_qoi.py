#!/usr/bin/env python3
"""Recover incomplete QoI comparisons from frozen Extended FoamBench cases.

The driver never invokes a solver and never edits a source run.  It consumes
an existing ``campaign_evaluation.json`` and follows each record's explicit
``artifact.case_dir``.  Only execution-pass cases whose original QoI status
contains ``incomplete`` are selected.
"""
from __future__ import annotations

import argparse
import json
import sys
from collections import defaultdict
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

ROOT = Path(__file__).resolve().parents[2]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from benchmarks.evaluation.aggregate import aggregate_results
from benchmarks.evaluation.extbench import extract_contract_case
from benchmarks.evaluation.frozen_recovery import (
    RECOVERY_VERSION,
    document_checksum,
    recover_case,
    recovery_score_record,
)
from benchmarks.evaluation.comparison import compare_case
from benchmarks.evaluation.io import write_json


DEFAULT_REFERENCE = ROOT / "benchmarks/extended_reference_qois.json"
DEFAULT_DESIGN = ROOT / "benchmarks/extended_qoi_design.json"


def utc_now() -> str:
    return datetime.now(timezone.utc).isoformat()


def load_json(path: Path) -> dict[str, Any]:
    value = json.loads(path.read_text(encoding="utf-8"))
    if not isinstance(value, dict):
        raise ValueError(f"expected an object in {path}")
    return value


def compact_failure_record(
    source: dict[str, Any],
    case_id: str,
    reference: dict[str, Any],
    design: dict[str, Any],
    adapter: str,
    error: Exception,
) -> dict[str, Any]:
    """Keep one malformed case auditable without aborting other recoveries."""
    case_dir = Path(str(source.get("artifact", {}).get("case_dir", "")))
    candidate: dict[str, Any]
    try:
        candidate = extract_contract_case(case_dir, case_id, design)
        comparison = compare_case(reference, candidate, 1.0)
    except Exception as nested:
        candidate = {
            "schema_version": "foambench.qoi.candidate",
            "case_id": case_id,
            "required_metrics": list(reference.get("qois", {})),
            "missing_metrics": sorted(reference.get("qois", {})),
            "qois": {},
            "status": "incomplete",
            "health": {"status": "incomplete", "reason": str(nested)},
        }
        comparison = {
            "schema_version": "foambench.qoi.case_comparison.v3",
            "status": "incomplete",
            "missing_metrics": sorted(reference.get("qois", {})),
            "out_of_tolerance_metrics": [],
            "invalid_contract_metrics": [],
            "physics_grounded_qoi_pass": False,
            "qoi_pass_ratio": 0.0,
        }
    return {
        "case_id": case_id,
        "family": case_id.split("/", 1)[0],
        "variant": case_id.split("/", 1)[1],
        "case_dir": str(case_dir),
        "original": {
            "reextract_status": comparison.get("status"),
            "reextract_missing_metrics": comparison.get("missing_metrics", []),
            "reextract_candidate_missing_metrics": candidate.get("missing_metrics", []),
        },
        "recovery": {
            "status": "irrecoverable_incomplete",
            "version": RECOVERY_VERSION,
            "methods": {},
            "source_evidence": {},
            "source_times": [],
            "preflight": {"status": "error"},
            "reasons": [f"recovery driver exception: {error}"],
        },
        "candidate": candidate,
        "comparison": comparison,
    }


def select_case_ids(campaign: dict[str, Any], requested: list[str] | None) -> list[str]:
    cases = campaign.get("cases")
    if not isinstance(cases, dict):
        raise ValueError("campaign has no cases object")
    selected = sorted(requested or cases)
    unknown = sorted(set(selected) - set(cases))
    if unknown:
        raise ValueError("unknown case IDs: " + ", ".join(unknown))
    filtered: list[str] = []
    for case_id in selected:
        record = cases[case_id]
        if not isinstance(record, dict):
            continue
        execution = record.get("execution", {})
        qoi = record.get("qoi", {})
        if execution.get("status") == "pass" and "incomplete" in str(qoi.get("status", "")):
            filtered.append(case_id)
    return filtered


def family_summary(rows: dict[str, dict[str, Any]]) -> dict[str, Any]:
    grouped: dict[str, list[dict[str, Any]]] = defaultdict(list)
    for row in rows.values():
        grouped[str(row.get("family"))].append(row)
    result: dict[str, Any] = {}
    for family, family_rows in sorted(grouped.items()):
        statuses = [row.get("recovery", {}).get("status") for row in family_rows]
        result[family] = {
            "selected_case_count": len(family_rows),
            "recovered_complete_count": statuses.count("recovered_complete"),
            "recovered_out_of_tolerance_count": statuses.count("recovered_out_of_tolerance"),
            "irrecoverable_incomplete_count": statuses.count("irrecoverable_incomplete"),
            "original_incomplete_count": len(family_rows),
            "final_incomplete_count": sum("incomplete" in str(row.get("comparison", {}).get("status")) for row in family_rows),
            "cases": sorted(row["case_id"] for row in family_rows),
        }
    return result


def run(args: argparse.Namespace) -> int:
    campaign_path = args.campaign.resolve(strict=True)
    reference_path = args.reference_qois.resolve(strict=True)
    design_path = args.design.resolve(strict=True)
    output = args.output.resolve()
    campaign = load_json(campaign_path)
    reference_doc = load_json(reference_path)
    design = load_json(design_path)
    references = reference_doc.get("cases")
    if not isinstance(references, dict):
        raise ValueError(f"reference document has no cases object: {reference_path}")
    adapter = args.adapter or str(campaign.get("adapter", ""))
    if adapter not in {"easyfoam", "foamagent"}:
        raise ValueError("--adapter must be easyfoam or foamagent")
    selected = select_case_ids(campaign, args.case_id)
    if not selected:
        raise ValueError("no execution-pass incomplete cases selected from campaign")
    missing_reference = sorted(set(selected) - set(references))
    if missing_reference:
        raise ValueError("reference document is missing selected cases: " + ", ".join(missing_reference))

    recovered: dict[str, dict[str, Any]] = {}
    scored_rows: dict[str, dict[str, Any]] = {}
    for case_id in selected:
        source = campaign["cases"][case_id]
        raw_case_dir = source.get("artifact", {}).get("case_dir")
        if not isinstance(raw_case_dir, str) or not raw_case_dir:
            raise ValueError(f"{case_id}: campaign record has no artifact.case_dir")
        case_dir = Path(raw_case_dir).resolve()
        if not case_dir.is_dir():
            raise ValueError(f"{case_id}: artifact case directory does not exist: {case_dir}")
        try:
            item = recover_case(case_id, case_dir, references[case_id], adapter=adapter, design=design)
        except Exception as exc:
            item = compact_failure_record(source, case_id, references[case_id], design, adapter, exc)
        source_qoi = source.get("qoi", {}) if isinstance(source.get("qoi"), dict) else {}
        source_comparison = source_qoi.get("comparison", {}) if isinstance(source_qoi.get("comparison"), dict) else {}
        source_candidate = source_qoi.get("candidate", {}) if isinstance(source_qoi.get("candidate"), dict) else {}
        item.setdefault("original", {}).update({
            "campaign_status": source_qoi.get("status"),
            "campaign_missing_metrics": source_comparison.get("missing_metrics", []),
            "campaign_out_of_tolerance_metrics": source_comparison.get("out_of_tolerance_metrics", []),
            "campaign_candidate_missing_metrics": source_candidate.get("missing_metrics", []),
        })
        recovered[case_id] = item
        scored_rows[case_id] = recovery_score_record(source, item)

    overall = aggregate_results(list(scored_rows.values()))
    families: dict[str, dict[str, Any]] = {}
    for family in sorted({row["family"] for row in scored_rows.values()}):
        families[family] = aggregate_results([row for row in scored_rows.values() if row["family"] == family])
    recovery_statuses = [item["recovery"]["status"] for item in recovered.values()]
    comparison_statuses = [item["comparison"].get("status") for item in recovered.values()]
    summary = {
        "schema_version": RECOVERY_VERSION,
        "generated_at": utc_now(),
        "source_campaign": str(campaign_path),
        "adapter": adapter,
        "selected_case_count": len(selected),
        "original_incomplete_case_count": len(selected),
        "final_incomplete_case_count": sum("incomplete" in str(status) for status in comparison_statuses),
        "recovered_complete_count": recovery_statuses.count("recovered_complete"),
        "recovered_out_of_tolerance_count": recovery_statuses.count("recovered_out_of_tolerance"),
        "irrecoverable_incomplete_count": recovery_statuses.count("irrecoverable_incomplete"),
        "comparison_status_counts": {status: comparison_statuses.count(status) for status in sorted(set(comparison_statuses))},
        "overall": overall,
        "families": families,
        "recovery_families": family_summary(recovered),
    }
    manifest = {
        "schema_version": RECOVERY_VERSION,
        "generated_at": summary["generated_at"],
        "scope": "frozen execution-pass cases originally classified incomplete",
        "solver_rerun": False,
        "source_campaign": document_checksum(campaign_path),
        "reference_contract": document_checksum(reference_path),
        "design_contract": document_checksum(design_path),
        "adapter": adapter,
        "selected_case_ids": selected,
        "selection_rule": "execution.status == pass and 'incomplete' in qoi.status",
        "case_statuses": {case_id: item["recovery"] for case_id, item in recovered.items()},
    }
    campaign_recovery = {
        "schema_version": RECOVERY_VERSION,
        "generated_at": summary["generated_at"],
        "dataset": campaign.get("dataset", "extended"),
        "adapter": adapter,
        "run_root": campaign.get("run_root"),
        "source_campaign": str(campaign_path),
        "reference_qois": str(reference_path),
        "design_contract": str(design_path),
        "scope": "selected execution-pass incomplete cases only",
        "overall": overall,
        "families": families,
        "summary": summary,
        "cases": scored_rows,
    }
    candidate_document = {
        "schema_version": "foambench.qoi.recovered_candidate.v1",
        "generated_at": summary["generated_at"],
        "source_campaign": str(campaign_path),
        "reference_qois": str(reference_path),
        "cases": {case_id: item["candidate"] for case_id, item in recovered.items()},
    }
    comparison_document = {
        "schema_version": "foambench.qoi.recovered_comparison.v1",
        "generated_at": summary["generated_at"],
        "source_campaign": str(campaign_path),
        "reference_qois": str(reference_path),
        "cases": {case_id: item["comparison"] for case_id, item in recovered.items()},
    }
    output.mkdir(parents=True, exist_ok=True)
    write_json(output / "campaign_evaluation.json", campaign_recovery)
    write_json(output / "recovered_candidate_qois.json", candidate_document)
    write_json(output / "recovered_comparisons.json", comparison_document)
    write_json(output / "manifest.json", manifest)
    write_json(output / "summary.json", summary)
    for case_id, item in recovered.items():
        family, variant = case_id.split("/", 1)
        write_json(output / "cases" / family / f"{variant}.json", item)
    print(
        f"frozen QoI recovery: {output} "
        f"selected={len(selected)} final_incomplete={summary['final_incomplete_case_count']} "
        f"recovered_complete={summary['recovered_complete_count']} "
        f"recovered_out_of_tolerance={summary['recovered_out_of_tolerance_count']} "
        f"irrecoverable={summary['irrecoverable_incomplete_count']}"
    )
    return 0


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--campaign", required=True, type=Path, help="existing campaign_evaluation.json")
    parser.add_argument("--reference-qois", type=Path, default=DEFAULT_REFERENCE)
    parser.add_argument("--design", type=Path, default=DEFAULT_DESIGN)
    parser.add_argument("--adapter", choices=("easyfoam", "foamagent"))
    parser.add_argument("--output", required=True, type=Path)
    parser.add_argument("--case-id", action="append", help="optional repeated case selection")
    args = parser.parse_args()
    return run(args)


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except (OSError, ValueError, json.JSONDecodeError) as exc:
        print(f"recover_extbench_qoi.py: error: {exc}", file=sys.stderr)
        raise SystemExit(2)
