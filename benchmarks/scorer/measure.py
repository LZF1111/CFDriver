"""Scorer-side adapter. Runs only after the candidate namespace has shut down."""
import json
import math
from pathlib import Path
import os
import re
import shutil
import subprocess
import sys
import hashlib

WORK=Path('/work')
TOOLS=Path('/opt/scorer')


def digest(file):
    with file.open('rb') as f:return hashlib.file_digest(f,'sha256').hexdigest()


def inventory(folder):
    h=hashlib.sha256();count=0;volume=0
    for f in sorted(folder.rglob('*')):
        if f.is_symlink():raise ValueError('Unexpected link in copy')
        if f.is_file():
            h.update(f.relative_to(folder).as_posix().encode()+b'\0'+bytes.fromhex(digest(f)))
            count+=1;volume+=f.stat().st_size
    return {'files':count,'bytes':volume,'sha256':h.hexdigest()}


def times(case):
    return sorted((float(d.name),d) for d in case.iterdir() if d.is_dir() and re.fullmatch(r'[0-9]+(?:\.[0-9]+)?(?:[eE][+-]?\d+)?',d.name)) if case.is_dir() else []


def logs(case):
    if not case.is_dir():return []
    names=[f for f in case.glob('log.*') if re.fullmatch(r'log\.(?:foamRun|[a-zA-Z0-9]+Foam|solver)(?:[._-][\w.-]+)?',f.name) and f.is_file() and f.stat().st_size]
    if not names and (case/'Allrun.out').is_file():names=[case/'Allrun.out']
    return sorted(names)


def prepare(case,ver):
    # All postprocessing is performed on the scoring copy. Keep original outputs intact.
    notes=[]
    if not (case/'system/controlDict').is_file() or not times(case):return notes
    def step(cmd,log):
        with (case/log).open('wb') as out:
            result=subprocess.run(cmd,cwd=case,stdout=out,stderr=subprocess.STDOUT,timeout=150)
        notes.append([cmd[0],result.returncode])
    if ver=='10':
        for k,v in [('writeFormat','ascii'),('writeCompression','off')]:step(['foamDictionary','system/controlDict','-entry',k,'-set',v],'measure.'+k)
        step(['foamFormatConvert'],'measure.format')
    for name,field in [('writeCellCentres','C'),('writeCellVolumes','Vc')]:
        if not (times(case)[-1][1]/field).is_file():
            step(['postProcess' if ver=='10' else 'foamPostProcess','-func',name],'measure.'+name)
    for _,folder in times(case):
        if (folder/'V').is_file() and not (folder/'Vc').exists():shutil.copy2(folder/'V',folder/'Vc')
    return notes


def strict(case,track,cid,meta):
    from benchmarks.evaluation.models import BenchmarkProfile,CaseArtifact
    from benchmarks.evaluation.profiles import load_assets
    from benchmarks.evaluation.pipeline import evaluate_case
    p=BenchmarkProfile.load(TOOLS/f'benchmarks/evaluation/profiles/{track}.json',repository_root=TOOLS)
    bank,refs=load_assets(p)
    notes=prepare(case,meta['version'])
    timed=meta['state']=='timed_out'
    fam,var=p.identity(cid)
    info={'status':'timed_out' if timed else 'completed','timed_out':timed,'return_code':124 if timed else 0,
          'case_id':cid,'family':fam,'variant':var,'replicate':1,'agent_mode':'coding-only','domain_assets_enabled':False,
          'duration_seconds':meta['durationSeconds'],'token_usage':{'total_tokens':meta['tokens']['total']}}
    artifact=CaseArtifact(case_id=cid,dataset=track,family=fam,variant=var,replicate=1,rollout_dir=WORK,
                          workspace_dir=case.parent,case_dir=case if case.is_dir() else None,manifest=info,solver_logs=tuple(logs(case)))
    verdict=evaluate_case(artifact,p,bank[cid],refs[cid],check_mesh=False)
    (WORK/'evaluation.json').write_text(json.dumps(verdict,default=str))
    flags=verdict['scores']
    comp=verdict['qoi'].get('comparison') or {}
    return {'strict':flags['end_to_end_pass'],'E':flags['execution_pass'],'N':flags['numerical_pass'],
            'Q':flags['physics_grounded_qoi_pass'],'failures':verdict['failure_categories'],
            'missing':comp.get('scored_missing_metrics',[]),'outside':comp.get('out_of_tolerance_metrics',[]),
            'measurement':notes,'evaluationSha256':digest(WORK/'evaluation.json')}


def run_script(name):
    with (WORK/(name+'.log')).open('wb') as f:
        subprocess.run([sys.executable,str(TOOLS/name)],cwd=WORK,stdout=f,stderr=f,check=True,timeout=180)


def native(case,track,cid,meta):
    import csv
    for section in ('Basic','Advanced'):(WORK/'Dataset'/section).mkdir(parents=True,exist_ok=True)
    root=WORK/'Dataset'/track.capitalize()/cid
    root.mkdir(parents=True,exist_ok=True)
    if track=='basic':
        # Public reader enumerates all ten siblings even for a one-record evaluation.
        for i in range(1,11):(root.parent/str(i)).mkdir(exist_ok=True)
    gt=WORK/'reference'
    if not any(t>0 for t,d in times(gt)):raise ValueError('Missing solved reference field')
    gt.rename(root/'GT_Files')
    if not case.is_dir():case.mkdir(parents=True)
    case.rename(root/'candidate')
    case=root/'candidate'
    # The upstream execution reader looks exactly one directory below the field root for log.*Foam.
    # Copy a real log only. Do not alter its ending or create a synthetic completion marker.
    found=logs(case)
    if found:
        mirror=case/'solverEvidence';mirror.mkdir(exist_ok=True)
        for idx,log in enumerate(found):shutil.copyfile(log,mirror/f'log.solver{idx}Foam')
    run_script('execution_report.py')
    def row(suffix):
        with (WORK/(track+suffix)).open()as file:r=list(csv.DictReader(file))
        rows=[a for a in r if (a['Dataset'] if track=='advanced' else a['Dataset']+'/'+a['Directory'])==cid]
        if len(rows)!=1:raise ValueError('V2 case missing or duplicated')
        return rows[0]
    raw_passed=bool(int(row('_success_report.csv')['Success']))
    capture=case/'.solver-native'
    passed=raw_passed
    source='delivered_log'
    if (capture/'last.log').is_file() and (capture/'exit').is_file():
        # Use the untouched solver stream. Allrun may append its own postprocessing status lines.
        shutil.copyfile(capture/'last.log',capture/'log.capturedFoam')
        run_script('execution_report.py')
        passed=bool(int(row('_success_report.csv')['Success'])) and (capture/'exit').read_text().strip()=='0'
        source='solver_stdout'
    if times(case) and (case/'system/controlDict').exists() and (case/'constant/polyMesh/points').is_file():
        run_script('nmse_report.py')
        value=float(row('_nmse_report.csv')['NMSE'])
        if not math.isfinite(value):value=None
    else:value=None
    grade=1 if value is not None and value<.1 else .5 if value is not None and value<.3 else 0
    e=passed and meta['state']!='timed_out'
    return {'executionScript':passed,'deliveredLogExecution':raw_passed,'source':source,'E':e,'nmse':value,'grade':grade,'physicalSuccess':e and grade==1,
            'rawPhysicalSuccess':raw_passed and grade==1,'finalTime':times(case)[-1][0] if times(case)else None,
            'referenceTime':times(root/'GT_Files')[-1][0]}


def main():
    meta=json.loads((WORK/'metadata.json').read_text())
    case=WORK/'workspace'/meta['caseRef']
    if not case.resolve().is_relative_to(WORK/'workspace'):raise ValueError('Bad case ref')
    evidence=inventory(WORK/'workspace')
    summary=(strict if meta['suite']=='strict' else native)(case,meta['track'],meta['case'],meta)
    print('MEASURED '+json.dumps({'tree':evidence,**summary},allow_nan=False),flush=True)


if __name__=='__main__':main()
