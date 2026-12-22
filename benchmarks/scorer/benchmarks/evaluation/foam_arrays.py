#!/usr/bin/env python3
"""Read complete OpenFOAM primitive arrays for v3 scientific QoIs."""
from __future__ import annotations

import gzip
import re
import struct
from pathlib import Path
from typing import Literal


NUMBER = rb"[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?"


class FoamArrayError(RuntimeError):
    """Raised when a primitive array cannot be decoded unambiguously."""


def _bytes(path: Path) -> bytes:
    return gzip.decompress(path.read_bytes()) if path.suffix == ".gz" else path.read_bytes()


def _header(data: bytes) -> bytes:
    end = data.find(b"// * * *")
    return data[: end if end >= 0 else min(len(data), 4096)]


def _format(data: bytes) -> Literal["ascii", "binary"]:
    match = re.search(rb"\bformat\s+(ascii|binary)\s*;", _header(data))
    if not match:
        raise FoamArrayError("OpenFOAM header has no format entry")
    return match.group(1).decode("ascii")  # type: ignore[return-value]


def _arch(data: bytes) -> tuple[str, int, int]:
    match = re.search(rb'\barch\s+"([^\"]+)"\s*;', _header(data))
    arch = match.group(1).decode("ascii") if match else "LSB;label=32;scalar=64"
    endian = ">" if arch.startswith("MSB") else "<"
    label = int(re.search(r"label=(32|64)", arch).group(1)) if "label=" in arch else 32
    scalar = int(re.search(r"scalar=(32|64)", arch).group(1)) if "scalar=" in arch else 64
    return endian, label, scalar


def _list_payload(data: bytes, marker: bytes | None = None) -> tuple[int, bytes]:
    if marker is None:
        header_end = data.find(b"// * * *")
        search = data[header_end if header_end >= 0 else 0 :]
        match = re.search(rb"\b(\d+)\s*\(", search)
        offset = (header_end if header_end >= 0 else 0) + (match.end() if match else 0)
    else:
        match = re.search(marker + rb"\s+(\d+)\s*\(", data)
        offset = match.end() if match else 0
    if not match:
        raise FoamArrayError("OpenFOAM nonuniform list header was not found")
    while offset < len(data) and data[offset : offset + 1] in (b"\n", b"\r"):
        offset += 1
    return int(match.group(1)), data[offset:]


def _ascii_body(payload: bytes) -> bytes:
    end = payload.rfind(b")")
    return payload[:end] if end >= 0 else payload


def read_scalar_field(path: Path) -> list[float]:
    data = _bytes(path)
    uniform = re.search(rb"internalField\s+uniform\s+(" + NUMBER + rb")", data)
    if uniform:
        return [float(uniform.group(1))]
    count, payload = _list_payload(data, rb"internalField\s+nonuniform\s+List<scalar>")
    if _format(data) == "ascii":
        values = [float(token) for token in re.findall(NUMBER, _ascii_body(payload))[:count]]
    else:
        endian, _, scalar_bits = _arch(data)
        code = "f" if scalar_bits == 32 else "d"
        size = scalar_bits // 8
        values = list(struct.unpack(f"{endian}{count}{code}", payload[: count * size]))
    if len(values) != count:
        raise FoamArrayError(f"{path}: declared {count} scalars but decoded {len(values)}")
    return values


def read_vector_field(path: Path) -> list[tuple[float, float, float]]:
    data = _bytes(path)
    count, payload = _list_payload(data, rb"internalField\s+nonuniform\s+List<vector>")
    return _decode_vectors(path, data, count, payload)


def read_vector_list(path: Path) -> list[tuple[float, float, float]]:
    data = _bytes(path)
    count, payload = _list_payload(data)
    return _decode_vectors(path, data, count, payload)


def _decode_vectors(path: Path, data: bytes, count: int, payload: bytes) -> list[tuple[float, float, float]]:
    if _format(data) == "ascii":
        rows = re.findall(rb"\(\s*(" + NUMBER + rb")\s+(" + NUMBER + rb")\s+(" + NUMBER + rb")\s*\)", _ascii_body(payload))
        values = [(float(x), float(y), float(z)) for x, y, z in rows[:count]]
    else:
        endian, _, scalar_bits = _arch(data)
        code = "f" if scalar_bits == 32 else "d"
        size = scalar_bits // 8
        flat = struct.unpack(f"{endian}{count * 3}{code}", payload[: count * 3 * size])
        values = list(zip(flat[0::3], flat[1::3], flat[2::3]))
    if len(values) != count:
        raise FoamArrayError(f"{path}: declared {count} vectors but decoded {len(values)}")
    return values


def read_label_list(path: Path) -> list[int]:
    data = _bytes(path)
    count, payload = _list_payload(data)
    if _format(data) == "ascii":
        values = [int(token) for token in re.findall(rb"[-+]?\d+", _ascii_body(payload))[:count]]
    else:
        endian, label_bits, _ = _arch(data)
        code = "i" if label_bits == 32 else "q"
        size = label_bits // 8
        values = list(struct.unpack(f"{endian}{count}{code}", payload[: count * size]))
    if len(values) != count:
        raise FoamArrayError(f"{path}: declared {count} labels but decoded {len(values)}")
    return values


def foam_path(directory: Path, name: str) -> Path | None:
    for candidate in (directory / name, directory / f"{name}.gz"):
        if candidate.is_file():
            return candidate
    return None
