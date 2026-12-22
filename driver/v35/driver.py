"""CFDriver v3.5 Closed-Loop Front End: Zero-Reference-Solution Verification & Structured Discrepancy Packet."""
from __future__ import annotations

import json
import math
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys

import numpy as np

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / 'v34'))
sys.path.insert(0, str(ROOT / 'v33'))

import flux_evidence as fe
from prepared_fields import check_initialized
from physics import NUMBER, clean, mesh_health, parse_field


def load_requirement_text(case: Path) -> str:
    for p in (case.parent / 'user_requirement.txt', case / 'user_requirement.txt'):
        if p.is_file():
            try:
                return p.read_text('utf8', errors='replace')
            except OSError:
                pass
    return ''


def safe_recover_flux(case: Path, expected_end: float | None, active_openings: list[str]):
    """Recover signed flux histories across active (>0 face) static openings."""
    special = (
        'constant/dynamicMeshDict',
        'constant/MRFProperties',
        'constant/rotatingZoneProperties',
        'constant/polyMesh/mover',
        'constant/polyMesh/topoChanger',
        'constant/polyMesh/distributor',
    )
    if any((case / k).exists() for k in special):
        raise ValueError('Moving mesh or rotating frame requires native solver flux monitor')
    b_txt, mesh_hash = fe.ascii_file(case / 'constant/polyMesh/boundary')
    sizes = {}
    for k, entry in fe.named_blocks(b_txt).items():
        if not re.search(r'\btype\s+patch\s*;', entry):
            continue
        n = re.findall(r'\bnFaces\s+(\d+)\s*;', entry)
        if len(n) == 1 and int(n[0]) > 0:
            sizes[k] = int(n[0])
    if not sizes or not set(active_openings) <= sizes.keys():
        raise ValueError('No active open patches')
    stamps = sorted(
        (float(d.name), d)
        for d in case.iterdir()
        if d.is_dir() and re.fullmatch(NUMBER, d.name)
    )
    if any((d / 'polyMesh').exists() for _, d in stamps):
        raise ValueError('Time-local mesh changes')
    samples = []
    unit = None
    for t_val, folder in stamps:
        if t_val <= 0 or not (folder / 'phi').is_file():
            continue
        field, stamp = fe.ascii_file(folder / 'phi')
        if not re.search(r'\bclass\s+surfaceScalarField\s*;', field):
            raise ValueError('Invalid phi class')
        m_dim = re.findall(r'\bdimensions\s*\[([^\]]+)\]\s*;', field)
        u_cur = fe.UNITS.get(' '.join(m_dim[0].split())) if len(m_dim) == 1 else None
        if not u_cur or (unit is not None and unit != u_cur):
            raise ValueError('Flux dimension mismatch')
        unit = u_cur
        parts = re.split(r'\bboundaryField\s*\{', field)
        if len(parts) != 2:
            raise ValueError('Invalid phi boundaryField')
        blocks = fe.named_blocks(parts[1])
        if not sizes.keys() <= blocks.keys():
            raise ValueError('Incomplete opening support in phi')
        patch_vals = {k: fe.face_sum(blocks[k], n) for k, n in sizes.items()}
        samples.append({'time': t_val, 'timeDirectory': folder.name, 'phiSha256': stamp, 'values': patch_vals})
    if not samples:
        raise ValueError('No positive saved phi field')
    issues = []
    if expected_end is not None and not math.isclose(samples[-1]['time'], expected_end, rel_tol=1e-6, abs_tol=1e-12):
        issues.append('END_TIME_MISMATCH')
    return {
        'schema': 'cfdriver.flux.v2',
        'quantity': 'sum(phi)',
        'sign': 'outward',
        'units': unit,
        'faces': sizes,
        'meshBoundarySha256': mesh_hash,
        'samples': samples,
        'expectedEnd': expected_end,
        'issues': issues,
        'status': 'review' if issues else 'measured',
    }


def check_final_fields_and_flow(case: Path, final_dir: Path, ncells: int | None) -> tuple[list[str], dict]:
    """Inspect saved volume fields at final time for physical positivity, boundedness, and non-trivial flow."""
    issues = []
    summary = {}
    static_mesh = not (case / 'constant/dynamicMeshDict').exists() and not (final_dir / 'polyMesh').exists()
    expected_n = ncells if static_mesh else None
    max_speed = 0.0
    saw_velocity = False

    for fpath in sorted(final_dir.iterdir()):
        if not fpath.is_file() or fpath.name in ('uniform', 'C', 'Vc', 'Cx', 'Cy', 'Cz', 'V'):
            continue
        try:
            head = fpath.read_bytes()[:2048].decode('utf8', errors='ignore')
        except OSError:
            continue
        if not re.search(r'\bclass\s+vol(?:Scalar|Vector)Field\s*;', head):
            continue
        try:
            arr = parse_field(fpath, expected_n)
        except (ValueError, OSError, UnicodeError) as exc:
            issues.append(f'INVALID_FINAL_FIELD {fpath.name}: {str(exc)[:100]}')
            continue

        fmin = float(arr.min())
        fmax = float(arr.max())
        summary[fpath.name] = {'min': fmin, 'max': fmax}

        if fpath.name == 'U' or fpath.name.startswith('U.'):
            saw_velocity = True
            speeds = np.linalg.norm(arr, axis=1)
            max_speed = max(max_speed, float(speeds.max()))
        elif fpath.name == 'rho':
            if fmin <= 0:
                issues.append(f'NONPOSITIVE_DENSITY rho_min={fmin:.4g}')
        elif fpath.name == 'T':
            # Thermodynamic Kelvin temperature check (distinguished from Boussinesq T' around 0)
            t0_file = case / '0/T'
            is_kelvin = fmax > 150.0
            if not is_kelvin and t0_file.is_file():
                try:
                    is_kelvin = float(parse_field(t0_file).max()) > 150.0
                except Exception:
                    pass
            if is_kelvin and fmin <= 0:
                issues.append(f'NONPOSITIVE_KELVIN_TEMPERATURE T_min={fmin:.4g}')
        elif fpath.name.startswith('alpha.'):
            if fmin < -0.02 or fmax > 1.02:
                issues.append(f'UNBOUNDED_PHASE_FRACTION {fpath.name}=[{fmin:.4g},{fmax:.4g}]')

    if saw_velocity and max_speed <= 1e-12:
        issues.append('NO_RESOLVED_FLOW (velocity field identically zero everywhere at final time)')
    return issues, {'maxSpeed': max_speed, 'fields': summary}


def closeout(case: Path, receipt: dict) -> dict:
    findings = []
    discrepancies = []
    req_txt = load_requirement_text(case)

    def add_finding(code: str, detail: str):
        findings.append(code)
        discrepancies.append({'code': code, 'detail': detail})

    initial = check_initialized(case)
    if initial['status'] == 'review':
        for iss in initial['issues']:
            add_finding(iss, f'setFields initialization check flagged {iss}; verify setFieldsDict region box/cylinder coordinates intersect the mesh and setFields ran after final meshing.')

    solver_accepted = bool(receipt.get('passedCloseout'))
    record = {
        'schema': 'cfdriver.delivery.v35',
        'initialization': initial,
        'solverAccepted': solver_accepted,
    }
    if not solver_accepted:
        add_finding('INSPECT_SOLVER_RECEIPT', str(receipt.get('nextAction') or 'Solver closeout gate failed; inspect cfdriver_closeout_receipt.json.'))

    start_time = 0.0
    expected_end = None
    write_control = ''
    write_interval = None
    steady = False
    if (case / 'system/controlDict').is_file():
        cd_clean = clean((case / 'system/controlDict').read_text('utf8', errors='replace'))
        st_m = re.findall(r'(?:^|[\s;{])startTime\s+([0-9Ee.+-]+)\s*;', cd_clean)
        if st_m:
            start_time = float(st_m[0])
        et_m = re.findall(r'(?:^|[\s;{])endTime\s+([0-9Ee.+-]+)\s*;', cd_clean)
        if len(et_m) == 1:
            expected_end = float(et_m[0])
        wc_m = re.findall(r'(?:^|[\s;{])writeControl\s+(\w+)\s*;', cd_clean)
        if wc_m:
            write_control = wc_m[0]
        wi_m = re.findall(r'(?:^|[\s;{])writeInterval\s+([0-9Ee.+-]+)\s*;', cd_clean)
        if wi_m:
            write_interval = float(wi_m[0])
    if (case / 'system/fvSchemes').is_file():
        sch_clean = clean((case / 'system/fvSchemes').read_text('utf8', errors='replace'))
        steady = bool(re.search(r'\bddtSchemes\s*\{[^}]*\bdefault\s+steadyState\s*;', sch_clean))

    stamps = sorted(
        (float(d.name), d)
        for d in case.iterdir()
        if d.is_dir() and re.fullmatch(NUMBER, d.name) and float(d.name) > start_time + 1e-13
    )
    if not stamps:
        add_finding('NO_POSITIVE_TIME', f'No solution time directories beyond startTime={start_time} exist on disk.')
    else:
        end, d = stamps[-1]
        record['savedTime'] = end
        record['savedTimeCount'] = len(stamps)
        if not steady and (expected_end is None or abs(end - expected_end) > max(1e-12, abs(expected_end) * 1e-5)):
            add_finding(
                'CHECK_REQUESTED_FINAL_TIME',
                f'Latest saved time directory is t={end}, whereas controlDict specifies endTime={expected_end}.',
            )

        # Check saved intermediate output cadence when prompt explicitly asked for periodic time saves
        if not steady and expected_end and write_interval and write_interval > 0 and re.search(r'runTime', write_control, re.I):
            asks_cadence = bool(re.search(r'(?:save|write|output|record)(?:[^.\n;]{0,45}?)\bevery\s+[-+0-9.eE]+\s*(?:s|sec|seconds)\b', req_txt, re.I))
            expected_count = int(round((expected_end - start_time) / write_interval))
            if asks_cadence and 2 <= expected_count <= 200 and len(stamps) < expected_count:
                add_finding(
                    'MISSING_INTERMEDIATE_WRITE_TIMES',
                    f'Saved {len(stamps)} post-start time directories, fewer than the {expected_count} snapshots implied by writeInterval={write_interval} up to endTime={expected_end} (ensure writeControl adjustableRunTime and maxDeltaT <= writeInterval).',
                )

        # Mesh patch face-count & field-support verification
        ncells = None
        try:
            mh = mesh_health(case)
            ncells = mh['cells']
            record['meshSummary'] = {'cells': ncells, 'span': mh['span']}
        except Exception as exc:
            record['meshHealthNote'] = str(exc)[:140]

        field_issues, field_stats = check_final_fields_and_flow(case, d, ncells)
        record['finalFields'] = field_stats
        for fi in field_issues:
            code = fi.split()[0]
            add_finding(code, fi)

        mt = case / 'constant/momentumTransport'
        if mt.is_file() and re.search(r'\bsimulationType\s+RAS\s*;', clean(mt.read_text('utf8', errors='replace'))) and re.search(r'\bmodel\s+SpalartAllmaras\s*;', clean(mt.read_text('utf8', errors='replace'))):
            try:
                z = parse_field(d / 'nuTilda')
                if not z.any():
                    add_finding('CHECK_INACTIVE_SA_WORKING_FIELD', 'SpalartAllmaras working variable nuTilda is identically zero everywhere at final time; seed non-zero initial/inlet nuTilda (~3-5 * nu).')
            except (ValueError, OSError):
                add_finding('CHECK_SA_FIELD_SUPPORT', 'SpalartAllmaras is active but final nuTilda field is missing or unreadable.')

        boundary = case / 'constant/polyMesh/boundary'
        if boundary.is_file():
            b_clean = clean(boundary.read_bytes().decode('ascii', errors='replace'))
            all_patches = re.findall(r'([\w.:-]+)\s*\{([^{}]*)\}', b_clean)
            openings = []
            for p_name, p_body in all_patches:
                t_m = re.search(r'\btype\s+(\w+)\s*;', p_body)
                n_m = re.search(r'\bnFaces\s+(\d+)\s*;', p_body)
                if not t_m or not n_m:
                    continue
                p_type, p_faces = t_m[1], int(n_m[1])
                if p_type == 'patch':
                    openings.append((p_name, p_faces))
                if p_faces == 0 and p_type not in ('empty', 'processor', 'processorCyclic') and p_name != 'defaultFaces':
                    add_finding(
                        f'EMPTY_PHYSICAL_PATCH {p_name}',
                        f"Mesh boundary '{p_name}' (type {p_type}) has nFaces = 0! No boundary flux, wall force, or no-slip condition can act on an empty patch; fix blockMesh/snappyHexMesh/topoSet/createPatch geometry.",
                    )

            active = [n for n, s in openings if s > 0]
            old = case / 'postProcessing'
            monitor = old / 'cfdriverSavedFlux'
            has_native_flux_mon = old.is_dir() and any(
                ('patchflowrate' in p.name.lower() or 'massflow' in p.name.lower() or 'surfacefieldvalue' in p.name.lower() or 'flowrate' in p.name.lower())
                for p in old.glob('*')
                if p != monitor
            )
            asks_flux_qoi = bool(re.search(r'\b(?:patchFlowRate|mass[\s-]?flow[\s-]?rate|volumetric[\s-]?flow[\s-]?rate|mass[\s-]?flux[\s-]?ratio|inlet[\s-]?flow|outlet[\s-]?flow)\b', req_txt, re.I))

            if active and (d / 'phi').is_file():
                try:
                    data = safe_recover_flux(case, expected_end=expected_end, active_openings=active)
                    flags = [x for x in data['issues'] if not (steady and x == 'END_TIME_MISMATCH')]
                    for fl in flags:
                        add_finding(fl, f'Flux history check reported {fl}.')
                    record['flux'] = {
                        'units': data['units'],
                        'time': end,
                        'values': data['samples'][-1]['values'],
                        'samples': len(data['samples']),
                    }
                    if not has_native_flux_mon:
                        if monitor.exists() and (monitor / 'provenance.json').is_file():
                            shutil.move(str(monitor), str(case / ('.previous-flux-' + os.urandom(6).hex())))
                        if not monitor.exists():
                            fe.export(data, monitor)
                except (OSError, ValueError, OverflowError) as exc:
                    record['fluxUnavailable'] = str(exc)[:160]
                    if asks_flux_qoi and not has_native_flux_mon:
                        add_finding(
                            'VERIFY_FRAME_OR_PROVIDE_NATIVE_MONITORS',
                            f'Boundary flow rate is requested, automatic static-frame phi recovery is unavailable ({str(exc)[:100]}), and no native surfaceFieldValue/patchFlowRate monitor exists in postProcessing/.',
                        )

    record['findings'] = findings
    record['discrepancies'] = discrepancies
    record['status'] = 'review' if findings else 'locally_checked'
    record['externalAccuracy'] = 'not_assessed'
    if findings:
        record['diagnosticianAction'] = (
            'CLOSED_LOOP_REVIEW_REQUIRED: Resolve the listed discrepancies ('
            + '; '.join(f"{d['code']}: {d['detail']}" for d in discrepancies[:5])
            + ') and re-run `cfdriver run` before finishing.'
        )
    else:
        record['diagnosticianAction'] = 'LOCALLY_CHECKED: All zero-reference-solution execution, mesh, numerical, initialization, and observation checks passed.'
    (case / 'cfdriver_delivery.json').write_text(json.dumps(record, indent=2, allow_nan=False) + '\n', 'utf8')
    return record


def main() -> int:
    args = sys.argv[1:]
    if args and args[0] == 'initialized':
        info = check_initialized(Path(args[1]))
        print(json.dumps(info))
        return 2 if info['status'] == 'review' else 0
    if not args or args[0] != 'delivery':
        proc = subprocess.run(['node', str(ROOT / 'cli/cfdriver_cli.mjs'), *args])
        if not args or args[0] != 'run':
            return proc.returncode
        # Note: even if cfdriver_cli.mjs `run` exited non-zero after writing cfdriver_closeout_receipt.json,
        # still run `closeout()` so `cfdriver_delivery.json` records the unified Structured Discrepancy Packet!
        case = Path(args[1])
        receipt = case / 'cfdriver_closeout_receipt.json'
        if not receipt.is_file():
            return proc.returncode or 2
        report = closeout(case, json.loads(receipt.read_text('utf8')))
        print(json.dumps(report, allow_nan=False))
        return 0 if (proc.returncode == 0 and report['status'] == 'locally_checked') else 2
    case = Path(args[1])
    receipt = case / 'cfdriver_closeout_receipt.json'
    if not receipt.is_file():
        print(json.dumps({'status': 'review', 'findings': ['MISSING_CLOSEOUT_RECEIPT'], 'diagnosticianAction': 'Run `cfdriver run ./case ...` to execute and verify the simulation first.'}))
        return 2
    report = closeout(case, json.loads(receipt.read_text('utf8')))
    print(json.dumps(report, allow_nan=False))
    return 0 if report['status'] == 'locally_checked' else 2


if __name__ == '__main__':
    sys.exit(main())
