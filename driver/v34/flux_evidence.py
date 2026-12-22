"""Recover signed flux histories from the solver's own saved static-mesh face fields."""
from __future__ import annotations

import argparse
from hashlib import sha256
import json
import math
from pathlib import Path
import re
import tempfile

NUMBER = r'[-+]?(?:\d+\.?\d*|\.\d+)(?:[Ee][-+]?\d+)?'
WORD = r'[A-Za-z_][A-Za-z_0-9.-]*'
UNITS = {'1 0 -1 0 0 0 0':'kg/s', '0 3 -1 0 0 0 0':'m3/s'}


def ascii_file(path):
    data=path.read_bytes()
    text=re.sub(r'/\*.*?\*/|//[^\n]*','',data.decode('ascii'),flags=re.S)
    if not re.search(r'\bformat\s+ascii\s*;',text):raise ValueError('Require ASCII fields')
    return text,sha256(data).hexdigest()


def named_blocks(text):
    out={}
    for k,body in re.findall(r'('+WORD+r')\s*\{([^{}]*)\}',text):
        if k in out:raise ValueError(f'Duplicate patch {k}')
        out[k]=body
    return out


def openings(text):
    names={}
    for k,entry in named_blocks(text).items():
        if not re.search(r'\btype\s+patch\s*;',entry):continue
        n=re.findall(r'\bnFaces\s+(\d+)\s*;',entry)
        if len(n)!=1 or not int(n[0]):raise ValueError(f'Invalid opening size for {k}')
        names[k]=int(n[0])
    if not names:raise ValueError('No open patches')
    return names


def face_sum(entry,n):
    values=re.findall(r'\bvalue\s+([^;]+);',entry)
    if len(values)!=1:raise ValueError('Require one stored flux per face')
    text=values[0].strip()
    uniform=re.fullmatch(r'uniform\s+('+NUMBER+r')',text)
    if uniform:result=n*float(uniform[1])
    else:
        m=re.fullmatch(r'nonuniform\s+List<scalar>\s+(\d+)\s*\(([^()]*)\)',text,re.S)
        if not m or int(m[1])!=n:raise ValueError('Mesh and flux list sizes differ')
        words=m[2].split()
        if len(words)!=n or any(not re.fullmatch(NUMBER,v) for v in words):raise ValueError('Bad flux values')
        result=math.fsum(map(float,words))
    if not math.isfinite(result):raise ValueError('Nonfinite flux')
    return result


def recover(case,*,expected_end=None,unit=None,required=()):
    """No extrapolation or inference from the name of the task. All patches share one time grid."""
    case=Path(case)
    if expected_end is not None and (not math.isfinite(expected_end) or expected_end<=0):raise ValueError('Invalid end time')
    if unit is not None and unit not in UNITS.values():raise ValueError('Unknown flux unit')
    if isinstance(required,str) or len(set(required))!=len(required):raise ValueError('Declare distinct opening names')
    special=('constant/dynamicMeshDict','constant/MRFProperties','constant/rotatingZoneProperties',
             'constant/polyMesh/mover','constant/polyMesh/topoChanger','constant/polyMesh/distributor')
    if any((case/k).exists() for k in special):raise ValueError('Check moving mesh or rotating frame separately')
    boundary,mesh_hash=ascii_file(case/'constant/polyMesh/boundary')
    sizes=openings(boundary)
    if not set(required)<=sizes.keys():raise ValueError('Requested opening absent')
    stamps=sorted((float(d.name),d) for d in case.iterdir() if d.is_dir() and re.fullmatch(NUMBER,d.name))
    if any((d/'polyMesh').exists() for t,d in stamps):raise ValueError('Time-local mesh changes')
    if len(stamps)!=len(set(t for t,d in stamps)) or any(not math.isfinite(t) for t,d in stamps):raise ValueError('Ambiguous time axis')
    samples=[]
    for time,folder in stamps:
        if time<=0:continue
        field,stamp=ascii_file(folder/'phi')
        if not re.search(r'\bclass\s+surfaceScalarField\s*;',field) or not re.search(r'\bobject\s+phi\s*;',field):
            raise ValueError('Expected a surface scalar phi field')
        match=re.findall(r'\bdimensions\s*\[([^\]]+)\]\s*;',field)
        units=UNITS.get(' '.join(match[0].split())) if len(match)==1 else None
        if not units or (unit is not None and unit!=units):raise ValueError('Flux dimension mismatch')
        unit=units
        parts=re.split(r'\bboundaryField\s*\{',field)
        if len(parts)!=2:raise ValueError('Invalid boundary field')
        blocks=named_blocks(parts[1])
        if not sizes.keys()<=blocks.keys():raise ValueError('Incomplete opening support')
        patch={k:face_sum(blocks[k],n) for k,n in sizes.items()}
        samples.append({'time':time,'timeDirectory':folder.name,'phiSha256':stamp,'values':patch})
    if not samples:raise ValueError('No positive saved time')
    issues=[]
    if expected_end is not None and not math.isclose(samples[-1]['time'],expected_end,rel_tol=1e-8,abs_tol=1e-13):
        issues.append('END_TIME_MISMATCH')
    if not any(value!=0 for value in samples[-1]['values'].values()):issues.append('NO_RESOLVED_FLOW')
    return {'schema':'cfdriver.flux.v1','quantity':'sum(phi)','sign':'outward','units':unit,'faces':sizes,
            'meshBoundarySha256':mesh_hash,'samples':samples,'expectedEnd':expected_end,'issues':issues,
            'status':'review' if issues or expected_end is None else 'measured',
            'nextAction':('Verify the requested final time and signed flows.' if issues or expected_end is None
                          else 'Check the physical target and any independent conservation constraints.')}


def export(record,destination):
    """Publish measured values together with provenance. Never overwrite existing solver monitors."""
    destination=Path(destination)
    if destination.exists():raise FileExistsError(destination)
    destination.parent.mkdir(parents=True,exist_ok=True)
    with tempfile.TemporaryDirectory(dir=destination.parent) as tmp:
        stage=Path(tmp)/'measurement'
        stage.mkdir()
        for name in record['faces']:
            if not re.fullmatch(WORD,name):raise ValueError('Invalid patch')
            path=stage/f'patchFlowRate(patch={name})'/'0'/'surfaceFieldValue.dat'
            path.parent.mkdir(parents=True)
            rows=['# Derived from saved phi by CFDriver',f'# Selection : patch({name})',f"# Units : {record['units']}",'# Time sum(phi)']
            rows.extend(f"{s['time']:.17g} {s['values'][name]:.17g}" for s in record['samples'])
            path.write_text('\n'.join(rows)+'\n','ascii')
        (stage/'provenance.json').write_text(json.dumps(record,indent=2,allow_nan=False),'utf8')
        stage.rename(destination)


if __name__=='__main__':
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('case',type=Path)
    parser.add_argument('--end',type=float,required=True)
    parser.add_argument('--unit',choices=list(UNITS.values()),required=True)
    parser.add_argument('--patch',action='append',required=True)
    parser.add_argument('--output',type=Path,required=True)
    a=parser.parse_args()
    try:
        r=recover(a.case,expected_end=a.end,unit=a.unit,required=a.patch)
        export(r,a.output)
    except (ValueError,OSError,OverflowError) as exc:
        print(json.dumps({'status':'review','reason':str(exc),'nextAction':'Check mesh, frame, saved times and phi fields.'}))
        raise SystemExit(2)
    print(json.dumps({'status':r['status'],'issues':r['issues'],'last':r['samples'][-1]}))
    raise SystemExit(0 if r['status']=='measured' else 2)
