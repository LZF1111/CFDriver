"""CFDriver native front end. Preserve the solver receipt and append measurement evidence."""
import json
import os
from pathlib import Path
import re
import subprocess
import sys

from flux_evidence import recover, export

ROOT=Path(__file__).resolve().parents[1]
sys.path.insert(0,str(ROOT/'v33'))
from prepared_fields import check_initialized
from physics import clean, parse_field


def closeout(case,receipt):
    findings=[]
    initial=check_initialized(case)
    if initial['status']=='review':findings.extend(initial['issues'])
    record={'schema':'cfdriver.delivery.1','initialization':initial,'solverAccepted':bool(receipt.get('passedCloseout'))}
    if not record['solverAccepted']:findings.append('INSPECT_SOLVER_RECEIPT')
    stamps=sorted((float(d.name),d) for d in case.iterdir() if d.is_dir() and re.fullmatch(r'\d+(?:\.\d+)?(?:[eE][-+]?\d+)?',d.name) and float(d.name)>0)
    if not stamps:findings.append('NO_POSITIVE_TIME')
    else:
        end,d=stamps[-1]
        record['savedTime']=end
        control=clean((case/'system/controlDict').read_text('utf8'))
        target=re.findall(r'\bendTime\s+([0-9Ee.+-]+)\s*;',control)
        expected=float(target[0]) if len(target)==1 else None
        schemes=clean((case/'system/fvSchemes').read_text('utf8'))
        steady=bool(re.search(r'\bddtSchemes\s*\{[^}]*\bdefault\s+steadyState\s*;',schemes))
        if not steady and (expected is None or abs(end-expected)>max(1e-12,abs(end)*1e-7)):
            findings.append('CHECK_REQUESTED_FINAL_TIME')
        mt=case/'constant/momentumTransport'
        if mt.exists() and re.search(r'\bmodel\s+SpalartAllmaras\s*;',clean(mt.read_text('utf8'))):
            try:
                z=parse_field(d/'nuTilda')
                if not z.any():findings.append('CHECK_INACTIVE_SA_WORKING_FIELD')
            except (ValueError,OSError):findings.append('CHECK_SA_FIELD_SUPPORT')
        boundary=case/'constant/polyMesh/boundary'
        if boundary.exists():
            b=clean(boundary.read_bytes().decode('ascii',errors='replace'))
            openings=re.findall(r'([\w.-]+)\s*\{\s*type\s+patch\s*;[^}]*?nFaces\s+(\d+)',b)
            for name,size in openings:
                if not int(size) and re.search(r'inlet|outlet|jet|inflow|outflow',name,re.I):findings.append('EMPTY_OPENING '+name)
            active=[n for n,s in openings if int(s)>0]
            if active and (d/'phi').exists():
                try:
                    data=recover(case,expected_end=expected,required=active)
                    flags=[x for x in data['issues'] if not (steady and x=='END_TIME_MISMATCH')]
                    findings.extend(flags)
                    record['flux']={'units':data['units'],'time':end,'values':data['samples'][-1]['values'],'samples':len(data['samples'])}
                    old=case/'postProcessing'
                    monitor=old/'cfdriverSavedFlux'
                    if not any('patchflowrate' in p.name.lower() or 'massflow' in p.name.lower() or 'surfacefieldvalue' in p.name.lower() for p in old.glob('*') if p!=monitor):
                        if monitor.exists() and (monitor/'provenance.json').is_file():
                            import shutil
                            shutil.move(str(monitor),str(case/('.previous-flux-'+os.urandom(6).hex())))
                        export(data,monitor)
                except (OSError,ValueError,OverflowError) as exc:
                    record['fluxUnavailable']=str(exc)[:160]
                    findings.append('VERIFY_FRAME_OR_PROVIDE_NATIVE_MONITORS')
    record['findings']=findings
    record['status']='review' if findings else 'locally_checked'
    record['externalAccuracy']='not_assessed'
    (case/'cfdriver_delivery.json').write_text(json.dumps(record,indent=2,allow_nan=False),'utf8')
    return record


def main():
    args=sys.argv[1:]
    if args and args[0]=='initialized':
        info=check_initialized(Path(args[1]));print(json.dumps(info));return 2 if info['status']=='review' else 0
    if not args or args[0]!='delivery':
        proc=subprocess.run(['node',str(ROOT/'cli/cfdriver_cli.mjs'),*args])
        if not args or args[0]!='run' or proc.returncode:return proc.returncode
    case=Path(args[1])
    receipt=case/'cfdriver_closeout_receipt.json'
    if not receipt.is_file():print('No closeout receipt');return 2
    report=closeout(case,json.loads(receipt.read_text('utf8')))
    print(json.dumps(report,allow_nan=False))
    return 0 if report['status']=='locally_checked' else 2


if __name__=='__main__':sys.exit(main())
