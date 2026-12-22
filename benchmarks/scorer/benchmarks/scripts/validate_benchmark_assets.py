#!/usr/bin/env python3
"""Validate bundled FoamBench assets and benchmark references."""
from __future__ import annotations

import argparse
import hashlib
import json
import re
from pathlib import Path
from typing import Any


LOCAL_PATH = re.compile(r"/(?:opt|data1|home)/")


def sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def iter_strings(value: Any):
    if isinstance(value, dict):
        for child in value.values():
            yield from iter_strings(child)
    elif isinstance(value, list):
        for child in value:
            yield from iter_strings(child)
    elif isinstance(value, str):
        yield value


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--benchmark", type=Path, required=True)
    parser.add_argument("--manifest", type=Path, required=True)
    args = parser.parse_args()

    benchmark_path = args.benchmark.resolve(strict=True)
    manifest_path = args.manifest.resolve(strict=True)
    benchmark = json.loads(benchmark_path.read_text(encoding="utf-8"))
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    assets = manifest.get("assets")
    if not isinstance(benchmark, dict) or not isinstance(assets, dict):
        raise ValueError("benchmark and asset manifest roots must be objects")

    local_paths = [text for text in iter_strings(benchmark) if LOCAL_PATH.search(text)]
    if local_paths:
        raise ValueError(f"benchmark contains {len(local_paths)} machine-local absolute path(s)")

    repo_root = benchmark_path.parent.parent
    referenced: set[str] = set()
    case_count = 0
    reference_count = 0
    for case_id, case in benchmark.items():
        declarations = case.get("_external_assets", [])
        if declarations:
            case_count += 1
        for declaration in declarations:
            asset_id = declaration.get("asset_id")
            target = Path(declaration.get("target", ""))
            if not isinstance(asset_id, str) or asset_id not in assets:
                raise ValueError(f"{case_id}: unknown asset_id {asset_id!r}")
            if target.is_absolute() or ".." in target.parts:
                raise ValueError(f"{case_id}: unsafe asset target {str(target)!r}")
            referenced.add(asset_id)
            reference_count += 1

    for asset_id, record in assets.items():
        relative = Path(record.get("path", ""))
        if relative.is_absolute() or ".." in relative.parts:
            raise ValueError(f"{asset_id}: unsafe manifest path")
        path = repo_root / relative
        if not path.is_file():
            raise ValueError(f"{asset_id}: missing file {path}")
        expected = record.get("sha256")
        if not isinstance(expected, str) or sha256(path) != expected:
            raise ValueError(f"{asset_id}: SHA-256 mismatch")

    unreferenced = sorted(set(assets) - referenced)
    if unreferenced:
        raise ValueError("unreferenced manifest assets: " + ", ".join(unreferenced))
    print(f"validated {len(assets)} assets, {reference_count} references, and {case_count} cases")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
