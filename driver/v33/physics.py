"""Inspect actual OpenFOAM ASCII data against case-specific physical requirements."""
from __future__ import annotations

import argparse
import json
import math
from pathlib import Path
import re

import numpy as np

NUMBER=r'[-+]?(?:\d+(?:\.\d*)?|\.\d+)(?:[Ee][-+]?\d+)?'


def clean(text):
    return re.sub(r'/\*.*?\*/|//[^\n]*','',text,flags=re.S)


def parse_field(path,ncell=None):
    text=clean(path.read_text('utf-8'))
    match=re.search(r'\bclass\s+vol(Scalar|Vector)Field\s*;',text)
    if not match:raise ValueError(f'Not a volume scalar or vector field: {path.name}')
    dim=3 if match[1]=='Vector' else 1
    m=re.search(r'\binternalField\s+uniform\s+([^;]+);',text)
    if m:
        a=np.asarray([float(s) for s in m[1].strip(' ()').split()])
        if not np.isfinite(a).all() or a.size!=dim:raise ValueError(f'Invalid uniform {path.name}')
        return np.broadcast_to(a,(ncell or 1,dim))
    m=re.search(r'\binternalField\s+nonuniform\s+List<(scalar|vector)>\s+(\d+)\s*\((.*?)\)\s*;',text,flags=re.S)
    if not m or int(m[2])<=0 or (ncell and int(m[2])!=ncell) or m[1]!=match[1].lower():
        raise ValueError(f'Invalid field support for {path.name}')
    values=np.fromstring(m[3].replace('(',' ').replace(')',' '),sep=' ')
    if values.size!=int(m[2])*dim or not np.isfinite(values).all():raise ValueError(f'Invalid data for {path.name}')
    return values.reshape(-1,dim)


def mesh_health(case):
    folder=case/'constant/polyMesh'
    raw=(folder/'points').read_bytes()
    body=re.search(rb'\n\s*(\d+)\s*\(',raw)
    if not body:raise ValueError('Cannot read mesh points')
    n=int(body[1])
    header=raw[:body.start()]
    if re.search(rb'\bformat\s+binary\s*;',header):
        if b'MSB' in header or b'scalar=32' in header or raw[body.end()+24*n:].lstrip()[:1]!=b')':
            raise ValueError('Expected little-endian double-precision mesh points')
        coords=np.frombuffer(raw,dtype='<f8',offset=body.end(),count=3*n).reshape(-1,3)
    else:
        values=raw[body.end():].split(b'//',1)[0].replace(b'(',b' ').replace(b')',b' ')
        coords=np.fromstring(values,sep=' ').reshape(-1,3)
    if len(coords)!=n or not np.isfinite(coords).all():raise ValueError('Invalid point data')
    span=np.ptp(coords,axis=0)
    thin=int(np.argmin(span))
    errors=[]
    if np.min(span)<=0:errors.append('DEGENERATE_DOMAIN')
    boundary=clean((folder/'boundary').read_text('utf-8'))
    patches={}
    for label,content in re.findall(r'([\w.:-]+)\s*\{([^{}]*)\}',boundary):
        kind=re.search(r'\btype\s+(\w+)\s*;',content)
        faces=re.search(r'\bnFaces\s+(\d+)\s*;',content)
        if kind and faces:patches[label]={'type':kind[1],'faces':int(faces[1])}
    if not patches:raise ValueError('Missing reconstructed patch list')
    empty_faces=sum(v['faces'] for v in patches.values() if v['type']=='empty')
    with (folder/'owner').open('rb') as f:owner=clean(f.read(2048).decode('latin1'))
    cells=re.search(r'nCells:\s*(\d+)',owner)
    if not cells:
        volume=case/'0/Vc'
        ncells=len(parse_field(volume)) if volume.is_file() else None
        if ncells==1:ncells=None
    else:ncells=int(cells[1])
    if empty_faces and ncells and empty_faces!=2*ncells:errors.append('EMPTY_PATCH_FACE_COUNT_REVIEW')
    return {'cells':ncells,'span':span.tolist(),'thinAxis':thin,'patches':patches,'meshWarnings':errors}


def physical_checks(case,spec):
    case=Path(case)
    mesh=mesh_health(case)
    errors=[];review=list(mesh['meshWarnings']); fields={};measurements={}
    if 'span' in spec and not np.allclose(mesh['span'],spec['span'],rtol=1e-6,atol=1e-12):errors.append('DOMAIN_EXTENT')
    if spec.get('quasi2D') and min(mesh['span'])>=.5*max(mesh['span']):review.append('NO_THIN_DIMENSION')
    if 'gravity' in spec or (spec.get('quasi2D') and (case/'constant/g').is_file()):
        g=clean((case/'constant/g').read_text('utf-8'))
        vec=re.search(r'\bvalue\s*\(([^()]+)\)\s*;',g)
        if not vec:raise ValueError('Missing gravity vector')
        a=np.asarray([float(v) for v in vec[1].split()]);measurements['gravity']=a.tolist()
        if a.shape!=(3,) or not np.all(np.isfinite(a)):raise ValueError('Invalid gravity vector')
        if 'gravity' in spec and not np.allclose(a,spec['gravity'],rtol=1e-7,atol=1e-10):errors.append('GRAVITY_VECTOR')
        if spec.get('quasi2D') and abs(a[mesh['thinAxis']])>1e-7*max(np.linalg.norm(a),1e-10):review.append('GRAVITY_OUT_OF_PLANE')
    for name in spec.get('openings',[]):
        p=mesh['patches'].get(name)
        if not p or p['type']!='patch' or not p['faces']:errors.append('MISSING_FLOW_PATCH '+name)
    for key in ['physicalFields','varyingFields','positive','unitInterval']:
        if not isinstance(spec.get(key,[]),list):raise ValueError('Field lists required')
    times=sorted((float(d.name),d) for d in case.iterdir() if d.is_dir() and re.fullmatch(NUMBER,d.name))
    requested=spec.get('time')
    if requested is not None:times=[(t,d) for t,d in times if math.isclose(t,requested,rel_tol=1e-7,abs_tol=1e-13)]
    if not times:raise ValueError('Requested field time is absent')
    time,d=times[-1]
    expected=None if (case/'constant/dynamicMeshDict').exists() else mesh['cells']
    for name in sorted(set().union(*(spec.get(key,[]) for key in ['physicalFields','varyingFields','positive','unitInterval']))):
        if not re.fullmatch(r'[A-Za-z][\w.]*',name):raise ValueError('Invalid field name')
        try:a=parse_field(d/name,expected)
        except (ValueError,FileNotFoundError,UnicodeError) as exc:
            errors.append('FIELD_UNAVAILABLE '+name);continue
        span=float(np.max(np.ptp(a,axis=0)))
        fields[name]={'min':float(a.min()),'max':float(a.max()),'componentSpan':span}
        if name in spec.get('varyingFields',[]) and span<=max(1e-12,1e-9*float(np.max(abs(a)))):errors.append('UNEXPECTED_UNIFORM '+name)
        if name in spec.get('positive',[]) and a.min()<=0:errors.append('NONPOSITIVE '+name)
        if name in spec.get('unitInterval',[]) and (a.min()<-1e-6 or a.max()>1+1e-6):errors.append('UNBOUNDED_FRACTION '+name)
    if 'requiredReconstruction' in spec:
        schemes=clean((case/'system/fvSchemes').read_text('utf-8'))
        for term,expected in spec['requiredReconstruction'].items():
            actual=re.search(re.escape(term)+r'\s+([^;]+);',schemes)
            if not actual or actual[1].split()!=expected.split():errors.append('SCHEME_MISMATCH '+term)
    return {'status':'reject' if errors else 'review' if review else 'pass','time':time,'errors':errors,'warnings':review,
            'mesh':mesh,'fields':fields,'values':measurements}


if __name__=='__main__':
    cli=argparse.ArgumentParser(description=__doc__)
    cli.add_argument('case',type=Path);cli.add_argument('spec',type=Path)
    args=cli.parse_args()
    result=physical_checks(args.case,json.loads(args.spec.read_text('utf-8')))
    print(json.dumps(result,ensure_ascii=False,indent=2))
    raise SystemExit(0 if result['status']=='pass' else 2)
