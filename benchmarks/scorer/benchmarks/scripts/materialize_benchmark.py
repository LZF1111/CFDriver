#!/usr/bin/env python3
"""Materialize OpenFOAM cases from a FoamBench JSON export.

The Basic benchmark uses ``family/variant`` identifiers while Advanced uses
single-component identifiers. This script deliberately keeps either
representation lossless: it only creates the case tree and a manifest; it
does not edit controlDict files or shorten the requested simulation.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import shutil
import sys
from pathlib import Path
from typing import Any


CASE_KEY = re.compile(r"^[^/\\]+(?:/[^/\\]+)?$")
COMMAND_MARKERS = (
    "decomposePar",
    "runParallel",
    "reconstructPar",
    "topoSet",
    "setFields",
    "checkMesh",
    "createPatch",
    "blockMesh",
    "foamRun",
    "foamPostProcess",
)


def sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def tree_sha256(root: Path) -> str:
    """Hash relative paths and bytes, independent of directory iteration order."""
    digest = hashlib.sha256()
    for path in sorted(p for p in root.rglob("*") if p.is_file()):
        relative = path.relative_to(root).as_posix().encode("utf-8")
        digest.update(len(relative).to_bytes(8, "big"))
        digest.update(relative)
        digest.update(bytes.fromhex(sha256_file(path)))
    return digest.hexdigest()


def safe_relative_key(key: str) -> Path:
    path = Path(key)
    if path.is_absolute() or key.startswith(("/", "\\")):
        raise ValueError(f"absolute case key is not allowed: {key!r}")
    if any(part in ("", ".", "..") for part in path.parts):
        raise ValueError(f"unsafe case key: {key!r}")
    if len(path.parts) < 1:
        raise ValueError(f"empty case key: {key!r}")
    return path


def variant_sort_key(case_id: str) -> tuple[Any, ...]:
    family, variant = case_id.split("/", 1) if "/" in case_id else (case_id, "default")
    chunks = re.split(r"(\d+)", variant)
    normalized: list[Any] = []
    for chunk in chunks:
        normalized.append((0, int(chunk)) if chunk.isdigit() else (1, chunk))
    return (family, normalized)


def choose_case_ids(data: dict[str, Any], requested: list[str] | None, excluded: set[str] | None = None) -> list[str]:
    excluded = excluded or set()
    if requested:
        unknown = sorted(set(requested) - set(data))
        if unknown:
            raise ValueError("case id(s) not found: " + ", ".join(unknown))
        return requested
    families: dict[str, list[str]] = {}
    for case_id in data:
        if not CASE_KEY.match(case_id):
            raise ValueError(f"unsafe case id: {case_id!r}")
        family = case_id.split("/", 1)[0] if "/" in case_id else case_id
        families.setdefault(family, []).append(case_id)
    return [sorted(ids, key=variant_sort_key)[0] for _, ids in sorted(families.items()) if ids and sorted(ids, key=variant_sort_key)[0] not in excluded]


def materialize_assets(case_id: str, spec: dict[str, Any], case_root: Path | None,
                       source: Path, asset_manifest: dict[str, Any] | None = None) -> list[dict[str, str]]:
    """Verify declared geometry and optionally copy it, without reference case files."""
    records = []
    if spec.get("_external_assets"):
        if asset_manifest is None:
            raise ValueError(f"{case_id}: external assets declared but no asset manifest was found")
        entries = asset_manifest.get("assets", {})
        for asset in spec["_external_assets"]:
            if not isinstance(asset, dict) or not isinstance(asset.get("asset_id"), str) or not isinstance(asset.get("target"), str):
                raise ValueError(f"{case_id}: malformed external asset declaration")
            asset_id = asset["asset_id"]
            record = entries.get(asset_id)
            if not isinstance(record, dict):
                raise ValueError(f"{case_id}: unknown asset_id {asset_id!r}")
            asset_path = Path(record.get("path", ""))
            if asset_path.is_absolute() or ".." in asset_path.parts:
                raise ValueError(f"{case_id}: unsafe asset path for {asset_id!r}")
            asset_file = source.parent.parent / asset_path
            if not asset_file.is_file():
                raise ValueError(f"{case_id}: asset file does not exist: {asset_file}")
            expected = record.get("sha256")
            if not isinstance(expected, str) or sha256_file(asset_file) != expected:
                raise ValueError(f"{case_id}: SHA-256 mismatch for asset {asset_id!r}")
            relative = safe_relative_key(asset["target"])
            records.append({"asset_id": asset_id, "target": relative.as_posix(), "sha256": expected})
            if case_root is not None:
                target = case_root / relative
                if not target.resolve().is_relative_to(case_root.resolve()):
                    raise ValueError(f"{case_id}: asset target escapes case root")
                target.parent.mkdir(parents=True, exist_ok=True)
                shutil.copyfile(asset_file, target)
    return records


def materialize_case(case_id: str, spec: dict[str, Any], case_root: Path, source: Path, asset_manifest: dict[str, Any] | None = None) -> dict[str, Any]:
    case_root.mkdir(parents=True, exist_ok=False)
    allrun = spec.get("Allrun")
    blocked = not isinstance(allrun, str)
    if blocked:
        allrun = ""
    materialize_assets(case_id, spec, case_root, source, asset_manifest)
    for key, content in spec.items():
        if key == "usr_requirement" or key.startswith("_") or key == "reference_subcases":
            continue
        relative = safe_relative_key(key)
        if not isinstance(content, str):
            raise ValueError(f"{case_id}: file content for {key!r} is not text")
        target = case_root / relative
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(content, encoding="utf-8", newline="")
        if key == "Allrun":
            target.chmod(target.stat().st_mode | 0o111)
    if blocked:
        (case_root / "BLOCKED_REFERENCE.txt").write_text(
            "This task has no runnable reference case. See the repair status report.\n"
            + str(spec.get("usr_requirement", "")) + "\n",
            encoding="utf-8",
        )
    operations = [marker for marker in COMMAND_MARKERS if re.search(rf"\b{re.escape(marker)}\b", allrun)]
    family, variant = case_id.split("/", 1) if "/" in case_id else (case_id, "default")
    return {
        "case_id": case_id,
        "family": family,
        "variant": variant,
        "source_json": str(source.resolve()),
        "source_json_sha256": sha256_file(source),
        "usr_requirement": spec.get("usr_requirement", ""),
        "allrun": allrun,
        "workflow_operations": operations,
        "case_sha256": tree_sha256(case_root),
        "file_count": sum(1 for p in case_root.rglob("*") if p.is_file()),
    }


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--benchmark", type=Path, required=True)
    parser.add_argument("--output-root", type=Path, required=True)
    parser.add_argument("--case-id", action="append", help="select a case; repeat to select several")
    parser.add_argument("--status", type=Path, help="repair status JSON; blocked cases are excluded from default selection")
    parser.add_argument("--asset-manifest", type=Path, help="asset manifest; defaults to benchmarks/assets/manifest.json next to the benchmark")
    parser.add_argument("--allow-existing", action="store_true", help="allow an existing empty output root")
    args = parser.parse_args()

    source = args.benchmark.resolve(strict=True)
    output = args.output_root.resolve()
    data = json.loads(source.read_text(encoding="utf-8"))
    if not isinstance(data, dict):
        raise ValueError("benchmark JSON root must be an object")
    asset_manifest_path = args.asset_manifest.resolve() if args.asset_manifest else source.parent / "assets" / "manifest.json"
    asset_manifest = None
    if asset_manifest_path.exists():
        asset_manifest = json.loads(asset_manifest_path.read_text(encoding="utf-8"))
    status_path = args.status
    if status_path is None:
        candidates = [
            source.with_name(source.name.replace("_repaired.json", "_repair_status.json")),
            source.with_name(source.name.replace(".json", "_repair_status.json")),
        ]
        status_path = next((candidate for candidate in candidates if candidate.exists()), None)
    excluded: set[str] = set()
    if status_path and status_path.exists() and not args.case_id:
        status_data = json.loads(status_path.read_text(encoding="utf-8"))
        excluded = set(status_data.get("excluded_from_default_scientific_denominator", []))
    case_ids = choose_case_ids(data, args.case_id, excluded)
    if output.exists():
        existing = list(output.iterdir())
        if existing and not args.allow_existing:
            raise ValueError(f"output root is not empty: {output}; choose a new path or --allow-existing")
    output.mkdir(parents=True, exist_ok=True)
    track = output.name
    cases: list[dict[str, Any]] = []
    for case_id in case_ids:
        safe_name = case_id.replace("/", "__")
        case_dir = output / safe_name / "case"
        if case_dir.parent.exists():
            raise ValueError(f"case output already exists: {case_dir.parent}")
        metadata = materialize_case(case_id, data[case_id], case_dir, source, asset_manifest)
        metadata["track"] = track
        metadata_path = case_dir.parent / "metadata.json"
        metadata_path.write_text(json.dumps(metadata, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
        cases.append({"case_id": case_id, "relative_dir": safe_name, **metadata})
    manifest = {
        "schema_version": "m0.materialized.v1",
        "track": track,
        "benchmark": str(source),
        "benchmark_sha256": sha256_file(source),
        "selection": "first_sorted_variant_per_family" if not args.case_id else "explicit_case_ids",
        "case_count": len(cases),
        "cases": cases,
    }
    (output / "manifest.json").write_text(json.dumps(manifest, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(f"materialized {len(cases)} cases into {output}")
    for item in cases:
        print(f"  {item['track']}: {item['case_id']} ({','.join(item['workflow_operations']) or 'no detected operations'})")
    return 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except (OSError, ValueError, json.JSONDecodeError) as exc:
        print(f"materialize_benchmark.py: error: {exc}", file=sys.stderr)
        raise SystemExit(2)
