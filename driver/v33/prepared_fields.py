"""Inspect actual initialized fields before a solver launch or on a retained case."""
import argparse
from collections import defaultdict
import hashlib
import json
import math
from pathlib import Path
import re

from physics import NUMBER, clean, mesh_health, parse_field


def declared_states(text):
    """Read literal scalar states from setFields' current and legacy dictionary forms."""
    text=clean(text)
    if text.count('{')!=text.count('}') or text.count('(')!=text.count(')'):
        raise ValueError('Malformed setFields dictionary')
    states=defaultdict(set)
    for part in re.findall(r'\b(?:defaultValues|values)\s*\{([^{}]*)\}',text):
        for key,number in re.findall(r'(?:^|(?<=;))\s*([a-zA-Z][\w.]*)\s+('+NUMBER+r')\s*;',part):
            states[key].add(float(number))
    for key,number in re.findall(r'\bvolScalarFieldValue\s+([a-zA-Z][\w.]*)\s+('+NUMBER+r')(?=\s|\)|;)',text):
        states[key].add(float(number))
    if any(not math.isfinite(x) for values in states.values() for x in values):
        raise ValueError('Non-finite scalar assignment in setFieldsDict')
    return {k:sorted(values) for k,values in states.items() if len(values)>1}


def check_initialized(case: Path):
    """A uniform field after nonuniform initialization deserves inspection, even if setFields exited 0."""
    case=Path(case)
    spec=case/'system/setFieldsDict'
    out={'status':'not_applicable','issues':[],'observations':{}}
    if not spec.is_file():return out
    out['setFieldsSha256']=hashlib.sha256(spec.read_bytes()).hexdigest()
    try:
        declared=declared_states(spec.read_text('utf8'))
        mesh=mesh_health(case)
    except (ValueError,OSError) as e:
        return {**out,'status':'review','issues':[f'PREPARED_FIELDS_UNVERIFIED {e}']}
    if not declared:
        return {**out,'status':'not_applicable','reason':'NO_REQUIRED_SCALAR_CONTRAST'}
    for key,values in declared.items():
        evidence={'declaredStates':values}
        out['observations'][key]=evidence
        candidates=[case/sub/key for sub in ('0','constant') if (case/sub/key).is_file()]
        if len(candidates)!=1 or not mesh['cells']:
            out['issues'].append('FIELD_SUPPORT_UNVERIFIED '+key)
            continue
        field=candidates[0]
        try:
            array=parse_field(field,mesh['cells'])
            if array.shape!=(mesh['cells'],1):raise ValueError('Expected one scalar per cell')
        except (OSError,ValueError):
            out['issues'].append('UNREADABLE_INITIAL_FIELD '+key)
            continue
        low,high=float(array.min()),float(array.max())
        evidence.update(path=field.relative_to(case).as_posix(),cells=len(array),min=low,max=high,
                        sha256=hashlib.sha256(field.read_bytes()).hexdigest())
        if high==low:
            out['issues'].append('NO_INITIAL_CONTRAST '+key)
        if key.startswith('alpha.') and (low< -1e-6 or high>1+1e-6):
            out['issues'].append('PHASE_OUT_OF_RANGE '+key)
    out['status']='review' if out['issues'] else 'pass'
    return out


if __name__=='__main__':
    cli=argparse.ArgumentParser(description=__doc__)
    cli.add_argument('case',type=Path)
    result=check_initialized(cli.parse_args().case)
    print(json.dumps(result,indent=2,allow_nan=False))
    raise SystemExit(2 if result['status']=='review' else 0)
