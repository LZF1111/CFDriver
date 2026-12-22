"""Reference-free measurements from retained OpenFOAM fields and static meshes.

No subprocesses, field writes, fitted constants, or reference values. Unsupported
encodings/BCs/meshes fail closed instead of substituting a different observable.
"""
from __future__ import annotations

import math
import re
import struct
from pathlib import Path

import numpy as np

from .foam_arrays import _bytes, _format, _arch, foam_path, read_label_list, read_vector_list, read_scalar_field


def _body(data: bytes) -> bytes:
    marker = data.find(b"// * * *")
    if marker < 0:
        raise ValueError("mesh header separator absent")
    return data[data.index(b"\n", marker) + 1:]


def _binary_list(data: bytes, code: str, endian: str) -> tuple[list, bytes]:
    match = re.match(rb"\s*(\d+)\s*\(", data)
    if not match:
        raise ValueError("binary list header absent")
    count = int(match[1])
    start = match.end()  # Do not strip bytes: 0x0a/0x20 can be data.
    end = start + count * struct.calcsize(endian + code)
    tail = data[end:]
    if not tail.startswith(b")"):
        raise ValueError("truncated binary list or invalid terminator")
    return list(struct.unpack(f"{endian}{count}{code}", data[start:end])), tail[1:]


def read_faces(path: Path) -> list[list[int]]:
    data = _bytes(path)
    body = _body(data)
    if _format(data) == "binary":
        if not re.search(rb"class\s+faceCompactList\s*;", data[:data.find(b"// * * *")]):
            raise ValueError("only faceCompactList binary faces are supported")
        endian, labels, _ = _arch(data)
        code = "i" if labels == 32 else "q"
        offsets, tail = _binary_list(body, code, endian)
        indices, _ = _binary_list(tail, code, endian)
        if not offsets or offsets[0] != 0 or offsets[-1] != len(indices):
            raise ValueError("invalid compact face offsets")
        if any(b - a < 3 for a, b in zip(offsets, offsets[1:])):
            raise ValueError("invalid face size")
        return [indices[a:b] for a, b in zip(offsets, offsets[1:])]
    match = re.match(rb"\s*(\d+)\s*\(", body)
    if not match:
        raise ValueError("face list header absent")
    faces = []
    position = match.end()
    face_pattern = re.compile(rb"\s*(\d+)\s*\(([^()]*)\)")
    for _ in range(int(match[1])):
        row = face_pattern.match(body, position)
        if not row:
            raise ValueError("invalid ASCII face")
        face = [int(x) for x in row[2].split()]
        if len(face) != int(row[1]) or len(face) < 3:
            raise ValueError("face length mismatch")
        faces.append(face)
        position = row.end()
    if not body[position:].lstrip().startswith(b")"):
        raise ValueError("face count mismatch")
    return faces


def static_mesh(case: Path) -> bool:
    if (case / "constant/dynamicMeshDict").exists():
        return False
    # OpenFOAM 13 can configure motion/topology changes in constant/polyMesh.
    if any((case / "constant/polyMesh" / name).exists() for name in ("mover", "topoChanger", "distributor")):
        return False
    return not any(path.is_dir() and (path / "polyMesh").exists()
                   for path in case.iterdir() if _is_time(path.name))


def _is_time(value: str) -> bool:
    try:
        return math.isfinite(float(value))
    except ValueError:
        return False


def mesh_arrays(case: Path):
    mesh = case / "constant/polyMesh"
    paths = [foam_path(mesh, name) for name in ("points", "faces", "owner", "neighbour")]
    if any(path is None for path in paths):
        raise ValueError("incomplete retained polyMesh")
    points = np.asarray(read_vector_list(paths[0]), dtype=float)
    faces = read_faces(paths[1])
    owner = np.asarray(read_label_list(paths[2]), dtype=int)
    neighbour = np.asarray(read_label_list(paths[3]), dtype=int)
    if len(owner) != len(faces) or len(neighbour) > len(owner) or not len(owner):
        raise ValueError("mesh topology length mismatch")
    if np.min(owner) < 0 or (len(neighbour) and (np.min(neighbour) < 0 or np.max(neighbour) > np.max(owner))):
        raise ValueError("invalid cell indices")
    if not np.isfinite(points).all() or any(min(face) < 0 or max(face) >= len(points) for face in faces):
        raise ValueError("invalid mesh points/face indices")
    return points, faces, owner, neighbour, paths


def planar_face_geometry(points, faces):
    """Oriented area and volume moments, grouped by face size for bounded cost."""
    origin = points.mean(axis=0)
    vectors = np.zeros((len(faces), 3))
    volumes = np.zeros(len(faces))
    moments = np.zeros((len(faces), 3))
    sizes = {}
    for i, face in enumerate(faces):
        sizes.setdefault(len(face), []).append(i)
    for size, ids in sizes.items():
        vertices = points[np.asarray([faces[i] for i in ids])] - origin
        center = vertices.mean(axis=1)
        nxt = np.roll(vertices, -1, axis=1)
        triangles = np.cross(vertices - center[:, None], nxt - center[:, None]) / 2
        area = triangles.sum(axis=1)
        norms = np.linalg.norm(area, axis=1)
        if np.any(norms <= 0):
            raise ValueError("degenerate face")
        distances = np.abs(np.einsum('fvi,fi->fv', vertices - center[:, None], area)) / norms[:, None]
        scale = np.max(np.linalg.norm(vertices - center[:, None], axis=2), axis=1)
        if np.any(distances > 1e-8 * scale[:, None]):
            raise ValueError("nonplanar face: native geometry evidence required")
        # Signed tetrahedra (origin, face center, edge endpoints).
        tetra = np.einsum('fi,fvi->fv', center, np.cross(vertices, nxt)) / 6
        vectors[ids] = area
        volumes[ids] = tetra.sum(axis=1)
        moments[ids] = np.sum(tetra[:, :, None] * (center[:, None] + vertices + nxt) / 4, axis=1)
    return origin, vectors, volumes, moments


def derive_cell_geometry(case: Path):
    if not static_mesh(case):
        raise ValueError("static geometry derivation disabled for changing meshes")
    points, faces, owner, neighbour, paths = mesh_arrays(case)
    origin, areas, face_volumes, face_moments = planar_face_geometry(points, faces)
    count = int(owner.max()) + 1
    volumes = np.zeros(count)
    moments = np.zeros((count, 3))
    closure = np.zeros((count, 3))
    surface = np.zeros(count)
    for cells, sign, sl in ((owner, 1, slice(None)), (neighbour, -1, slice(0, len(neighbour)))):
        np.add.at(volumes, cells, sign * face_volumes[sl])
        np.add.at(moments, cells, sign * face_moments[sl])
        np.add.at(closure, cells, sign * areas[sl])
        np.add.at(surface, cells, np.linalg.norm(areas[sl], axis=1))
    if np.any(volumes <= 0) or not np.isfinite(volumes).all():
        raise ValueError("nonpositive/nonfinite reconstructed cell volume")
    if np.any(np.linalg.norm(closure, axis=1) > 1e-9 * surface):
        raise ValueError("cell face surface does not close")
    centers = moments / volumes[:, None] + origin
    if not np.isfinite(centers).all():
        raise ValueError("nonfinite cell centers")
    return volumes.tolist(), [tuple(row) for row in centers.tolist()], paths


def boundary_specs(case: Path) -> dict:
    path = foam_path(case / "constant/polyMesh", "boundary")
    if path is None:
        raise ValueError("boundary file absent")
    text = _body(_bytes(path)).decode('ascii')
    result = {}
    for name, block in re.findall(r'([\w]+)\s*\{([^{}]*)\}', text):
        start = re.search(r'\bstartFace\s+(\d+)\s*;', block)
        size = re.search(r'\bnFaces\s+(\d+)\s*;', block)
        if start and size:
            result[name] = (int(start[1]), int(size[1]))
    return result


def scalar_boundary(path: Path, patch: str, owners: list[int]) -> tuple[list[float], str]:
    data = _bytes(path)
    # Locate boundaryField after the internal payload, never inside binary data.
    internal = re.search(rb'internalField\s+nonuniform\s+List<scalar>\s*', data)
    if internal and _format(data) == 'binary':
        endian, _, bits = _arch(data)
        _, tail = _binary_list(data[internal.end():], 'f' if bits == 32 else 'd', endian)
    else:
        tail = data
    anchor = re.search(rb'\bboundaryField\s*\{', tail)
    if anchor is None:
        raise ValueError('boundaryField absent')
    tail = tail[anchor.end():]
    # Replace length-delimited binary lists before parsing braces. Binary bytes
    # may themselves contain braces, newlines or apparent dictionary keywords.
    arrays = {}
    if _format(data) == 'binary':
        endian, _, bits = _arch(data)
        parts = []
        while (match := re.search(rb'nonuniform\s+List<scalar>\s*', tail)) is not None:
            values, rest = _binary_list(tail[match.end():], 'f' if bits == 32 else 'd', endian)
            key = f'__array_{len(arrays)}'
            arrays[key] = values
            parts.append(tail[:match.start()] + key.encode())
            tail = rest
        tail = b''.join(parts) + tail
    text = tail.decode('ascii')
    blocks = dict(re.findall(r'([\w]+)\s*\{([^{}]*)\}', text))
    block = blocks.get(patch)
    if block is None:
        raise ValueError(f'patch {patch} has no explicit dictionary')
    bc = re.search(r'\btype\s+(\w+)\s*;', block)
    uniform = re.search(r'\bvalue\s+uniform\s+([-+0-9.eE]+)\s*;', block)
    stored = re.search(r'\bvalue\s+(__array_\d+)\s*;', block)
    listed = re.search(r'\bvalue\s+nonuniform\s+List<scalar>\s+(\d+)\s*\(([^()]*)\)\s*;', block)
    if uniform:
        values, method = [float(uniform[1])] * len(owners), 'stored_boundary_value'
    elif stored:
        values, method = arrays[stored[1]], 'stored_boundary_value'
    elif listed:
        values, method = [float(x) for x in listed[2].split()], 'stored_boundary_value'
        if len(values) != int(listed[1]):
            raise ValueError('boundary list length mismatch')
    elif bc and bc[1] == 'zeroGradient' and path.name.removesuffix('.gz') == 'p':
        internal_values = read_scalar_field(path)
        if re.search(rb'internalField\s+uniform\s+', data):
            values = internal_values * len(owners)
        else:
            values = [internal_values[i] for i in owners]
        method = 'zeroGradient_exact_owner_value'
    else:
        raise ValueError(f'{patch}: unsupported boundary without stored values')
    if len(values) != len(owners) or not all(math.isfinite(x) for x in values):
        raise ValueError('boundary value count/nonfinite mismatch')
    return values, method


def dimensions(path: Path) -> str | None:
    match = re.search(rb'\bdimensions\s*\[([^]]+)\]', _bytes(path)[:4096])
    return ' '.join(match[1].decode('ascii').split()) if match else None


def pump_measurements(case: Path) -> tuple[dict, dict, list[str]]:
    """All retained positive times, with signed inlet phi and boundary p.

    Only the unique inlet/outlet names (case insensitive) are recognized. No
    reference times or values enter extraction; time alignment is comparator work.
    """
    values, evidence, errors = {}, {}, []
    try:
        if not static_mesh(case):
            raise ValueError('pump retained-field fallback requires a static mesh')
        points, faces, owner, _, paths = mesh_arrays(case)
        _, vectors, _, _ = planar_face_geometry(points, faces)
        areas = np.linalg.norm(vectors, axis=1)
        specs = boundary_specs(case)
        names = {}
        for role in ('inlet', 'outlet'):
            matches = [name for name in specs if name.lower() == role]
            if len(matches) != 1:
                raise ValueError(f'ambiguous or absent {role} patch')
            names[role] = matches[0]
        slices = {role: slice(specs[name][0], sum(specs[name])) for role, name in names.items()}
        if any(sl.stop > len(owner) or sl.start == sl.stop for sl in slices.values()):
            raise ValueError('invalid inlet/outlet face range')
    except (OSError, ValueError, RuntimeError) as exc:
        return {}, {}, [str(exc)]
    histories = {'mass_flow_rate': [], 'pressure_rise': []}
    phi_dimension: str | None = None
    refs = {key: set() for key in histories}
    boundary = foam_path(case / 'constant/polyMesh', 'boundary')
    mesh_refs = [str(p.relative_to(case)) for p in [*paths, boundary] if p]
    for directory in sorted((p for p in case.iterdir() if p.is_dir() and _is_time(p.name) and float(p.name) > 0), key=lambda p: float(p.name)):
        for metric, field in (('mass_flow_rate', 'phi'), ('pressure_rise', 'p')):
            path = foam_path(directory, field)
            if path is None:
                continue
            try:
                actual_dimensions = dimensions(path)
                allowed_dimensions = (
                    {'1 0 -1 0 0 0 0', '0 3 -1 0 0 0 0'} if field == 'phi'
                    else {'1 -1 -2 0 0 0 0', '0 2 -2 0 0 0 0'}
                )
                if actual_dimensions not in allowed_dimensions:
                    raise ValueError('unsupported physical dimensions')
                if field == 'phi':
                    phi_dimension = actual_dimensions
                inlet, _ = scalar_boundary(path, names['inlet'], owner[slices['inlet']].tolist())
                if field == 'phi':
                    value = math.fsum(inlet)
                else:
                    outlet, _ = scalar_boundary(path, names['outlet'], owner[slices['outlet']].tolist())
                    value = float(np.average(outlet, weights=areas[slices['outlet']]) - np.average(inlet, weights=areas[slices['inlet']]))
                histories[metric].append({'time': float(directory.name), 'value': value})
                refs[metric].add(str(path.relative_to(case)))
            except (OSError, ValueError, RuntimeError, IndexError) as exc:
                errors.append(f'{directory.name}/{field}: {exc}')
    for metric, history in histories.items():
        if history:
            values[metric] = {'kind': 'time_history', 'quantity': (
                'explicit_mass_flow' if phi_dimension == '1 0 -1 0 0 0 0' else 'explicit_volumetric_flow'
            ) if metric == 'mass_flow_rate' else 'pressure_rise', 'points': history}
            if metric == 'mass_flow_rate':
                    values[metric]['field_dimensions'] = phi_dimension
            else:
                values[metric].update(definition='outlet_minus_inlet_patch_average', source_patches=names)
            evidence[metric] = sorted(refs[metric] | set(mesh_refs))
    return values, evidence, errors
