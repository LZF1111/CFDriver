from __future__ import annotations

import gzip
import math
import mmap
import re
import struct
from pathlib import Path
from typing import Any, Iterable

NUMBER = r"[-+]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][-+]?\d+)?"
NONFINITE_RE = re.compile(r"(?<![A-Za-z])[-+]?(?:nan|inf(?:inity)?)(?![A-Za-z])", re.I)
FIELD_CLASS_RE = re.compile(
    r"\bclass\s+(?P<class>(?:vol|surface|point)(?:Scalar|Vector|SphericalTensor|SymmTensor|Tensor)Field)\s*;"
)
FORMAT_RE = re.compile(r"\bformat\s+(?P<format>ascii|binary)\s*;")
OBJECT_RE = re.compile(r"\bobject\s+(?P<object>[^;\s]+)\s*;")
LIST_RE = re.compile(
    rb"nonuniform\s+(?:List<)?(?P<type>scalar|vector|sphericalTensor|symmTensor|tensor|label)>?"
    rb"\s+(?P<count>\d+)\s*\("
)
COMPONENTS = {"scalar": 1, "vector": 3, "sphericalTensor": 1, "symmTensor": 6, "tensor": 9, "label": 1}


def _stats(values: Iterable[float]) -> dict[str, Any]:
    low, high, count, nonfinite = math.inf, -math.inf, 0, 0
    for value in values:
        count += 1
        if math.isfinite(value):
            low, high = min(low, value), max(high, value)
        else:
            nonfinite += 1
    return {
        "count": count,
        "finite": nonfinite == 0,
        "nonfinite_count": nonfinite,
        "min": None if low == math.inf else low,
        "max": None if high == -math.inf else high,
    }


def _binary_list_stats(
    data: bytes | mmap.mmap,
    match: re.Match[bytes],
    width: int,
    byte_order: str,
) -> dict[str, Any]:
    kind = match.group("type").decode("ascii")
    count = int(match.group("count"))
    item_count = count * COMPONENTS[kind]
    start, end = match.end(), match.end() + item_count * width
    if end > len(data) or not bytes(data[end : min(len(data), end + 16)]).lstrip().startswith(b")"):
        raise ValueError("binary field list does not match its declaration")
    unpacked = struct.iter_unpack(byte_order + ("d" if width == 8 else "f"), memoryview(data)[start:end])
    result = _stats(item[0] for item in unpacked)
    result.update({"value_type": kind, "element_count": count, "components": COMPONENTS[kind]})
    return result


def _binary_internal_data(
    data: bytes | mmap.mmap,
    header: str,
) -> tuple[list[dict[str, Any]], dict[str, Any] | None]:
    width_match = re.search(r"scalar=(32|64)", header)
    preferred = int(width_match.group(1)) // 8 if width_match else 8
    byte_order = ">" if "MSB" in header else "<"
    records = []
    for match in LIST_RE.finditer(data):
        for width in (preferred, 4 if preferred == 8 else 8):
            try:
                record = _binary_list_stats(data, match, width, byte_order)
                record["offset"] = match.start()
                records.append(record)
                break
            except ValueError:
                continue
    internal_marker, boundary_marker = data.find(b"internalField"), data.find(b"boundaryField")
    internal = next(
        (record for record in records if record["offset"] > internal_marker and (boundary_marker < 0 or record["offset"] < boundary_marker)),
        None,
    )
    if internal is None and internal_marker >= 0:
        stop = boundary_marker if boundary_marker > internal_marker else min(len(data), internal_marker + 1024)
        section = bytes(data[internal_marker:stop]).decode("ascii", errors="ignore")
        uniform = re.search(rf"internalField\s+uniform\s+(\([^;]+\)|{NUMBER})\s*;", section)
        if uniform:
            internal = _stats(float(token) for token in re.findall(NUMBER, uniform.group(1)))
    return records, internal


def _binary_internal(path: Path, header: str) -> tuple[list[dict[str, Any]], dict[str, Any] | None]:
    if path.suffix == ".gz":
        with gzip.open(path, "rb") as stream:
            return _binary_internal_data(stream.read(), header)
    with path.open("rb") as stream, mmap.mmap(stream.fileno(), 0, access=mmap.ACCESS_READ) as data:
        return _binary_internal_data(data, header)


def _ascii_internal(raw: bytes) -> tuple[list[dict[str, Any]], dict[str, Any] | None, bool]:
    text = raw.decode("utf-8", errors="replace")
    marker = text.find("internalField")
    boundary = text.find("boundaryField", marker + 1) if marker >= 0 else -1
    section = text[marker : boundary if boundary >= 0 else len(text)] if marker >= 0 else ""
    uniform = re.search(rf"internalField\s+uniform\s+(\([^;]+\)|{NUMBER})\s*;", section)
    if uniform:
        internal = _stats(float(token) for token in re.findall(NUMBER, uniform.group(1)))
        return [internal], internal, NONFINITE_RE.search(section) is not None
    listed = re.search(
        rf"internalField\s+nonuniform\s+(?:List<)?(?P<type>scalar|vector|sphericalTensor|symmTensor|tensor)>?"
        rf"\s+(?P<count>\d+)\s*\((?P<body>.*?)\)\s*;",
        section,
        re.S,
    )
    if not listed:
        return [], None, NONFINITE_RE.search(section) is not None
    values = [float(token) for token in re.findall(NUMBER, listed.group("body"))]
    internal = _stats(values)
    kind, count = listed.group("type"), int(listed.group("count"))
    internal["count_matches_declaration"] = len(values) == count * COMPONENTS[kind]
    return [internal], internal, NONFINITE_RE.search(section) is not None


def scan_field(path: Path, base: Path | None = None) -> dict[str, Any]:
    base = base or path.parent
    try:
        if path.suffix == ".gz":
            with gzip.open(path, "rb") as stream:
                header_bytes = stream.read(4096)
        else:
            header_bytes = path.read_bytes()[:4096]
        header = header_bytes.decode("ascii", errors="ignore")
        field_class, field_format = FIELD_CLASS_RE.search(header), FORMAT_RE.search(header)
        if not field_class or not field_format:
            return {"status": "skip", "reason": "not_a_supported_field", "parse_ok": False}
        if field_format.group("format") == "binary":
            records, internal = _binary_internal(path, header)
            nonfinite = any(not record["finite"] for record in records)
        else:
            raw = gzip.open(path, "rb").read() if path.suffix == ".gz" else path.read_bytes()
            records, internal, marker = _ascii_internal(raw)
            nonfinite = marker or any(not record["finite"] for record in records)
        parse_ok = internal is not None and all(record.get("count_matches_declaration", True) for record in records)
        object_match = OBJECT_RE.search(header)
        return {
            "path": str(path.relative_to(base)) if path.is_relative_to(base) else str(path),
            "status": "pass" if parse_ok and not nonfinite else "fail",
            "class": field_class.group("class"),
            "format": field_format.group("format"),
            "field": object_match.group("object") if object_match else path.name.removesuffix(".gz"),
            "internal": internal,
            "finite": not nonfinite,
            "parse_ok": parse_ok,
        }
    except (OSError, ValueError, struct.error) as exc:
        return {"status": "fail", "finite": False, "parse_ok": False, "error": str(exc)}
