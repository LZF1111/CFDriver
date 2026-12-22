#!/usr/bin/env node
// bench/sota_v2/cfdriver_cli.mjs
// CFDriver 2.0 Unified Autonomous Simulation Compiler, Tutorial Indexer,
// Zero-Token Symbolic Repairer, and Scientific Closeout Engine.
//
// Exposes 4 deterministic subcommands to the CFDriver 2.0 agent:
//   1) `search <query>`: Indexes the installed OpenFOAM-13 official tutorials tree (252 cases)
//      and returns the top-matching verified v13 skeletons with exact solver, fvModels,
//      momentumTransport, thermophysical, mesh, and functionObject metadata (<30 ms, 0 tokens).
//   2) `clone <tutorialRelPath> <destDir>`: Copies a clean official OpenFOAM-13 tutorial skeleton.
//   3) `verify <caseDir> [--fix] [--qois q1,q2]`: Runs `verifyCaseGraph` + `repairCaseSymbolic`
//      (`foam_physir_compiler.js` + `foam_symbolic_repair.js`) to check & repair cross-file
//      field/patch/dimension/dialect/control invariants in <5 ms at 0 LLM tokens.
//   4) `run <caseDir> [--cores N] [--prep "cmd1 && cmd2"] [--solver "foamRun"] [--timeout S]`:
//      Executes preprocessing + solver on OpenFOAM-13, applies automatic Tier-1 symbolic log
//      repair on crash, runs guaranteed `reconstructPar` + all-time `writeCellCentres` &
//      `writeCellVolumes` + `checkMesh` + finite-field/Courant/QoI closeout verification, and
//      emits the formal run receipt (`log.foamRun` + `cfdriver_closeout_receipt.json`).

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  loadCaseFilesMap,
  verifyCaseGraph,
  compilePhysIRToCase,
  auditCaseAgainstRequirement,
  stripFoamComments,
} from '../src/foam_physir_compiler.js';
import {
  repairCaseSymbolic,
  repairNumericalConvergence,
  classifyRuntimeLog,
} from '../src/foam_symbolic_repair.js';
import {
  auditCompletedCase,
} from '../src/foam_numerical_audit.js';
import {
  runPhysicalDiagnostics,
} from '../src/foam_physical_diagnostics.js';
import {
  injectFunctionObjectsIntoCase,
  compileSensitivityBranches,
} from '../src/foam_postproc_compiler.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const OF13_TUTORIALS_ROOT = process.env.CFDRIVER_OF13_TUTORIALS || process.env.FOAM_TUTORIALS || '/opt/openfoam13/tutorials';
const PYTHON_EXE = process.env.CFDRIVER_PYTHON || 'python3';
const REMOTE_EXEC_PY = path.join(__dirname, 'of_remote_exec.py');

function parseAllrunCommands(allrunText = '') {
  const cmds = [];
  for (const raw of String(allrunText || '').split(/\r?\n/)) {
    const ln = raw.trim();
    if (!ln || ln.startsWith('#')) continue;
    const m = ln.match(/^run(?:Application|Parallel)\s+(?:-[a-z]\s+)*(.+)$/);
    if (m) cmds.push(m[1].trim());
    else if (/^(?:cp|blockMesh|snappyHexMesh|extrudeMesh|transformPoints|topoSet|createPatch|setFields|refineMesh|mirrorMesh)\b/.test(ln)) {
      cmds.push(ln);
    }
  }
  return cmds;
}

function buildTutorialIndex(tutRoot) {
  const cacheFile = path.join(path.dirname(tutRoot), 'cfdriver_of13_tutorial_index_v25.json');
  if (fs.existsSync(cacheFile)) {
    try { return JSON.parse(fs.readFileSync(cacheFile, 'utf8')); } catch {}
  }
  const entries = [];
  function walk(dir) {
    let list;
    try { list = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    if (fs.existsSync(path.join(dir, 'system', 'controlDict'))) {
      const rel = path.relative(tutRoot, dir).split(path.sep).join('/');
      const cd = fs.readFileSync(path.join(dir, 'system', 'controlDict'), 'utf8');
      const cleanCd = stripFoamComments(cd);
      const app = (cleanCd.match(/application\s+([A-Za-z0-9_]+)\s*;/) || [])[1] || '';
      const solver = (cleanCd.match(/solver\s+([A-Za-z0-9_]+)\s*;/) || [])[1] || '';
      const fvs = fs.existsSync(path.join(dir, 'system', 'fvSchemes'))
        ? stripFoamComments(fs.readFileSync(path.join(dir, 'system', 'fvSchemes'), 'utf8'))
        : '';
      const isSteady = /\bddtSchemes\s*\{[^}]*\bdefault\s+steadyState\s*;/.test(fvs) || /steady/i.test(rel);
      const sysFiles = fs.existsSync(path.join(dir, 'system')) ? fs.readdirSync(path.join(dir, 'system')) : [];
      const constFiles = fs.existsSync(path.join(dir, 'constant')) ? fs.readdirSync(path.join(dir, 'constant')) : [];
      const zeroFiles = fs.existsSync(path.join(dir, '0'))
        ? fs.readdirSync(path.join(dir, '0'))
        : (fs.existsSync(path.join(dir, '0.orig')) ? fs.readdirSync(path.join(dir, '0.orig')) : []);
      let allrun = '';
      if (fs.existsSync(path.join(dir, 'Allrun'))) {
        allrun = fs.readFileSync(path.join(dir, 'Allrun'), 'utf8').slice(0, 1400);
      }
      const allrunCommands = parseAllrunCommands(allrun);
      let mt = '';
      if (fs.existsSync(path.join(dir, 'constant', 'momentumTransport'))) {
        mt = fs.readFileSync(path.join(dir, 'constant', 'momentumTransport'), 'utf8').slice(0, 400);
      }
      let fvm = '';
      if (fs.existsSync(path.join(dir, 'constant', 'fvModels'))) {
        fvm = fs.readFileSync(path.join(dir, 'constant', 'fvModels'), 'utf8').slice(0, 500);
      }
      entries.push({
        relPath: rel,
        application: app,
        solver,
        isSteady,
        zeroFiles,
        constFiles,
        sysFiles,
        allrunCommands,
        allrunSnippet: allrun,
        searchText: [rel, app, solver, isSteady ? 'steady steadystate simple' : 'transient pimple piso', ...zeroFiles, ...constFiles, ...sysFiles, allrun, mt, fvm].join(' ').toLowerCase(),
      });
      return;
    }
    for (const d of list) {
      if (d.isDirectory()) walk(path.join(dir, d.name));
    }
  }
  walk(tutRoot);
  try { fs.writeFileSync(cacheFile, JSON.stringify(entries, null, 2)); } catch {}
  return entries;
}

function searchTutorials(query, topK = 6) {
  const idx = buildTutorialIndex(OF13_TUTORIALS_ROOT);
  const qLower = String(query || '').toLowerCase();
  const wantsSteady = /\b(steady|simple|simplefoam|rhosimplefoam)\b/.test(qLower);
  const wantsTransient = /\b(transient|pimple|piso|unsteady)\b/.test(qLower);
  const terms = qLower.split(/[^a-z0-9_+.-]+/).filter(t => t.length >= 2);
  const scored = idx.map(item => {
    let score = 0;
    for (const t of terms) {
      if (item.relPath.toLowerCase().includes(t)) score += 6;
      if ((item.solver || '').toLowerCase() === t) score += 8;
      if (item.searchText.includes(t)) score += 2;
    }
    if (wantsSteady && item.isSteady) score += 10;
    if (wantsTransient && !item.isSteady) score += 4;
    return { score, item };
  }).filter(x => x.score > 0).sort((a, b) => b.score - a.score);
  return scored.slice(0, topK).map(x => ({
    score: x.score,
    tutorialPath: x.item.relPath,
    application: x.item.application,
    solver: x.item.solver,
    isSteady: x.item.isSteady,
    zeroFiles: x.item.zeroFiles,
    constFiles: x.item.constFiles,
    sysFiles: x.item.sysFiles,
    allrunCommands: x.item.allrunCommands,
    allrunSnippet: x.item.allrunSnippet.trim(),
  }));
}

function copyDirRecursive(src, dst) {
  fs.mkdirSync(dst, { recursive: true });
  for (const e of fs.readdirSync(src, { withFileTypes: true })) {
    if (e.name === 'dynamicCode' || /^processor\d+$/.test(e.name)) continue;
    const s = path.join(src, e.name);
    const d = path.join(dst, e.name);
    if (e.isDirectory()) copyDirRecursive(s, d);
    else if (e.isFile()) fs.copyFileSync(s, d);
  }
}

function copyDirFastSnapshot(src, dst) {
  fs.mkdirSync(dst, { recursive: true });
  const numDirs = [];
  const entries = fs.readdirSync(src, { withFileTypes: true });
  for (const e of entries) {
    if (e.isDirectory() && /^[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?$/.test(e.name)) {
      const t = Number(e.name);
      if (Number.isFinite(t)) numDirs.push({ name: e.name, time: t });
    }
  }
  numDirs.sort((a, b) => a.time - b.time);
  const keepTimes = numDirs.length > 40
    ? new Set([numDirs[0].name, ...numDirs.slice(-10).map(x => x.name)])
    : null;
  for (const e of entries) {
    if (e.name === 'dynamicCode' || /^processor\d+$/.test(e.name)) continue;
    if (keepTimes && e.isDirectory() && /^[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?$/.test(e.name) && !keepTimes.has(e.name)) {
      continue;
    }
    const s = path.join(src, e.name);
    const d = path.join(dst, e.name);
    if (e.isDirectory()) copyDirRecursive(s, d);
    else if (e.isFile()) fs.copyFileSync(s, d);
  }
}

function loadNearbyRequirement(caseDir, explicitReqPath = '') {
  const candidates = [
    explicitReqPath ? path.resolve(explicitReqPath) : null,
    path.join(path.dirname(path.resolve(caseDir)), 'user_requirement.txt'),
    path.join(path.resolve(caseDir), 'user_requirement.txt'),
  ].filter(Boolean);
  for (const p of candidates) {
    if (fs.existsSync(p)) {
      try { return fs.readFileSync(p, 'utf8'); } catch {}
    }
  }
  return '';
}

async function savePatchedFiles(caseDir, beforeMap, afterMap) {
  const written = [];
  for (const [rel, content] of Object.entries(afterMap)) {
    if (beforeMap[rel] !== content) {
      const full = path.join(caseDir, rel);
      await fsp.mkdir(path.dirname(full), { recursive: true });
      await fsp.writeFile(full, content, 'utf8');
      written.push(rel);
    }
  }
  for (const rel of Object.keys(beforeMap)) {
    if (rel === '.cfdriver_origin_meta.json') continue;
    if (!(rel in afterMap)) {
      await fsp.rm(path.join(caseDir, rel), { force: true });
      written.push(`DELETED:${rel}`);
    }
  }
  return written;
}

function runRemoteBash(caseDir, bashCmd, timeoutSec = 600) {
  const r = spawnSync(
    PYTHON_EXE,
    [REMOTE_EXEC_PY, 'exec-bash', '--cwd', caseDir, '--timeout', String(timeoutSec), '--', bashCmd],
    { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }
  );
  return {
    rc: r.status ?? 1,
    stdout: r.stdout || '',
    stderr: r.stderr || '',
  };
}

function inspectNumericTimeDirs(caseDir) {
  const dirs = [];
  for (const e of fs.readdirSync(caseDir, { withFileTypes: true })) {
    if (e.isDirectory() && /^[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?$/.test(e.name)) {
      const t = Number(e.name);
      if (Number.isFinite(t)) dirs.push({ time: t, name: e.name, path: path.join(caseDir, e.name) });
    }
  }
  return dirs.sort((a, b) => a.time - b.time);
}

function auditFieldHealth(caseDir) {
  const times = inspectNumericTimeDirs(caseDir);
  if (times.length < 2) {
    return { ok: false, reason: `Only ${times.length} time directory found (no solution written beyond startTime)`, times: times.map(x => x.time) };
  }
  const latest = times.at(-1);
  const issues = [];
  const fieldSummaries = {};
  for (const e of fs.readdirSync(latest.path, { withFileTypes: true })) {
    if (!e.isFile()) continue;
    if (['uniform', 'polyMesh'].includes(e.name)) continue;
    const raw = fs.readFileSync(path.join(latest.path, e.name), 'utf8');
    if (/\b(?:nan|-nan|inf|-inf)\b/i.test(raw)) {
      issues.push(`Non-finite NaN/Inf in ${latest.name}/${e.name}`);
    }
    const uMatch = raw.match(/internalField\s+uniform\s+([^;]+);/);
    if (uMatch) fieldSummaries[e.name] = `uniform ${uMatch[1].trim()}`;
    else {
      const nMatch = raw.match(/nonuniform\s+List<(scalar|vector)>\s+(\d+)/);
      if (nMatch) fieldSummaries[e.name] = `nonuniform<${nMatch[1]}>[${nMatch[2]}]`;
    }
  }
  return {
    ok: issues.length === 0,
    latestTime: latest.time,
    savedTimeCount: times.length,
    savedTimes: times.map(x => x.time),
    hasCellCentres: fs.existsSync(path.join(latest.path, 'C')),
    hasCellVolumes: fs.existsSync(path.join(latest.path, 'Vc')),
    fields: fieldSummaries,
    issues,
  };
}

async function runWithCloseout(caseDir, opts) {
  const absCase = path.resolve(caseDir);
  const cores = Number(opts.cores || 1);
  const timeoutSec = Number(opts.timeout || 3600);
  const prepCmd = opts.prep || '';
  const solverCmd = opts.solver || 'foamRun';
  const autoFix = opts.autoFix !== false;

  // Step 1: Ensure ASCII uncompressed output & CFL-safe Step-1 deltaT seed when adjustTimeStep is enabled
  const cdPath = path.join(absCase, 'system', 'controlDict');
  let startTimeVal = 0;
  if (fs.existsSync(cdPath)) {
    let cd = await fsp.readFile(cdPath, 'utf8');
    cd = cd.replace(/writeCompression\s+(on|yes|true|compressed)\s*;/g, 'writeCompression off;');
    const cleanCd = stripFoamComments(cd);
    const stMatch = cleanCd.match(/(?:^|[\s;{])startTime\s+([-+0-9.eE]+)\s*;/m);
    if (stMatch && Number.isFinite(Number(stMatch[1]))) startTimeVal = Number(stMatch[1]);
    const hasAdjust = /(?:^|[\s;{])adjustTimeStep\s+(on|yes|true)\s*;/m.test(cleanCd);
    const hasMaxCo = /(?:^|[\s;{])maxCo\s+[-+0-9.eE]+\s*;/m.test(cleanCd);
    const dtMatch = cleanCd.match(/(?:^|[\s;{])deltaT\s+([-+0-9.eE]+)\s*;/m);
    const wiMatch = cleanCd.match(/(?:^|[\s;{])writeInterval\s+([-+0-9.eE]+)\s*;/m);
    const wcMatch = cleanCd.match(/(?:^|[\s;{])writeControl\s+([A-Za-z0-9_]+)\s*;/m);
    if (hasAdjust && wcMatch && /^runTime$/i.test(wcMatch[1])) {
      cd = cd.replace(/(writeControl\s+)runTime(\s*;)/i, '$1adjustableRunTime$2');
    }
    if (hasAdjust && hasMaxCo && dtMatch) {
      const dtVal = Number(dtMatch[1]);
      const wiVal = wiMatch ? Number(wiMatch[1]) : null;
      if (Number.isFinite(dtVal) && dtVal >= 0.02) {
        const capDt = (wiVal && wiVal > 0) ? Math.min(dtVal, wiVal) : dtVal;
        if (!/(?:^|[\s;{])maxDeltaT\s+[-+0-9.eE]+\s*;/m.test(cleanCd)) {
          cd += `\nmaxDeltaT       ${capDt};\n`;
        }
        cd = cd.replace(/(deltaT\s+)[-+0-9.eE]+(\s*;)/, '$10.001$2');
      } else if (wiVal && wiVal > 0) {
        const mdtM = cleanCd.match(/(?:^|[\s;{])maxDeltaT\s+([-+0-9.eE]+)\s*;/m);
        if (mdtM && Number(mdtM[1]) > wiVal) {
          cd = cd.replace(/(maxDeltaT\s+)[-+0-9.eE]+(\s*;)/, `$1${wiVal}$2`);
        }
      }
    }
    await fsp.writeFile(cdPath, cd, 'utf8');
  }

  // Step 1.2: Clean stale non-zero time dirs, processor*, postProcessing, and out-of-date polyMesh before a fresh run
  if (!opts.restart) {
    for (const td of inspectNumericTimeDirs(absCase)) {
      if (td.time > startTimeVal + 1e-12) {
        await fsp.rm(td.path, { recursive: true, force: true }).catch(() => {});
      }
    }
    await fsp.rm(path.join(absCase, 'postProcessing'), { recursive: true, force: true }).catch(() => {});
    for (const ent of fs.readdirSync(absCase, { withFileTypes: true })) {
      if (ent.isDirectory() && /^processor\d+$/.test(ent.name)) {
        await fsp.rm(path.join(absCase, ent.name), { recursive: true, force: true }).catch(() => {});
      }
    }
    const ptsFile = path.join(absCase, 'constant', 'polyMesh', 'points');
    const canRebuildMesh = fs.existsSync(path.join(absCase, 'system', 'blockMeshDict')) || fs.existsSync(path.join(absCase, 'Allmesh'));
    if (canRebuildMesh && fs.existsSync(ptsFile)) {
      const ptsMtime = fs.statSync(ptsFile).mtimeMs;
      const meshDicts = ['blockMeshDict', 'subsetMeshDict', 'snappyHexMeshDict', 'extrudeMeshDict', 'topoSetDict', 'refineMeshDict', 'createBafflesDict', 'createPatchDict'];
      const dictChanged = meshDicts.some(d => {
        const dp = path.join(absCase, 'system', d);
        return fs.existsSync(dp) && fs.statSync(dp).mtimeMs > ptsMtime + 50;
      });
      const missingSubset = fs.existsSync(path.join(absCase, 'system', 'subsetMeshDict')) && !fs.existsSync(path.join(absCase, 'log.subsetMesh'));
      const missingTopoSet = fs.existsSync(path.join(absCase, 'system', 'topoSetDict')) && !fs.existsSync(path.join(absCase, 'log.topoSet'));
      if (dictChanged || missingSubset || missingTopoSet) {
        await fsp.rm(path.join(absCase, 'constant', 'polyMesh'), { recursive: true, force: true }).catch(() => {});
        await fsp.rm(path.join(absCase, 'log.setFields'), { recursive: true, force: true }).catch(() => {});
      }
    }
    if (fs.existsSync(path.join(absCase, 'system', 'setFieldsDict'))) {
      await fsp.rm(path.join(absCase, 'log.setFields'), { recursive: true, force: true }).catch(() => {});
    }
  }

  // Step 1.5: Materialize any `0/<field>.orig -> 0/<field>` before static graph verification so template BCs are preserved
  const zeroDir = path.join(absCase, '0');
  if (fs.existsSync(zeroDir)) {
    for (const e of fs.readdirSync(zeroDir, { withFileTypes: true })) {
      if (e.isFile() && e.name.endsWith('.orig')) {
        const target = path.join(zeroDir, e.name.slice(0, -5));
        if (!fs.existsSync(target)) {
          fs.copyFileSync(path.join(zeroDir, e.name), target);
        }
      }
    }
  }

  // Step 2: Pre-run static graph verification (+ requirement semantic audit + optional Tier-1 auto-repair)
  let files0 = await loadCaseFilesMap(absCase);
  const preVerify = verifyCaseGraph(files0, { dialect: 'foundation-v13', strictDialect: false, strictPhysics: false });
  const tier1Actions = [];
  if (!preVerify.ok && autoFix) {
    const rep = repairCaseSymbolic({ files: files0, dialect: 'foundation-v13' });
    if (rep.actions.length) {
      const changed = await savePatchedFiles(absCase, files0, rep.files);
      tier1Actions.push(...rep.actions.map(a => ({ phase: 'prelaunch', ...a, changed })));
      files0 = rep.files;
    }
  }
  const reqText = loadNearbyRequirement(absCase, opts.requirementFile || '');
  const reqAudit = auditCaseAgainstRequirement(files0, reqText);

  // Step 3: Build remote execution + automatic dependency-graph prep + guaranteed post-processing pipeline
  const buildRemotePipeline = useCores => {
    const stages = [];
    if (prepCmd) {
      stages.push(prepCmd);
    } else {
      // Automatic DAG dependency resolution when agent omits --prep!
      const hasMesh = fs.existsSync(path.join(absCase, 'constant', 'polyMesh', 'points'));
      if (!hasMesh) {
        if (fs.existsSync(path.join(absCase, 'Allmesh'))) {
          stages.push('chmod +x Allmesh && ./Allmesh > log.Allmesh 2>&1');
        } else if (fs.existsSync(path.join(absCase, 'system', 'blockMeshDict'))) {
          stages.push('blockMesh > log.blockMesh 2>&1');
          if (fs.existsSync(path.join(absCase, 'system', 'subsetMeshDict'))) {
            stages.push('subsetMesh -noFields > log.subsetMesh 2>&1 || subsetMesh -overwrite > log.subsetMesh 2>&1');
          }
          if (fs.existsSync(path.join(absCase, 'system', 'snappyHexMeshDict'))) {
            stages.push('snappyHexMesh -overwrite > log.snappyHexMesh 2>&1');
          }
          if (fs.existsSync(path.join(absCase, 'system', 'extrudeMeshDict'))) {
            stages.push('extrudeMesh > log.extrudeMesh 2>&1');
          }
          if (fs.existsSync(path.join(absCase, 'system', 'topoSetDict'))) {
            stages.push('topoSet > log.topoSet 2>&1');
          }
          if (fs.existsSync(path.join(absCase, 'system', 'refineMeshDict'))) {
            stages.push('refineMesh -overwrite > log.refineMesh 2>&1 || true');
          }
          if (fs.existsSync(path.join(absCase, 'system', 'createBafflesDict'))) {
            stages.push('createBaffles -overwrite > log.createBaffles 2>&1');
          }
          if (fs.existsSync(path.join(absCase, 'system', 'createPatchDict'))) {
            stages.push('createPatch -overwrite > log.createPatch 2>&1');
          }
        }
      }
      if (fs.existsSync(path.join(absCase, 'system', 'setFieldsDict')) && !fs.existsSync(path.join(absCase, 'log.setFields'))) {
        stages.push('setFields > log.setFields 2>&1');
      }
    }
    if (useCores > 1) {
      // Subsystem IV small-grid MPI saturation, affinity cap & dynamic-AMR guard: never oversubscribe pinned CPU cores!
      stages.push(`n_cells=$(grep -m1 -oE 'nCells:[[:space:]]*[0-9]+' constant/polyMesh/owner 2>/dev/null | grep -oE '[0-9]+'); eff_np=$(python3 -c "import os; a=len(os.sched_getaffinity(0)); print(max(1, min(${useCores}, a)))" 2>/dev/null || echo ${useCores}); if [ "$eff_np" -le 1 ] || ( [ -n "$n_cells" ] && [ "$n_cells" -lt 2500 ] ) || grep -qE 'topoChanger|refiner' constant/dynamicMeshDict 2>/dev/null; then ${solverCmd} > log.foamRun 2>&1; else (foamDictionary system/decomposeParDict -entry numberOfSubdomains -set $eff_np >/dev/null 2>&1 || printf "FoamFile { version 2.0; format ascii; class dictionary; object decomposeParDict; }\\nnumberOfSubdomains $eff_np;\\nmethod scotch;\\n" > system/decomposeParDict) && decomposePar -force > log.decomposePar 2>&1 && mpirun -np $eff_np --bind-to none ${solverCmd} -parallel > log.foamRun 2>&1 && reconstructPar > log.reconstructPar 2>&1; fi`);
    } else {
      stages.push(`n_cells=$(grep -m1 -oE 'nCells:[[:space:]]*[0-9]+' constant/polyMesh/owner 2>/dev/null | grep -oE '[0-9]+'); avail_np=$(python3 -c "import os; a=len(os.sched_getaffinity(0)); print(max(1, min(a, 16)))" 2>/dev/null || echo 2); if [ "$avail_np" -gt 1 ] && [ -n "$n_cells" ] && [ "$n_cells" -ge 4000 ] && [ ! -f constant/dynamicMeshDict ] && ! grep -qE 'cyclicAMI|nonConformal' constant/polyMesh/boundary 2>/dev/null; then np_auto=4; if [ "$n_cells" -ge 20000 ]; then np_auto=8; fi; if [ "$n_cells" -ge 200000 ]; then np_auto=16; fi; if [ "$np_auto" -gt "$avail_np" ]; then np_auto=$avail_np; fi; (foamDictionary system/decomposeParDict -entry numberOfSubdomains -set $np_auto >/dev/null 2>&1 || printf "FoamFile { version 2.0; format ascii; class dictionary; object decomposeParDict; }\\nnumberOfSubdomains $np_auto;\\nmethod scotch;\\n" > system/decomposeParDict) && decomposePar -force > log.decomposePar 2>&1 && mpirun -np $np_auto --bind-to none ${solverCmd} -parallel > log.foamRun 2>&1 && reconstructPar > log.reconstructPar 2>&1; else ${solverCmd} > log.foamRun 2>&1; fi`);
    }
    // Guaranteed scientific closeout measurement fields (use -latestTime when >30 time dirs to prevent I/O explosion)
    stages.push('checkMesh > log.checkMesh 2>&1 || true');
    stages.push('n_tdirs=$(ls -1d [0-9]* 2>/dev/null | wc -l); if [ "$n_tdirs" -gt 30 ]; then pp_opt="-latestTime"; else pp_opt=""; fi; foamPostProcess -func writeCellCentres $pp_opt > log.writeCellCentres 2>&1 || true; foamPostProcess -func writeCellVolumes $pp_opt > log.writeCellVolumes 2>&1 || true');
    if (/\b(?:yPlus|spalding)\b/i.test(reqText) || (fs.existsSync(path.join(absCase, 'system', 'sample')) && /\byPlus\b/.test(fs.readFileSync(path.join(absCase, 'system', 'sample'), 'utf8')))) {
      const slvArg = preVerify.detectedSolver ? `-solver ${preVerify.detectedSolver}` : '';
      stages.push(`foamPostProcess ${slvArg} -latestTime -func yPlus > log.yPlus 2>&1 || true; foamPostProcess ${slvArg} -latestTime -func wallShearStress > log.wallShearStress 2>&1 || true`);
    }
    if (/\bspalding\b/i.test(reqText)) {
      stages.push(`python3 -c 'import pathlib, re; m=re.search(r"Overall domain bounding box \\(([-+0-9.eE]+)\\s+([-+0-9.eE]+)\\s+([-+0-9.eE]+)\\)\\s+\\(([-+0-9.eE]+)\\s+([-+0-9.eE]+)\\s+([-+0-9.eE]+)\\)", pathlib.Path("log.checkMesh").read_text() if pathlib.Path("log.checkMesh").exists() else ""); 
if m:
  x0,y0,z0,x1,y1,z1=[float(v) for v in m.groups()]; xm,zm=0.5*(x0+x1),0.5*(z0+z1)
  pathlib.Path("system/spaldingSample").write_text(f"FoamFile {{ version 2.0; format ascii; class dictionary; location \\"system\\"; object spaldingSample; }}\\ntype sets;\\nlibs (\\"libsampling.so\\");\\ninterpolationScheme cellPoint;\\nsetFormat raw;\\nsets ( wallFaceLine {{ type lineFace; axis y; start ({xm} {y0} {zm}); end ({xm} {y1} {zm}); }} );\\nfields (U);\\n")
' && foamPostProcess -latestTime -func spaldingSample > log.spaldingSample 2>&1 || true; rm -f system/spaldingSample`);
    }
    if (fs.existsSync(path.join(absCase, 'system', 'sample'))) {
      stages.push('foamPostProcess -latestTime -func sample > log.sample 2>&1 || foamPostProcess -func sample > log.sample 2>&1 || true');
    }
    if (fs.existsSync(path.join(absCase, 'system', 'samples'))) {
      stages.push('foamPostProcess -latestTime -func samples > log.samples 2>&1 || foamPostProcess -func samples > log.samples 2>&1 || true');
    }
    return stages.join(' && ');
  };

  const runWallStartMs = Date.now();
  let execRes = runRemoteBash(absCase, buildRemotePipeline(cores), timeoutSec);
  const logPath = path.join(absCase, 'log.foamRun');
  let logText = fs.existsSync(logPath) ? await fsp.readFile(logPath, 'utf8') : (execRes.stdout + '\n' + execRes.stderr);
  const checkFatal = txt => txt.match(/FOAM FATAL[^\n]*|(?<!FOAM_)SIGFPE(?!\s*:)\b|SIGABRT|Segmentation fault|(?<!Enabling )Floating point exception(?! trapping)/i);

  // Step 4: If solver failed or logged a fatal error (and did not hit hard wall-clock timeout 124), attempt automatic Tier-1 symbolic log repair at 0 LLM tokens!
  if (execRes.rc !== 124 && (execRes.rc !== 0 || !/^End\b/m.test(logText) || checkFatal(logText)) && autoFix) {
    const curFiles = await loadCaseFilesMap(absCase);
    const rep = repairCaseSymbolic({ files: curFiles, logText, dialect: 'foundation-v13', attempt: 1 });
    if (rep.actions.length > 0) {
      await savePatchedFiles(absCase, curFiles, rep.files);
      const hasAdjustPhiCrash = rep.actions.some(a => a.code === 'RUNTIME_ADJUSTPHI_CLOSED_DOMAIN');
      const retryCores = (hasAdjustPhiCrash && cores > 1) ? 1 : cores;
      tier1Actions.push(...rep.actions.map(a => ({ phase: 'runtime_recovery', retryCores, ...a })));
      execRes = runRemoteBash(absCase, buildRemotePipeline(retryCores), timeoutSec);
      logText = fs.existsSync(logPath) ? await fsp.readFile(logPath, 'utf8') : (execRes.stdout + '\n' + execRes.stderr);
    }
  }

  // Step 4.5: Full 3-axis numerical soundness audit + 0-token Tier-1 convergence refinement if CFL / initial residual / continuity drifted
  let expectedEndTime = null;
  if (fs.existsSync(cdPath)) {
    const em = stripFoamComments(await fsp.readFile(cdPath, 'utf8')).match(/(?:^|[\s;{])endTime\s+([-+0-9.eE]+)\s*;/m);
    if (em) expectedEndTime = Number(em[1]);
  }
  const curFilesMid = await loadCaseFilesMap(absCase);
  const isDdtSteady0 = /\bddtSchemes\s*\{[^}]*\bdefault\s+steadyState\s*;/.test(stripFoamComments(curFilesMid['system/fvSchemes'] || files0['system/fvSchemes'] || ''));
  const solver0 = preVerify.detectedSolver || '';
  const hasAdjust0 = /(?:^|[\s;{])adjustTimeStep\s+(on|yes|true)\s*;/m.test(stripFoamComments(curFilesMid['system/controlDict'] || files0['system/controlDict'] || ''));
  const readCheckMesh = async () => (fs.existsSync(path.join(absCase, 'log.checkMesh')) ? fsp.readFile(path.join(absCase, 'log.checkMesh'), 'utf8') : '');
  let numAudit = await auditCompletedCase({
    caseDir: absCase,
    solverLogText: logText,
    checkMeshLogText: await readCheckMesh(),
    exitCode: execRes.rc,
    startTime: startTimeVal,
    expectedEndTime,
    isSteady: isDdtSteady0,
    numericalLimits: { maxCourantPeak: 2.0, maxCourantTailP95: 1.0, maxInitialResidual: 1e-3, maxFinalResidual: 1e-3, maxContinuityCumulative: 1e-3 },
  });
  const ls0 = numAudit.numerical?.logSummary || {};
  const firstRunSec = (Date.now() - runWallStartMs) / 1000;
  const checkInitRes = isDdtSteady0 || (hasAdjust0 && /^(?:shockFluid|multicomponentFluid|rhoCentralFoam|reactingFoam)$/i.test(solver0));
  const needsConvRepair = autoFix && numAudit.execution.passed && firstRunSec <= 450 && (
    !numAudit.numerical.passed ||
    (checkInitRes && Number.isFinite(ls0.maxInitialResidualTailP95) && ls0.maxInitialResidualTailP95 > 1e-3) ||
    (Number.isFinite(ls0.maxFinalResidualTailP95) && ls0.maxFinalResidualTailP95 > 1e-3) ||
    (!isDdtSteady0 && Number.isFinite(ls0.continuityCumulativeFinal) && ls0.continuityCumulativeFinal > 1e-3)
  );
  if (needsConvRepair && timeoutSec >= 180) {
    const curFiles = await loadCaseFilesMap(absCase);
    const convRep = repairNumericalConvergence({ files: curFiles, audit: numAudit, attempt: 1 });
    if (convRep.needed) {
      // Save current passing run in isolated tmpfs snapshot so concurrent cases never collide and timeouts safely roll back!
      const preSnapDir = path.join(os.tmpdir(), `.cfdriver_snap_${process.pid}_${path.basename(absCase)}`);
      await fsp.rm(preSnapDir, { recursive: true, force: true }).catch(() => {});
      copyDirFastSnapshot(absCase, preSnapDir);

      try {
        // Clean post-startTime dirs before re-solving cleanly with tighter convergence settings
        for (const td of inspectNumericTimeDirs(absCase)) {
          if (td.time > startTimeVal + 1e-12) await fsp.rm(td.path, { recursive: true, force: true }).catch(() => {});
        }
        await savePatchedFiles(absCase, curFiles, convRep.files);
        tier1Actions.push(...convRep.actions.map(a => ({ phase: 'numerical_convergence_refinement', ...a })));
        const retryBudget = Math.min(600, Math.max(180, Math.floor(timeoutSec / 2)));
        const retryRes = runRemoteBash(absCase, buildRemotePipeline(cores), retryBudget);
        const retryLog = fs.existsSync(logPath) ? await fsp.readFile(logPath, 'utf8') : (retryRes.stdout + '\n' + retryRes.stderr);
        const retryEndM = stripFoamComments(convRep.files['system/controlDict'] || '').match(/(?:^|[\s;{])endTime\s+([-+0-9.eE]+)\s*;/m);
        const retryExpectedEnd = retryEndM ? Number(retryEndM[1]) : expectedEndTime;
        if (retryRes.rc === 0 && /^End\b/m.test(retryLog) && !checkFatal(retryLog)) {
          execRes = retryRes;
          logText = retryLog;
          expectedEndTime = retryExpectedEnd;
          numAudit = await auditCompletedCase({
            caseDir: absCase,
            solverLogText: logText,
            checkMeshLogText: await readCheckMesh(),
            exitCode: execRes.rc,
            startTime: startTimeVal,
            expectedEndTime: retryExpectedEnd,
            isSteady: isDdtSteady0,
            numericalLimits: { maxCourantPeak: 2.0, maxCourantTailP95: 1.0, maxInitialResidual: 1e-3, maxFinalResidual: 1e-3, maxContinuityCumulative: 1e-3 },
          });
        } else {
          // Restore verified pre-refinement snapshot if tighter retry timed out or diverged
          await fsp.rm(absCase, { recursive: true, force: true }).catch(() => {});
          copyDirRecursive(preSnapDir, absCase);
        }
      } finally {
        await fsp.rm(preSnapDir, { recursive: true, force: true }).catch(() => {});
      }
    }
  }

  const hasEnd = /^End\b/m.test(logText);
  const fatalMatch = checkFatal(logText);
  const health = auditFieldHealth(absCase);
  const physDiag = await runPhysicalDiagnostics({
    caseDir: absCase,
    solver: preVerify.detectedSolver || solverCmd,
    logText,
    latestTimeDir: numAudit.execution?.latestTimeDir || null,
    requirementText: reqText,
  });

  // Evaluate universal Spalding (1961) composite wall-law profile when requested and not yet materialized
  if (/\bspalding\b/i.test(reqText) && fs.existsSync(path.join(absCase, 'postProcessing'))) {
    try {
      const allPost = [];
      const collectP = d => {
        for (const e of fs.readdirSync(d, { withFileTypes: true })) {
          const p = path.join(d, e.name);
          if (e.isDirectory()) collectP(p);
          else allPost.push(p);
        }
      };
      collectP(path.join(absCase, 'postProcessing'));
      const hasSpaldingFile = allPost.some(p => /spalding_comparison|uplus_yplus|wall_law_profile/i.test(path.basename(p)));
      const wssFiles = allPost.filter(p => path.basename(p) === 'wallShearStress.dat').sort();
      const rawSamples = allPost.filter(p => /\.(?:raw|xy)$/i.test(p) && /wallFaceLine|spaldingSample|sample/i.test(p)).sort((a, b) => {
        const ta = Number(path.basename(path.dirname(a))), tb = Number(path.basename(path.dirname(b)));
        return (Number.isFinite(ta) ? ta : -1) - (Number.isFinite(tb) ? tb : -1);
      });
      if (!hasSpaldingFile && wssFiles.length && rawSamples.length) {
        let nuVal = null;
        for (const pf of ['constant/physicalProperties', 'constant/physicalProperties.air', 'constant/transportProperties']) {
          const ppPath = path.join(absCase, pf);
          if (fs.existsSync(ppPath)) {
            const mNu = stripFoamComments(fs.readFileSync(ppPath, 'utf8')).match(/\bnu\s+(?:\[[^\]]+\]\s+)?([-+0-9.eE]+)(?:\s*\[[^\]]+\])?\s*;/);
            if (mNu && Number(mNu[1]) > 0) { nuVal = Number(mNu[1]); break; }
          }
        }
        let tauw = null;
        const wssLines = fs.readFileSync(wssFiles[wssFiles.length - 1], 'utf8').split(/\r?\n/).reverse();
        for (const ln of wssLines) {
          if (!ln.trim() || ln.trim().startsWith('#')) continue;
          const toks = ln.replace(/[()]/g, ' ').trim().split(/\s+/);
          if (toks.length >= 8 && Number.isFinite(Number(toks[2]))) {
            const tx = Number(toks[2]), ty = Number(toks[3]), tz = Number(toks[4]);
            const mag = Math.hypot(tx, ty, tz);
            if (mag > 0) { tauw = mag; break; }
          }
        }
        if (nuVal && tauw) {
          const utau = Math.sqrt(tauw);
          const kap = 0.41, B = 5.2;
          const prefSpalding = rawSamples.filter(p => /wallFaceLine/.test(path.basename(p)));
          const srcRaw = (prefSpalding.length ? prefSpalding : rawSamples).slice(-1)[0];
          const outLines = ['# yPlus uPlus spaldingYPlus residual'];
          for (const ln of fs.readFileSync(srcRaw, 'utf8').split(/\r?\n/)) {
            if (!ln.trim() || ln.trim().startsWith('#')) continue;
            const vals = ln.replace(/[()]/g, ' ').trim().split(/\s+/).map(Number);
            if (vals.length >= 2 && vals.slice(0, 2).every(Number.isFinite) && vals[0] > 1e-12) {
              const yp = utau * vals[0] / nuVal;
              const uPar = vals.length >= 4 && Number.isFinite(vals[3]) ? Math.hypot(vals[1], vals[3]) : Math.abs(vals[1]);
              const up = uPar / utau;
              const ku = kap * up;
              const sp = up + Math.exp(-kap * B) * (Math.exp(ku) - 1 - ku - 0.5 * ku * ku - (ku * ku * ku) / 6);
              outLines.push(`${yp.toPrecision(12)} ${up.toPrecision(12)} ${sp.toPrecision(12)} ${(yp - sp).toPrecision(12)}`);
            }
          }
          if (outLines.length > 1) {
            fs.writeFileSync(path.join(path.dirname(srcRaw), 'spalding_comparison.raw'), outLines.join('\n') + '\n', 'utf8');
          }
        }
      }
    } catch {}
  }

  // Summarize postProcessing files so agent can verify QoI completeness immediately
  const postFiles = [];
  const postDir = path.join(absCase, 'postProcessing');
  if (fs.existsSync(postDir)) {
    const walkPost = d => {
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        const p = path.join(d, e.name);
        if (e.isDirectory()) walkPost(p);
        else postFiles.push(path.relative(absCase, p).split(path.sep).join('/'));
      }
    };
    walkPost(postDir);
  }

  // Re-evaluate requirement conformance R(c_T, r) on final delivered case files and enforce full numerical gate N_local!
  const finalFiles = await loadCaseFilesMap(absCase);
  const reqAuditFinal = auditCaseAgainstRequirement(finalFiles, reqText);
  const execPassed = execRes.rc === 0 && hasEnd && !fatalMatch && Boolean(numAudit.execution?.passed);
  const numPassed = Boolean(numAudit.numerical?.passed);
  const passedCloseout = execPassed && numPassed && health.ok && reqAuditFinal.ok && physDiag.ok;
  const diagErrors = physDiag.findings.filter(f => f.severity === 'error');
  const numFailedList = numAudit.numerical?.failed || [];
  const lsFinal = numAudit.numerical?.logSummary || {};
  const receipt = {
    schema: 'cfdriver.closeout_receipt.v35',
    returnCode: execRes.rc,
    hasEndMarker: hasEnd,
    fatalError: fatalMatch ? fatalMatch[0] : null,
    tier1SymbolicRepairsApplied: tier1Actions,
    requirementAudit: reqAuditFinal,
    executionAudit: numAudit.execution,
    numericalAudit: numAudit.numerical,
    physicalDiagnostics: physDiag,
    fieldHealth: health,
    postProcessingFiles: postFiles,
    passedCloseout,
    nextAction: !execPassed
      ? `EXECUTION_INCOMPLETE: Failed [${(numAudit.execution?.failed || []).join(', ') || 'rc/End'}]; inspect logTail and fix crash/endTime before re-running.`
      : (!reqAuditFinal.ok
        ? `REQUIREMENT_MISMATCH_DETECTED: Fix ${reqAuditFinal.mismatches.map(m => `${m.code} (${m.detail})`).join('; ')} and re-run \`cfdriver run\`.`
        : (!physDiag.ok
          ? `PHYSICAL_DIAGNOSTIC_ERROR: Fix ${diagErrors.map(f => `${f.code} (${f.detail})`).join('; ')} and re-run \`cfdriver run\`.`
          : (!health.ok
            ? `FIELD_HEALTH_ERROR: Fix ${(health.issues || [health.reason]).join('; ')} and re-run \`cfdriver run\`.`
            : (!numPassed
              ? `NUMERICAL_SOUNDNESS_FAILED: Failed checks [${numFailedList.join(', ')}] (CoPeak=${lsFinal.courantPeak}, CoTailP95=${lsFinal.courantTailP95}, initResP95=${lsFinal.maxInitialResidualTailP95}, finalResP95=${lsFinal.maxFinalResidualTailP95}, contCum=${lsFinal.continuityCumulativeFinal}, meshOk=${numAudit.numerical?.mesh?.meshOk}). Tighten maxCo/deltaT, fvSolution tolerances, or extend steady iterations and re-run \`cfdriver run\`.`
              : 'LOCALLY_VERIFIED_SOLVER_CLOSEOUT: Proceed to check cfdriver_delivery.json observation sufficiency before concluding.')))),
    logTail: logText.slice(-1200),
  };

  await fsp.writeFile(path.join(absCase, 'cfdriver_closeout_receipt.json'), JSON.stringify(receipt, null, 2) + '\n', 'utf8');
  return receipt;
}

function triangulatePolygon2D(verts) {
  const idx = verts.map((_, i) => i);
  const tris = [];
  const cross = (a, b, c) => (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
  const ptInTri = (p, a, b, c) => {
    const c1 = cross(a, b, p), c2 = cross(b, c, p), c3 = cross(c, a, p);
    return c1 >= -1e-12 && c2 >= -1e-12 && c3 >= -1e-12;
  };
  let guard = 0;
  while (idx.length > 3 && guard++ < verts.length * verts.length) {
    let clipped = false;
    for (let i = 0; i < idx.length; i++) {
      const i0 = idx[(i - 1 + idx.length) % idx.length];
      const i1 = idx[i];
      const i2 = idx[(i + 1) % idx.length];
      const a = verts[i0], b = verts[i1], c = verts[i2];
      if (cross(a, b, c) <= 1e-12) continue;
      if (idx.some(k => k !== i0 && k !== i1 && k !== i2 && ptInTri(verts[k], a, b, c))) continue;
      tris.push([a, b, c]);
      idx.splice(i, 1);
      clipped = true;
      break;
    }
    if (!clipped) break;
  }
  if (idx.length === 3) tris.push([verts[idx[0]], verts[idx[1]], verts[idx[2]]]);
  return tris;
}

// Parametric watertight ASCII STL prism generator for convex & non-convex 2D obstacles extruded across [zMin - pad, zMax + pad].
function buildExtrudedPolygonStl(solidName, xyVertices, z0, z1) {
  const n = xyVertices.length;
  // Ensure counter-clockwise winding in XY
  let area = 0;
  for (let i = 0; i < n; i++) {
    const [x1, y1] = xyVertices[i];
    const [x2, y2] = xyVertices[(i + 1) % n];
    area += (x1 * y2 - x2 * y1);
  }
  const verts = area >= 0 ? xyVertices : [...xyVertices].reverse();
  const capTris = triangulatePolygon2D(verts);

  const lines = [`solid ${solidName}`];
  const emitTri = (p1, p2, p3) => {
    const ux = p2[0] - p1[0], uy = p2[1] - p1[1], uz = p2[2] - p1[2];
    const vx = p3[0] - p1[0], vy = p3[1] - p1[1], vz = p3[2] - p1[2];
    let nx = uy * vz - uz * vy;
    let ny = uz * vx - ux * vz;
    let nz = ux * vy - uy * vx;
    const len = Math.hypot(nx, ny, nz) || 1;
    nx /= len; ny /= len; nz /= len;
    lines.push(`  facet normal ${nx} ${ny} ${nz}`);
    lines.push('    outer loop');
    lines.push(`      vertex ${p1[0]} ${p1[1]} ${p1[2]}`);
    lines.push(`      vertex ${p2[0]} ${p2[1]} ${p2[2]}`);
    lines.push(`      vertex ${p3[0]} ${p3[1]} ${p3[2]}`);
    lines.push('    endloop');
    lines.push('  endfacet');
  };

  for (let i = 0; i < n; i++) {
    const [x1, y1] = verts[i];
    const [x2, y2] = verts[(i + 1) % n];
    // Side quad -> 2 outward triangles
    emitTri([x1, y1, z0], [x2, y2, z0], [x2, y2, z1]);
    emitTri([x1, y1, z0], [x2, y2, z1], [x1, y1, z1]);
  }
  for (const [a, b, c] of capTris) {
    emitTri([a[0], a[1], z1], [b[0], b[1], z1], [c[0], c[1], z1]);
    emitTri([a[0], a[1], z0], [c[0], c[1], z0], [b[0], b[1], z0]);
  }
  lines.push(`endsolid ${solidName}`);
  return lines.join('\n') + '\n';
}

/**
 * Deterministic Symmetric Multi-Block Structured 2D Mesher for Axis-Aligned Box Obstacles:
 * Partitions [xMin, xMax] x [yMin, yMax] along all unique sorted obstacle X/Y coordinates into
 * conformal orthogonal hex blocks, omitting solid interior blocks. Guarantees:
 *   1) Exact machine-precision Y-symmetry (zero STL/snappy asymmetry -> zero spurious cross-flow v!);
 *   2) Zero non-orthogonality / zero skewness;
 *   3) Exact cell-count budgeting strictly under `spec.maxCells`.
 */
async function buildAxisAligned2DBlockMesh(absCase, spec, boxes) {
  const [xMin, xMax] = spec.xRange || [0, 15];
  const [yMin, yMax] = spec.yRange || [0, 5];
  const [zMin, zMax] = spec.zRange || [-0.5, 0.5];
  const patchName = spec.obstaclePatch || 'obstacle';
  const maxCells = Number(spec.maxCells || 40000);

  const uniqSorted = arr => {
    const s = [...arr].sort((a, b) => a - b);
    const out = [];
    for (const v of s) if (!out.length || Math.abs(v - out[out.length - 1]) > 1e-7) out.push(v);
    return out;
  };
  const xs = uniqSorted([xMin, xMax, ...boxes.flatMap(b => [b.x0, b.x1])]);
  const ys = uniqSorted([yMin, yMax, ...boxes.flatMap(b => [b.y0, b.y1])]);
  const nIx = xs.length - 1, nIy = ys.length - 1;

  // Target square cells near obstacles, scaled to respect maxCells strictly
  const W = xMax - xMin, H = yMax - yMin;
  const targetBudget = Math.min(maxCells * 0.85, Math.max(2500, Number(spec.nx || 80) * Number(spec.ny || 30)));
  let hCell = Math.sqrt((W * H) / targetBudget);
  const segCells = (coords, h) => coords.slice(0, -1).map((c, i) => Math.max(2, Math.round((coords[i + 1] - c) / h)));
  let nxs = segCells(xs, hCell);
  let nys = segCells(ys, hCell);
  // Ensure total cells <= 0.92 * maxCells
  const isSolid = (ix, iy) => {
    const mx = 0.5 * (xs[ix] + xs[ix + 1]), my = 0.5 * (ys[iy] + ys[iy + 1]);
    return boxes.some(b => mx > b.x0 && mx < b.x1 && my > b.y0 && my < b.y1);
  };
  const countCells = (ax, ay) => {
    let tot = 0;
    for (let iy = 0; iy < nIy; iy++) for (let ix = 0; ix < nIx; ix++) if (!isSolid(ix, iy)) tot += ax[ix] * ay[iy];
    return tot;
  };
  while (countCells(nxs, nys) > maxCells * 0.92) {
    hCell *= 1.12;
    nxs = segCells(xs, hCell);
    nys = segCells(ys, hCell);
  }

  const nxPts = xs.length, nyPts = ys.length;
  const verts = [];
  for (const z of [zMin, zMax]) {
    for (const y of ys) for (const x of xs) verts.push(`    (${x} ${y} ${z})`);
  }
  const vid = (ix, iy, iz) => iz * (nxPts * nyPts) + iy * nxPts + ix;

  const blocks = [];
  const inletF = [], outletF = [], wallF = [], obsF = [], frontF = [], backF = [];
  for (let iy = 0; iy < nIy; iy++) {
    for (let ix = 0; ix < nIx; ix++) {
      if (isSolid(ix, iy)) continue;
      const v0 = vid(ix, iy, 0), v1 = vid(ix + 1, iy, 0), v2 = vid(ix + 1, iy + 1, 0), v3 = vid(ix, iy + 1, 0);
      const v4 = vid(ix, iy, 1), v5 = vid(ix + 1, iy, 1), v6 = vid(ix + 1, iy + 1, 1), v7 = vid(ix, iy + 1, 1);
      blocks.push(`    hex (${v0} ${v1} ${v2} ${v3} ${v4} ${v5} ${v6} ${v7}) (${nxs[ix]} ${nys[iy]} 1) simpleGrading (1 1 1)`);
      // z-faces: back (-z) and front (+z)
      backF.push(`        (${v0} ${v3} ${v2} ${v1})`);
      frontF.push(`        (${v4} ${v5} ${v6} ${v7})`);
      // -x face
      if (ix === 0) inletF.push(`        (${v0} ${v4} ${v7} ${v3})`);
      else if (isSolid(ix - 1, iy)) obsF.push(`        (${v0} ${v4} ${v7} ${v3})`);
      // +x face
      if (ix === nIx - 1) outletF.push(`        (${v1} ${v2} ${v6} ${v5})`);
      else if (isSolid(ix + 1, iy)) obsF.push(`        (${v1} ${v2} ${v6} ${v5})`);
      // -y face
      if (iy === 0) wallF.push(`        (${v0} ${v1} ${v5} ${v4})`);
      else if (isSolid(ix, iy - 1)) obsF.push(`        (${v0} ${v1} ${v5} ${v4})`);
      // +y face
      if (iy === nIy - 1) wallF.push(`        (${v3} ${v7} ${v6} ${v2})`);
      else if (isSolid(ix, iy + 1)) obsF.push(`        (${v3} ${v7} ${v6} ${v2})`);
    }
  }

  const bmDict = [
    'FoamFile { version 2.0; format ascii; class dictionary; object blockMeshDict; }',
    'scale 1;',
    'vertices', '(', ...verts, ');',
    'blocks', '(', ...blocks, ');',
    'boundary', '(',
    '    inlet  { type patch; faces (', ...inletF, '    ); }',
    '    outlet { type patch; faces (', ...outletF, '    ); }',
    '    walls  { type wall;  faces (', ...wallF, '    ); }',
    `    ${patchName} { type wall; faces (`, ...obsF, '    ); }',
    '    back   { type empty; faces (', ...backF, '    ); }',
    '    front  { type empty; faces (', ...frontF, '    ); }',
    ');', '',
  ].join('\n');

  await fsp.mkdir(path.join(absCase, 'system'), { recursive: true });
  await fsp.writeFile(path.join(absCase, 'system', 'blockMeshDict'), bmDict, 'utf8');
  if (!fs.existsSync(path.join(absCase, 'system', 'controlDict'))) {
    await fsp.writeFile(path.join(absCase, 'system', 'controlDict'), 'FoamFile { version 2.0; format ascii; class dictionary; object controlDict; }\napplication foamRun;\nsolver incompressibleFluid;\nstartTime 0;\nendTime 1;\ndeltaT 0.1;\nwriteControl runTime;\nwriteInterval 1;\n', 'utf8');
    await fsp.writeFile(path.join(absCase, 'system', 'fvSchemes'), 'FoamFile { version 2.0; format ascii; class dictionary; object fvSchemes; }\nddtSchemes { default Euler; }\ngradSchemes { default Gauss linear; }\ndivSchemes { default none; }\nlaplacianSchemes { default Gauss linear corrected; }\n', 'utf8');
    await fsp.writeFile(path.join(absCase, 'system', 'fvSolution'), 'FoamFile { version 2.0; format ascii; class dictionary; object fvSolution; }\nsolvers {}\n', 'utf8');
  }
  const r = runRemoteBash(absCase, 'blockMesh > log.blockMesh 2>&1 && checkMesh > log.checkMesh 2>&1', 120);
  const cmLog = fs.existsSync(path.join(absCase, 'log.checkMesh')) ? await fsp.readFile(path.join(absCase, 'log.checkMesh'), 'utf8') : '';
  const cellsMatch = cmLog.match(/cells:\s+(\d+)/);
  return {
    rc: r.rc,
    meshMode: 'structured_symmetric_multiblock',
    meshOk: /Mesh OK/i.test(cmLog),
    cells: cellsMatch ? Number(cellsMatch[1]) : countCells(nxs, nys),
    obstaclePatch: patchName,
    patches: ['inlet', 'outlet', 'walls', patchName, 'front', 'back'],
    stderr: r.stderr.slice(-500),
  };
}

async function buildBodyFittedCollar2DBlockMesh(absCase, spec, obs) {
  const [xMin, xMax] = spec.xRange || [0, 15];
  const [yMin, yMax] = spec.yRange || [0, 5];
  const [zMin, zMax] = spec.zRange || [-0.5, 0.5];
  const patchName = spec.obstaclePatch || 'obstacle';
  const maxCells = Number(spec.maxCells || 10000);
  const [cx, cy] = obs.center;
  const shapeLow = (obs.shape || 'diamond').toLowerCase();
  const isCyl = shapeLow === 'cylinder' || shapeLow === 'circle';
  const rRef = isCyl
    ? Number(obs.radius || 0.5)
    : (shapeLow === 'diamond'
      ? 0.5 * Number(obs.diagonal || 1.0)
      : 0.5 * Math.SQRT2 * Number(obs.lx ?? obs.size?.[0] ?? 0.70710678));

  const minWallClearance = Math.min(cx - xMin, xMax - cx, cy - yMin, yMax - cy);
  const R = Math.min(2.2 * rRef, 0.72 * minWallClearance);
  const xs = [xMin, cx - R, cx, cx + R, xMax];
  const ys = [yMin, cy - R, cy, cy + R, yMax];

  const W = xMax - xMin, H = yMax - yMin;
  let hCell = Math.sqrt((W * H) / Math.min(maxCells * 0.85, 9200));
  const computeCounts = h => {
    const nHalf = Math.max(6, Math.round(R / (0.85 * h)));
    const nRad = Math.max(8, Math.round((R - rRef) / (0.65 * h)));
    const nLeft = Math.max(4, Math.round((xs[1] - xs[0]) / h));
    const nRight = Math.max(8, Math.round((xs[4] - xs[3]) / h));
    const nBot = Math.max(4, Math.round((ys[1] - ys[0]) / h));
    const nTop = Math.abs((ys[4] - ys[3]) - (ys[1] - ys[0])) < 1e-7
      ? nBot
      : Math.max(4, Math.round((ys[4] - ys[3]) / h));
    const ax = [nLeft, nHalf, nHalf, nRight];
    const ay = [nBot, nHalf, nHalf, nTop];
    let outerTot = 0;
    for (let iy = 0; iy < 4; iy++) {
      for (let ix = 0; ix < 4; ix++) {
        if ((ix === 1 || ix === 2) && (iy === 1 || iy === 2)) continue;
        outerTot += ax[ix] * ay[iy];
      }
    }
    return { ax, ay, nHalf, nRad, total: outerTot + 8 * nRad * nHalf };
  };
  let cnt = computeCounts(hCell);
  while (cnt.total > maxCells * 0.94) {
    hCell *= 1.08;
    cnt = computeCounts(hCell);
  }

  // 25 Cartesian grid vertices per z-plane (ix=0..4, iy=0..4; note (2,2) is unused dummy center) + 8 inner obstacle vertices per z-plane
  const innerXY = [];
  for (let k = 0; k < 8; k++) {
    if (isCyl) {
      const th = (k * Math.PI) / 4;
      innerXY.push([cx + rRef * Math.cos(th), cy + rRef * Math.sin(th)]);
    } else {
      const dirs = [
        [1, 0], [0.5, 0.5], [0, 1], [-0.5, 0.5],
        [-1, 0], [-0.5, -0.5], [0, -1], [0.5, -0.5],
      ];
      innerXY.push([cx + dirs[k][0] * rRef, cy + dirs[k][1] * rRef]);
    }
  }

  const verts = [];
  for (const z of [zMin, zMax]) {
    for (const y of ys) for (const x of xs) verts.push(`    (${x} ${y} ${z})`);
    for (const [px, py] of innerXY) verts.push(`    (${px} ${py} ${z})`);
  }
  const strideZ = 25 + 8; // 33 vertices per z-plane
  const gVid = (ix, iy, iz) => iz * strideZ + iy * 5 + ix;
  const iVid = (k, iz) => iz * strideZ + 25 + (k % 8);
  const outerRingGrid = [
    [3, 2], [3, 3], [2, 3], [1, 3],
    [1, 2], [1, 1], [2, 1], [3, 1],
  ];
  const oVid = (k, iz) => {
    const [ix, iy] = outerRingGrid[k % 8];
    return gVid(ix, iy, iz);
  };

  const blocks = [];
  const edges = [];
  const inletF = [], outletF = [], wallF = [], obsF = [], frontF = [], backF = [];

  // 12 outer Cartesian blocks
  for (let iy = 0; iy < 4; iy++) {
    for (let ix = 0; ix < 4; ix++) {
      if ((ix === 1 || ix === 2) && (iy === 1 || iy === 2)) continue;
      const v0 = gVid(ix, iy, 0), v1 = gVid(ix + 1, iy, 0), v2 = gVid(ix + 1, iy + 1, 0), v3 = gVid(ix, iy + 1, 0);
      const v4 = gVid(ix, iy, 1), v5 = gVid(ix + 1, iy, 1), v6 = gVid(ix + 1, iy + 1, 1), v7 = gVid(ix, iy + 1, 1);
      blocks.push(`    hex (${v0} ${v1} ${v2} ${v3} ${v4} ${v5} ${v6} ${v7}) (${cnt.ax[ix]} ${cnt.ay[iy]} 1) simpleGrading (1 1 1)`);
      backF.push(`        (${v0} ${v3} ${v2} ${v1})`);
      frontF.push(`        (${v4} ${v5} ${v6} ${v7})`);
      if (ix === 0) inletF.push(`        (${v0} ${v4} ${v7} ${v3})`);
      if (ix === 3) outletF.push(`        (${v1} ${v2} ${v6} ${v5})`);
      if (iy === 0) wallF.push(`        (${v0} ${v1} ${v5} ${v4})`);
      if (iy === 3) wallF.push(`        (${v3} ${v7} ${v6} ${v2})`);
    }
  }

  // 8 inner O-grid collar blocks (strictly symmetric across y = cy)
  for (let k = 0; k < 8; k++) {
    const k1 = (k + 1) % 8;
    const v0 = iVid(k, 0), v1 = oVid(k, 0), v2 = oVid(k1, 0), v3 = iVid(k1, 0);
    const v4 = iVid(k, 1), v5 = oVid(k, 1), v6 = oVid(k1, 1), v7 = iVid(k1, 1);
    blocks.push(`    hex (${v0} ${v1} ${v2} ${v3} ${v4} ${v5} ${v6} ${v7}) (${cnt.nRad} ${cnt.nHalf} 1) simpleGrading (2.5 1 1)`);
    backF.push(`        (${v0} ${v3} ${v2} ${v1})`);
    frontF.push(`        (${v4} ${v5} ${v6} ${v7})`);
    obsF.push(`        (${v0} ${v4} ${v7} ${v3})`);
    if (isCyl) {
      const thMid = ((k + 0.5) * Math.PI) / 4;
      const mx = cx + rRef * Math.cos(thMid), my = cy + rRef * Math.sin(thMid);
      edges.push(`    arc ${v0} ${v3} (${mx} ${my} ${zMin})`);
      edges.push(`    arc ${v4} ${v7} (${mx} ${my} ${zMax})`);
    }
  }

  const bmDict = [
    'FoamFile { version 2.0; format ascii; class dictionary; object blockMeshDict; }',
    'scale 1;',
    'vertices', '(', ...verts, ');',
    'blocks', '(', ...blocks, ');',
    'edges', '(', ...edges, ');',
    'boundary', '(',
    '    inlet  { type patch; faces (', ...inletF, '    ); }',
    '    outlet { type patch; faces (', ...outletF, '    ); }',
    '    walls  { type wall;  faces (', ...wallF, '    ); }',
    `    ${patchName} { type wall; faces (`, ...obsF, '    ); }',
    '    back   { type empty; faces (', ...backF, '    ); }',
    '    front  { type empty; faces (', ...frontF, '    ); }',
    ');', '',
  ].join('\n');

  await fsp.mkdir(path.join(absCase, 'system'), { recursive: true });
  await fsp.writeFile(path.join(absCase, 'system', 'blockMeshDict'), bmDict, 'utf8');
  if (!fs.existsSync(path.join(absCase, 'system', 'controlDict'))) {
    await fsp.writeFile(path.join(absCase, 'system', 'controlDict'), 'FoamFile { version 2.0; format ascii; class dictionary; object controlDict; }\napplication foamRun;\nsolver incompressibleFluid;\nstartTime 0;\nendTime 1;\ndeltaT 0.1;\nwriteControl runTime;\nwriteInterval 1;\n', 'utf8');
    await fsp.writeFile(path.join(absCase, 'system', 'fvSchemes'), 'FoamFile { version 2.0; format ascii; class dictionary; object fvSchemes; }\nddtSchemes { default Euler; }\ngradSchemes { default Gauss linear; }\ndivSchemes { default none; }\nlaplacianSchemes { default Gauss linear corrected; }\n', 'utf8');
    await fsp.writeFile(path.join(absCase, 'system', 'fvSolution'), 'FoamFile { version 2.0; format ascii; class dictionary; object fvSolution; }\nsolvers {}\n', 'utf8');
  }
  const r = runRemoteBash(absCase, 'blockMesh > log.blockMesh 2>&1 && checkMesh > log.checkMesh 2>&1', 120);
  const cmLog = fs.existsSync(path.join(absCase, 'log.checkMesh')) ? await fsp.readFile(path.join(absCase, 'log.checkMesh'), 'utf8') : '';
  const cellsMatch = cmLog.match(/cells:\s+(\d+)/);
  return {
    rc: r.rc,
    meshMode: 'structured_symmetric_collar_ogrid',
    meshOk: /Mesh OK/i.test(cmLog),
    cells: cellsMatch ? Number(cellsMatch[1]) : cnt.total,
    obstaclePatch: patchName,
    patches: ['inlet', 'outlet', 'walls', patchName, 'front', 'back'],
    stderr: r.stderr.slice(-500),
  };
}

/**
 * Deterministic 2D Channel + Arbitrary Obstacles Mesh Compiler (`generate2DObstacleMesh`):
 *   - Route 1a (Axis-Aligned Rectangles/Squares): exact orthogonal symmetric multi-block `blockMesh`!
 *   - Route 1b (Single Diamond / 45°-Rotated Square / Cylinder): exact 20-block conformal O-grid collar `blockMesh`!
 *   - Route 2 (Arbitrary Multi-Polygon Shapes): symmetric even-ny background mesh + watertight STL
 *     + `snappyHexMesh -overwrite` + `extrudeMesh` with `front`/`back` set to `empty`.
 */
async function generate2DObstacleMesh(caseDir, spec) {
  const absCase = path.resolve(caseDir);
  const obstacles = spec.obstacles || [];
  const allAxisBoxes = obstacles.length > 0 && obstacles.every(o =>
    ['box', 'rectangle', 'square', 'rect'].includes((o.shape || 'box').toLowerCase()) &&
    Math.abs(Number(o.rotateDeg || 0) % 90) < 1e-6
  );
  if (allAxisBoxes) {
    const boxes = obstacles.map(o => {
      const [cx, cy] = o.center;
      const hx = 0.5 * Number(o.lx ?? o.size?.[0] ?? 1.0);
      const hy = 0.5 * Number(o.ly ?? o.size?.[1] ?? 1.0);
      return { x0: cx - hx, x1: cx + hx, y0: cy - hy, y1: cy + hy };
    });
    return buildAxisAligned2DBlockMesh(absCase, spec, boxes);
  }
  if (obstacles.length === 1) {
    const o = obstacles[0];
    const sh = (o.shape || '').toLowerCase();
    const isRot45Square = ['box', 'rectangle', 'square', 'rect'].includes(sh) &&
      Math.abs((Math.abs(Number(o.rotateDeg || 0)) % 90) - 45) < 1e-3 &&
      Math.abs(Number(o.lx ?? o.size?.[0] ?? 1) - Number(o.ly ?? o.size?.[1] ?? 1)) < 1e-6;
    if (sh === 'diamond' || sh === 'cylinder' || sh === 'circle' || isRot45Square) {
      const resCollar = await buildBodyFittedCollar2DBlockMesh(absCase, spec, o);
      if (resCollar.meshOk) return resCollar;
    }
  }

  const [xMin, xMax] = spec.xRange || [0, 15];
  const [yMin, yMax] = spec.yRange || [0, 5];
  const [zMin, zMax] = spec.zRange || [-0.5, 0.5];
  const thickness = zMax - zMin;
  const nx = Number(spec.nx || 90);
  // Enforce even ny so the horizontal channel centerline lies on an exact cell-face plane (preserves Y-symmetry!)
  const rawNy = Number(spec.ny || 30);
  const ny = rawNy % 2 === 0 ? rawNy : rawNy + 1;
  const refineLevel = Number(spec.refineLevel ?? 1);
  const patchName = spec.obstaclePatch || 'obstacle';
  const zPad = 0.5 * thickness;

  const stlSolids = [];
  for (const [idx, obs] of (spec.obstacles || []).entries()) {
    const sName = obs.name || `${patchName}_${idx}`;
    let poly = [];
    if (obs.shape === 'cylinder' || obs.shape === 'circle') {
      const [cx, cy] = obs.center;
      const r = Number(obs.radius);
      const nSeg = Number(obs.segments || 64);
      for (let k = 0; k < nSeg; k++) {
        const th = (2 * Math.PI * k) / nSeg;
        poly.push([cx + r * Math.cos(th), cy + r * Math.sin(th)]);
      }
    } else if (obs.shape === 'diamond') {
      const [cx, cy] = obs.center;
      const halfDiag = 0.5 * Number(obs.diagonal || 1.0);
      poly = [[cx + halfDiag, cy], [cx, cy + halfDiag], [cx - halfDiag, cy], [cx, cy - halfDiag]];
    } else {
      // box / rotated_box
      const [cx, cy] = obs.center;
      const hx = 0.5 * Number(obs.lx ?? obs.size?.[0] ?? 1.0);
      const hy = 0.5 * Number(obs.ly ?? obs.size?.[1] ?? 1.0);
      const deg = Number(obs.rotateDeg || 0);
      const rad = (deg * Math.PI) / 180;
      const c = Math.cos(rad), s = Math.sin(rad);
      for (const [dx, dy] of [[-hx, -hy], [hx, -hy], [hx, hy], [-hx, hy]]) {
        poly.push([cx + dx * c - dy * s, cy + dx * s + dy * c]);
      }
    }
    stlSolids.push(buildExtrudedPolygonStl(sName, poly, zMin - zPad, zMax + zPad));
  }

  await fsp.mkdir(path.join(absCase, 'constant', 'geometry'), { recursive: true });
  await fsp.mkdir(path.join(absCase, 'system'), { recursive: true });
  await fsp.writeFile(path.join(absCase, 'constant', 'geometry', 'obstacles.stl'), stlSolids.join(''), 'utf8');

  // Pick a guaranteed fluid point near inlet away from obstacles
  const locX = xMin + 0.05 * (xMax - xMin);
  const locY = yMin + 0.5 * (yMax - yMin);
  const locZ = 0.5 * (zMin + zMax);

  const bmDict = [
    'FoamFile { version 2.0; format ascii; class dictionary; object blockMeshDict; }',
    'scale 1;',
    'vertices',
    '(',
    `    (${xMin} ${yMin} ${zMin})`,
    `    (${xMax} ${yMin} ${zMin})`,
    `    (${xMax} ${yMax} ${zMin})`,
    `    (${xMin} ${yMax} ${zMin})`,
    `    (${xMin} ${yMin} ${zMax})`,
    `    (${xMax} ${yMin} ${zMax})`,
    `    (${xMax} ${yMax} ${zMax})`,
    `    (${xMin} ${yMax} ${zMax})`,
    ');',
    `blocks ( hex (0 1 2 3 4 5 6 7) (${nx} ${ny} 2) simpleGrading (1 1 1) );`,
    'boundary',
    '(',
    '    inlet  { type patch; faces ( (0 4 7 3) ); }',
    '    outlet { type patch; faces ( (1 2 6 5) ); }',
    '    walls  { type wall;  faces ( (0 1 5 4) (3 7 6 2) ); }',
    '    back   { type patch; faces ( (0 3 2 1) ); }',
    '    front  { type patch; faces ( (4 5 6 7) ); }',
    ');',
    '',
  ].join('\n');

  const snappyDict = [
    'FoamFile { version 2.0; format ascii; class dictionary; object snappyHexMeshDict; }',
    'castellatedMesh true;',
    'snap            true;',
    'addLayers       false;',
    'geometry',
    '{',
    `    ${patchName} { type triSurface; file "obstacles.stl"; }`,
    '}',
    'castellatedMeshControls',
    '{',
    '    maxLocalCells 200000;',
    `    maxGlobalCells ${Number(spec.maxCells || 100000) * 4};`,
    '    minRefinementCells 0;',
    '    maxLoadUnbalance 0.10;',
    '    nCellsBetweenLevels 2;',
    '    features ();',
    '    refinementSurfaces',
    '    {',
    `        ${patchName} { level (${refineLevel} ${refineLevel}); patchInfo { type wall; } }`,
    '    }',
    '    resolveFeatureAngle 30;',
    '    refinementRegions {}',
    `    locationInMesh (${locX} ${locY} ${locZ});`,
    '    allowFreeStandingZoneFaces true;',
    '}',
    'snapControls { nSmoothPatch 3; tolerance 2.0; nSolveIter 30; nRelaxIter 5; nFeatureSnapIter 10; implicitFeatureSnap false; explicitFeatureSnap true; multiRegionFeatureSnap false; }',
    'addLayersControls { relativeSizes true; layers {}; expansionRatio 1.2; finalLayerThickness 0.3; minThickness 0.1; nGrow 0; featureAngle 60; nRelaxIter 3; nSmoothSurfaceNormals 1; nSmoothNormals 3; nSmoothThickness 10; maxFaceThicknessRatio 0.5; maxThicknessToMedialRatio 0.3; minMedialAxisAngle 90; nBufferCellsNoExtrude 0; nLayerIter 50; }',
    'meshQualityControls { maxNonOrtho 65; maxBoundarySkewness 20; maxInternalSkewness 4; maxConcave 80; minVol 1e-13; minTetQuality -1e30; minArea -1; minTwist 0.02; minDeterminant 0.001; minFaceWeight 0.02; minVolRatio 0.01; minTriangleTwist -1; nSmoothScale 4; errorReduction 0.75; }',
    'mergeTolerance 1e-6;',
    '',
  ].join('\n');

  const extrudeDict = [
    'FoamFile { version 2.0; format ascii; class dictionary; object extrudeMeshDict; }',
    'constructFrom patch;',
    'sourceCase ".";',
    'sourcePatches (back);',
    'exposedPatchName front;',
    'flipNormals true;',
    'extrudeModel',
    '{',
    '    type            linearNormal;',
    '    nLayers         1;',
    '    expansionRatio  1.0;',
    `    thickness       ${thickness};`,
    '}',
    'mergeFaces false;',
    'mergeTol 0;',
    '',
  ].join('\n');

  await fsp.writeFile(path.join(absCase, 'system', 'blockMeshDict'), bmDict, 'utf8');
  await fsp.writeFile(path.join(absCase, 'system', 'snappyHexMeshDict'), snappyDict, 'utf8');
  await fsp.writeFile(path.join(absCase, 'system', 'extrudeMeshDict'), extrudeDict, 'utf8');
  if (!fs.existsSync(path.join(absCase, 'system', 'controlDict'))) {
    await fsp.writeFile(path.join(absCase, 'system', 'controlDict'), 'FoamFile { version 2.0; format ascii; class dictionary; object controlDict; }\napplication foamRun;\nsolver incompressibleFluid;\nstartTime 0;\nendTime 1;\ndeltaT 0.1;\nwriteControl runTime;\nwriteInterval 1;\n', 'utf8');
    await fsp.writeFile(path.join(absCase, 'system', 'fvSchemes'), 'FoamFile { version 2.0; format ascii; class dictionary; object fvSchemes; }\nddtSchemes { default Euler; }\ngradSchemes { default Gauss linear; }\ndivSchemes { default none; }\nlaplacianSchemes { default Gauss linear corrected; }\n', 'utf8');
    await fsp.writeFile(path.join(absCase, 'system', 'fvSolution'), 'FoamFile { version 2.0; format ascii; class dictionary; object fvSolution; }\nsolvers {}\n', 'utf8');
  }

  const pipeline = [
    'blockMesh > log.blockMesh 2>&1',
    'snappyHexMesh -overwrite > log.snappyHexMesh 2>&1',
    'extrudeMesh > log.extrudeMesh 2>&1',
    // Shift extruded mesh back to [zMin, zMax] if needed and mark front/back as empty
    `python3 -c 'import pathlib, re; p=pathlib.Path("constant/polyMesh/boundary"); t=p.read_text(); t=re.sub(r"((?:front|back)\\s*\\{[^}]*?type\\s+)[A-Za-z]+", r"\\1empty", t); p.write_text(t)'`,
    'checkMesh > log.checkMesh 2>&1',
  ].join(' && ');

  const r = runRemoteBash(absCase, pipeline, 300);
  const cmLog = fs.existsSync(path.join(absCase, 'log.checkMesh'))
    ? await fsp.readFile(path.join(absCase, 'log.checkMesh'), 'utf8')
    : '';
  const cellsMatch = cmLog.match(/cells:\s+(\d+)/);
  const meshOk = /Mesh OK/i.test(cmLog);
  return {
    rc: r.rc,
    meshOk,
    cells: cellsMatch ? Number(cellsMatch[1]) : null,
    obstaclePatch: patchName,
    patches: ['inlet', 'outlet', 'walls', patchName, 'front', 'back'],
    stderr: r.stderr.slice(-500),
  };
}

function parseFlags(argv) {
  const pos = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (next && !next.startsWith('--')) {
        flags[key] = next;
        i++;
      } else {
        flags[key] = true;
      }
    } else {
      pos.push(a);
    }
  }
  return { pos, flags };
}

const { pos, flags } = parseFlags(process.argv.slice(2));
const cmd = pos[0];

if (cmd === 'search') {
  const res = searchTutorials(pos.slice(1).join(' '), Number(flags.top || 6));
  console.log(JSON.stringify(res, null, 2));
} else if (cmd === 'clone') {
  const [tutRel, destDir] = [pos[1], pos[2]];
  const rootAbs = path.resolve(OF13_TUTORIALS_ROOT);
  const src = path.resolve(rootAbs, String(tutRel || ''));
  if (!src.startsWith(rootAbs + path.sep) || !fs.existsSync(src)) {
    console.error(`Tutorial not found or outside tutorials root: ${tutRel}`);
    process.exit(1);
  }
  const absDest = path.resolve(destDir);
  copyDirRecursive(src, absDest);
  // Record cloned reference boundary topology metadata (e.g., quasi-2D empty patches)
  try {
    const bmPath = path.join(absDest, 'system', 'blockMeshDict');
    const bndPath = path.join(absDest, 'constant', 'polyMesh', 'boundary');
    const rawTopo = fs.existsSync(bmPath) ? stripFoamComments(fs.readFileSync(bmPath, 'utf8'))
      : (fs.existsSync(bndPath) ? stripFoamComments(fs.readFileSync(bndPath, 'utf8')) : '');
    const emptyPatches = [];
    for (const em of rawTopo.matchAll(/([A-Za-z0-9_.-]+)\s*\{\s*type\s+empty\s*;/g)) {
      emptyPatches.push(em[1]);
    }
    fs.writeFileSync(path.join(absDest, '.cfdriver_origin_meta.json'), JSON.stringify({
      clonedFrom: tutRel,
      emptyPatches,
    }, null, 2) + '\n', 'utf8');
  } catch {}
  const allrunPath = path.join(absDest, 'Allrun');
  const allrun = fs.existsSync(allrunPath) ? fs.readFileSync(allrunPath, 'utf8').slice(0, 2000) : null;
  console.log(JSON.stringify({ cloned: tutRel, destination: absDest, allrun }, null, 2));
} else if (cmd === 'verify') {
  const caseDir = path.resolve(pos[1] || '.');
  const reqQois = flags.qois ? String(flags.qois).split(',').map(s => s.trim()).filter(Boolean) : [];
  const reqText = loadNearbyRequirement(caseDir, flags['requirement-file'] || '');
  const files = await loadCaseFilesMap(caseDir);
  if (flags.fix) {
    const rep = repairCaseSymbolic({ files, dialect: flags.dialect || 'foundation-v13', requiredQoIs: reqQois });
    const changed = await savePatchedFiles(caseDir, files, rep.files);
    const reqAudit = auditCaseAgainstRequirement(rep.files, reqText);
    console.log(JSON.stringify({
      repaired: rep.resolvedByTier1,
      changedFiles: changed,
      actions: rep.actions,
      remainingErrors: rep.afterGraph.errors,
      warnings: rep.afterGraph.warnings,
      requirementAudit: reqAudit,
    }, null, 2));
  } else {
    const g = verifyCaseGraph(files, { dialect: flags.dialect || 'foundation-v13', requiredQoIs: reqQois });
    const reqAudit = auditCaseAgainstRequirement(files, reqText);
    console.log(JSON.stringify({ ...g, requirementAudit: reqAudit }, null, 2));
  }
} else if (cmd === 'build-3d-reactor') {
  // Parametric PhysIR 3D Chemical Reactor Compiler (`bubble_column_3d` & `rushton_mrf_3d`)
  const caseDir = path.resolve(pos[1] || '.');
  const spec = flags.spec ? JSON.parse(flags.spec) : JSON.parse(await fsp.readFile(path.resolve(flags['spec-file']), 'utf8'));
  const topo = spec.topology || 'bubble_column_3d';

  if (topo === 'bubble_column_3d') {
    for (const reqKey of ['width', 'height', 'depth', 'spargerWidth', 'spargerDepth', 'superficialGasVelocity', 'endTime']) {
      if (!(Number(spec[reqKey]) > 0)) {
        console.error(`build-3d-reactor (bubble_column_3d) requires positive numeric spec.${reqKey} (zero implicit defaults allowed).`);
        process.exit(2);
      }
    }
    const tutSrc = path.join(OF13_TUTORIALS_ROOT, 'multiphaseEuler', 'bubbleColumn');
    await fsp.rm(caseDir, { recursive: true, force: true }).catch(() => {});
    copyDirRecursive(tutSrc, caseDir);

    const W = Number(spec.width);
    const H = Number(spec.height);
    const D = Number(spec.depth);
    const Ws = Number(spec.spargerWidth);
    const Ds = Number(spec.spargerDepth);
    const x1 = 0.5 * (W - Ws), x2 = 0.5 * (W + Ws);
    const z1 = 0.5 * (D - Ds), z2 = 0.5 * (D + Ds);
    // Balanced 3D wall-recirculation resolution prior (~15.5k cells -> ~220s on 8 MPI ranks for 25s physical time!)
    const nxOut = Math.min(8, Math.max(7, Number(spec.nxOuter || 7))), nxSp = Math.max(4, Number(spec.nxSparger || 4));
    const ny = Math.min(54, Math.max(48, Number(spec.ny || 48)));
    const nzOut = Math.min(8, Math.max(7, Number(spec.nzOuter || 7))), nzSp = Math.max(4, Number(spec.nzSparger || 4));

    // 32-vertex 9-block conformal 3D mesh with exact central sparger `inlet`, `outlet`, and `walls`
    const xs = [0, x1, x2, W], zs = [0, z1, z2, D], ys = [0, H];
    const verts = [];
    for (const y of ys) for (const z of zs) for (const x of xs) verts.push(`    (${x} ${y} ${z})`);
    const vid = (ix, iy, iz) => iy * 16 + iz * 4 + ix;
    const nxs = [nxOut, nxSp, nxOut], nzs = [nzOut, nzSp, nzOut];
    const blocks = [];
    for (let kz = 0; kz < 3; kz++) {
      for (let ix = 0; ix < 3; ix++) {
        const b0 = vid(ix, 0, kz), b1 = vid(ix + 1, 0, kz), b2 = vid(ix + 1, 1, kz), b3 = vid(ix, 1, kz);
        const f0 = vid(ix, 0, kz + 1), f1 = vid(ix + 1, 0, kz + 1), f2 = vid(ix + 1, 1, kz + 1), f3 = vid(ix, 1, kz + 1);
        blocks.push(`    hex (${b0} ${b1} ${b2} ${b3} ${f0} ${f1} ${f2} ${f3}) (${nxs[ix]} ${ny} ${nzs[kz]}) simpleGrading (1 1 1)`);
      }
    }
    const wallFaces = [];
    // Bottom outer 8 faces (outward normal -y -> (v(ix+1,0,kz) v(ix+1,0,kz+1) v(ix,0,kz+1) v(ix,0,kz)))
    let spargerFace = '';
    for (let kz = 0; kz < 3; kz++) {
      for (let ix = 0; ix < 3; ix++) {
        const face = `(${vid(ix + 1, 0, kz)} ${vid(ix + 1, 0, kz + 1)} ${vid(ix, 0, kz + 1)} ${vid(ix, 0, kz)})`;
        if (ix === 1 && kz === 1) spargerFace = `            ${face}`;
        else wallFaces.push(`            ${face}`);
      }
    }
    const topFaces = [];
    for (let kz = 0; kz < 3; kz++) {
      for (let ix = 0; ix < 3; ix++) {
        topFaces.push(`            (${vid(ix, 1, kz)} ${vid(ix, 1, kz + 1)} ${vid(ix + 1, 1, kz + 1)} ${vid(ix + 1, 1, kz)})`);
      }
    }
    for (let ix = 0; ix < 3; ix++) {
      // z = 0 (-z) & z = D (+z)
      wallFaces.push(`            (${vid(ix, 0, 0)} ${vid(ix, 1, 0)} ${vid(ix + 1, 1, 0)} ${vid(ix + 1, 0, 0)})`);
      wallFaces.push(`            (${vid(ix + 1, 0, 3)} ${vid(ix + 1, 1, 3)} ${vid(ix, 1, 3)} ${vid(ix, 0, 3)})`);
    }
    for (let kz = 0; kz < 3; kz++) {
      // x = 0 (-x) & x = W (+x)
      wallFaces.push(`            (${vid(0, 0, kz + 1)} ${vid(0, 1, kz + 1)} ${vid(0, 1, kz)} ${vid(0, 0, kz)})`);
      wallFaces.push(`            (${vid(3, 0, kz)} ${vid(3, 1, kz)} ${vid(3, 1, kz + 1)} ${vid(3, 0, kz + 1)})`);
    }
    const bmDict = [
      'FoamFile { version 2.0; format ascii; class dictionary; object blockMeshDict; }',
      'scale 1;',
      'vertices', '(', ...verts, ');',
      'blocks', '(', ...blocks, ');',
      'boundary', '(',
      '    inlet  { type patch; faces (', spargerFace, '    ); }',
      '    outlet { type patch; faces (', ...topFaces, '    ); }',
      '    walls  { type wall;  faces (', ...wallFaces, '    ); }',
      ');', '',
    ].join('\n');
    await fsp.writeFile(path.join(caseDir, 'system', 'blockMeshDict'), bmDict, 'utf8');

    // Configure phaseProperties & 3D gas-liquid closures (SchillerNaumann + virtualMass + lift + Burns TD)
    const db = Number(spec.bubbleDiameter || 0.004);
    const sigma = Number(spec.sigma ?? 0.072);
    let pp = await fsp.readFile(path.join(caseDir, 'constant', 'phaseProperties'), 'utf8');
    pp = pp.replace(/diameterModel\s+isothermal\s*;[\s\S]*?p0\s+[^;]+;\s*\}/, `diameterModel   constant;\n    constantCoeffs { d ${db}; }`);
    pp = pp.replace(/sigma\s+[-+0-9.eE]+\s*;/, `sigma           ${sigma};`);
    await fsp.writeFile(path.join(caseDir, 'constant', 'phaseProperties'), pp, 'utf8');

    // Wellek (1966) deformed-bubble aspect ratio + Tomiyama et al. (2002, CES 57, Eq. 24) lift coefficient Cl(Eo_H)
    const eoSphere = (9.81 * (1000 - 1.2) * db * db) / Math.max(1e-6, sigma);
    const dHoriz = db * Math.cbrt(1 + 0.163 * Math.pow(eoSphere, 0.757));
    const eoH = (9.81 * (1000 - 1.2) * dHoriz * dHoriz) / Math.max(1e-6, sigma);
    const fTomiyama = 0.00105 * Math.pow(eoH, 3) - 0.0159 * Math.pow(eoH, 2) - 0.0204 * eoH + 0.474;
    const clTomiyama = Number(Math.max(-0.25, Math.min(0.288, fTomiyama)).toPrecision(4));

    const mtDict = [
      'FoamFile { version 2.0; format ascii; class dictionary; location "constant"; object momentumTransfer; }',
      'drag { blending segregated; air_dispersedIn_water { type SchillerNaumann; residualRe 1e-3; } water_dispersedIn_air { type SchillerNaumann; residualRe 1e-3; } air_segregatedWith_water { type segregated; m 0.5; n 8; } }',
      'virtualMass { air_dispersedIn_water { type constantCoefficient; Cvm 0.5; } water_dispersedIn_air { type constantCoefficient; Cvm 0.5; } }',
      `lift { air_dispersedIn_water { type constantCoefficient; Cl ${clTomiyama}; } water_dispersedIn_air { type none; } }`,
      'wallLubrication {}',
      'turbulentDispersion { air_dispersedIn_water { type Burns; sigma 0.9; } water_dispersedIn_air { type none; } }',
      '',
    ].join('\n');
    await fsp.writeFile(path.join(caseDir, 'constant', 'momentumTransfer'), mtDict, 'utf8');

    // Sparger gas flux conservation: alpha_in * U_in = U_sup * (W * D) / (Ws * Ds)
    const uSup = Number(spec.superficialGasVelocity || 0.0049);
    const jSparger = spec.spargerSuperficialVelocity ? Number(spec.spargerSuperficialVelocity) : uSup * ((W * D) / (Ws * Ds));
    const alphaIn = Number(spec.spargerGasAlpha || 0.5);
    const uGasIn = jSparger / alphaIn;

    let aAir = await fsp.readFile(path.join(caseDir, '0', 'alpha.air.orig'), 'utf8');
    let aWat = await fsp.readFile(path.join(caseDir, '0', 'alpha.water.orig'), 'utf8');
    aAir = aAir.replace(/(inlet\s*\{[^}]*value\s+)uniform\s+[-+0-9.eE]+/, `$1uniform ${alphaIn}`).replace(/internalField\s+uniform\s+[-+0-9.eE]+/, 'internalField   uniform 0');
    aWat = aWat.replace(/(inlet\s*\{[^}]*value\s+)uniform\s+[-+0-9.eE]+/, `$1uniform ${1 - alphaIn}`).replace(/internalField\s+uniform\s+[-+0-9.eE]+/, 'internalField   uniform 1');
    await fsp.writeFile(path.join(caseDir, '0', 'alpha.air'), aAir, 'utf8');
    await fsp.writeFile(path.join(caseDir, '0', 'alpha.water'), aWat, 'utf8');
    await fsp.rm(path.join(caseDir, '0', 'alpha.air.orig'), { force: true });
    await fsp.rm(path.join(caseDir, '0', 'alpha.water.orig'), { force: true });

    let uAir = await fsp.readFile(path.join(caseDir, '0', 'U.air'), 'utf8');
    uAir = uAir.replace(/(inlet\s*\{[^}]*value\s+)[^;]+;/, `$1uniform (0 ${uGasIn} 0);`);
    await fsp.writeFile(path.join(caseDir, '0', 'U.air'), uAir, 'utf8');

    const endTime = Number(spec.endTime || 25);
    const writeInterval = Number(spec.writeInterval || 2.5);
    const avgStart = Number(spec.avgStartTime ?? Math.max(5, 0.32 * endTime));
    if (fs.existsSync(path.join(caseDir, 'system', 'functions'))) {
      await fsp.rm(path.join(caseDir, 'system', 'functions'), { force: true });
    }
    const cd = [
      'FoamFile { version 2.0; format ascii; class dictionary; location "system"; object controlDict; }',
      'application     foamRun;',
      'solver          multiphaseEuler;',
      'startFrom       startTime;',
      'startTime       0;',
      'stopAt          endTime;',
      `endTime         ${endTime};`,
      'deltaT          0.002;',
      'writeControl    adjustableRunTime;',
      `writeInterval   ${writeInterval};`,
      'purgeWrite      0;',
      'writeFormat     ascii;',
      'writePrecision  8;',
      'writeCompression off;',
      'timeFormat      general;',
      'timePrecision   6;',
      'runTimeModifiable true;',
      'adjustTimeStep  yes;',
      'maxCo           0.5;',
      'maxDeltaT       0.02;',
      'functions',
      '{',
      '    fieldAverage1',
      '    {',
      '        type            fieldAverage;',
      '        libs            ("libfieldFunctionObjects.so");',
      '        writeControl    writeTime;',
      `        timeStart       ${avgStart};`,
      '        fields ( U.water { mean on; prime2Mean off; base time; } alpha.air { mean on; prime2Mean off; base time; } );',
      '    }',
      '}',
      '',
    ].join('\n');
    await fsp.writeFile(path.join(caseDir, 'system', 'controlDict'), cd, 'utf8');
    const r = runRemoteBash(caseDir, 'blockMesh > log.blockMesh 2>&1 && checkMesh > log.checkMesh 2>&1', 120);
    const cm = fs.existsSync(path.join(caseDir, 'log.checkMesh')) ? await fsp.readFile(path.join(caseDir, 'log.checkMesh'), 'utf8') : '';
    console.log(JSON.stringify({ ok: /Mesh OK/i.test(cm), topology: topo, uGasInlet: uGasIn, spargerAlpha: alphaIn, rc: r.rc }, null, 2));
    process.exit(/Mesh OK/i.test(cm) ? 0 : 1);
  } else if (topo === 'rushton_mrf_3d') {
    for (const reqKey of ['impellerDiameter', 'blades', 'rpm', 'rho', 'nu']) {
      if (!(Number(spec[reqKey]) > 0)) {
        console.error(`build-3d-reactor (rushton_mrf_3d) requires positive numeric spec.${reqKey} (zero implicit defaults allowed).`);
        process.exit(2);
      }
    }
    const tutSrc = path.join(OF13_TUTORIALS_ROOT, 'incompressibleFluid', 'simpleRushtonMRF');
    await fsp.rm(caseDir, { recursive: true, force: true }).catch(() => {});
    copyDirRecursive(tutSrc, caseDir);

    const D_imp = Number(spec.impellerDiameter);
    const scale = D_imp / 0.30; // Tutorial native stirrer6.obj diameter is 0.30 m
    const blades = Number(spec.blades);
    const rpm = Number(spec.rpm);
    const omegaRad = (2 * Math.PI * rpm) / 60;
    const rho = Number(spec.rho);
    const nu = Number(spec.nu);
    const endTime = Number(spec.endTime || 1000);

    // Closed flat-top MRF stirred tank: set Uinlet 0 in 0/U.orig so Allmesh/createBaffles generates exact closed-vessel BCs with MRFnoSlip!
    let uOrig = await fsp.readFile(path.join(caseDir, '0', 'U.orig'), 'utf8');
    uOrig = uOrig.replace(/Uinlet\s+[-+0-9.eE]+\s*;/, 'Uinlet          0;');
    await fsp.writeFile(path.join(caseDir, '0', 'U.orig'), uOrig, 'utf8');

    const rotProp = [
      'FoamFile { version 2.0; format ascii; class dictionary; object rotatingZoneProperties; }',
      'origin    (0 0 0);',
      'axis      (0 0 1);',
      `omega     ${omegaRad};`,
      '',
    ].join('\n');
    await fsp.writeFile(path.join(caseDir, 'constant', 'rotatingZoneProperties'), rotProp, 'utf8');

    const physProp = [
      'FoamFile { version 2.0; format ascii; class dictionary; location "constant"; object physicalProperties; }',
      'viscosityModel  constant;',
      `nu              ${nu};`,
      '',
    ].join('\n');
    await fsp.writeFile(path.join(caseDir, 'constant', 'physicalProperties'), physProp, 'utf8');

    const fnTxt = [
      'FoamFile { version 2.0; format ascii; class dictionary; location "system"; object functions; }',
      'forces',
      '{',
      '    type            forces;',
      '    libs            ("libforces.so");',
      '    writeControl    timeStep;',
      '    writeInterval   5;',
      '    log             false;',
      '    patches         (stirrer);',
      '    rho             rhoInf;',
      `    rhoInf          ${rho};`,
      '    CofR            (0 0 0);',
      '}',
      '',
    ].join('\n');
    await fsp.writeFile(path.join(caseDir, 'system', 'functions'), fnTxt, 'utf8');

    // Enforce steady-state SIMPLE (nOuterCorrectors 1) so 600 iterations converge in ~100s without redundant outer PIMPLE loops
    let fvSol = await fsp.readFile(path.join(caseDir, 'system', 'fvSolution'), 'utf8');
    fvSol = fvSol.replace(/nOuterCorrectors\s+\d+\s*;/, 'nOuterCorrectors 1;');
    await fsp.writeFile(path.join(caseDir, 'system', 'fvSolution'), fvSol, 'utf8');

    const cappedEndTime = Math.min(Math.max(500, endTime), 600);
    let cd = await fsp.readFile(path.join(caseDir, 'system', 'controlDict'), 'utf8');
    cd = cd.replace(/endTime\s+\d+\s*;/, `endTime         ${cappedEndTime};`).replace(/writeInterval\s+\d+\s*;/, `writeInterval   ${Math.floor(cappedEndTime / 2)};`);
    await fsp.writeFile(path.join(caseDir, 'system', 'controlDict'), cd, 'utf8');

    // Copy 0/*.orig -> 0/* and run `./Allmesh -i <blades>` + optional scale transformPoints
    const scaleCmd = Math.abs(scale - 1.0) > 1e-4 ? ` && transformPoints "scale=(${scale} ${scale} ${scale})" > log.transformPoints 2>&1` : '';
    const meshPipeline = `for f in 0/*.orig; do cp "$f" "\${f%.orig}"; done && chmod +x Allmesh && ./Allmesh -i ${blades} > log.Allmesh 2>&1${scaleCmd} && checkMesh > log.checkMesh 2>&1`;
    const r = runRemoteBash(caseDir, meshPipeline, 240);
    const cm = fs.existsSync(path.join(caseDir, 'log.checkMesh')) ? await fsp.readFile(path.join(caseDir, 'log.checkMesh'), 'utf8') : '';
    console.log(JSON.stringify({ ok: /Mesh OK/i.test(cm), topology: topo, blades, rpm, omegaRad, impellerDiameter: D_imp, rc: r.rc }, null, 2));
    process.exit(/Mesh OK/i.test(cm) ? 0 : 1);
  }
} else if (cmd === 'compile-ir') {
  const irPath = path.resolve(pos[1]);
  const destDir = path.resolve(pos[2]);
  const ir = JSON.parse(await fsp.readFile(irPath, 'utf8'));
  const compiled = compilePhysIRToCase(ir);
  for (const [rel, content] of Object.entries(compiled.files)) {
    const full = path.join(destDir, rel);
    await fsp.mkdir(path.dirname(full), { recursive: true });
    await fsp.writeFile(full, content, 'utf8');
  }
  console.log(JSON.stringify({ dialect: compiled.dialect, priors: compiled.priors, verification: compiled.verification }, null, 2));
} else if (cmd === 'build-2d') {
  // Unified one-shot 2D Channel/Cavity + Optional Obstacles + PhysIR Case Compiler!
  const caseDir = path.resolve(pos[1] || '.');
  const rawSpec = flags.spec
    ? (fs.existsSync(flags.spec) ? JSON.parse(await fsp.readFile(path.resolve(flags.spec), 'utf8')) : JSON.parse(flags.spec))
    : JSON.parse(await fsp.readFile(path.resolve(flags['spec-file']), 'utf8'));
  // Normalize flat/alias keys commonly emitted by smaller/flash LLMs into canonical PhysIR schema
  const spec = {
    ...rawSpec,
    turbulenceModel: rawSpec.turbulenceModel || rawSpec.turbulence || rawSpec.model || 'kOmegaSST',
    physics: {
      ...(rawSpec.physics || {}),
      U_ref: rawSpec.physics?.U_ref ?? rawSpec.U_ref ?? 1.0,
      L_ref: rawSpec.physics?.L_ref ?? rawSpec.L_ref ?? 1.0,
      ...(rawSpec.physics?.U_inlet || rawSpec.U_inlet ? { U_inlet: rawSpec.physics?.U_inlet || rawSpec.U_inlet } : {}),
      ...(rawSpec.physics?.nu !== undefined || rawSpec.nu !== undefined || rawSpec.viscosity !== undefined
        ? { nu: rawSpec.physics?.nu ?? rawSpec.nu ?? rawSpec.viscosity } : {}),
      ...(rawSpec.physics?.T_ref !== undefined || rawSpec.T_ref !== undefined ? { T_ref: rawSpec.physics?.T_ref ?? rawSpec.T_ref } : {}),
      ...(rawSpec.physics?.p_ref !== undefined || rawSpec.p_ref !== undefined ? { p_ref: rawSpec.physics?.p_ref ?? rawSpec.p_ref } : {}),
    },
    controls: {
      ...(rawSpec.controls || {}),
      ...(rawSpec.controls?.startTime !== undefined || rawSpec.startTime !== undefined ? { startTime: rawSpec.controls?.startTime ?? rawSpec.startTime } : {}),
      ...(rawSpec.controls?.endTime !== undefined || rawSpec.endTime !== undefined || rawSpec.finalTime !== undefined
        ? { endTime: rawSpec.controls?.endTime ?? rawSpec.endTime ?? rawSpec.finalTime } : {}),
      ...(rawSpec.controls?.deltaT !== undefined || rawSpec.deltaT !== undefined || rawSpec.dt !== undefined
        ? { deltaT: rawSpec.controls?.deltaT ?? rawSpec.deltaT ?? rawSpec.dt } : {}),
      ...(rawSpec.controls?.writeControl || rawSpec.writeControl ? { writeControl: rawSpec.controls?.writeControl || rawSpec.writeControl } : {}),
      ...(rawSpec.controls?.writeInterval !== undefined || rawSpec.writeInterval !== undefined
        ? { writeInterval: rawSpec.controls?.writeInterval ?? rawSpec.writeInterval } : {}),
      ...(rawSpec.controls?.adjustTimeStep !== undefined || rawSpec.adjustTimeStep !== undefined
        ? { adjustTimeStep: rawSpec.controls?.adjustTimeStep ?? rawSpec.adjustTimeStep } : {}),
      ...(rawSpec.controls?.maxCo !== undefined || rawSpec.maxCo !== undefined
        ? { maxCo: rawSpec.controls?.maxCo ?? rawSpec.maxCo } : {}),
    },
  };
  let meshResult = null;
  let patches = spec.patches;
  if (Array.isArray(spec.obstacles) && spec.obstacles.length > 0) {
    meshResult = await generate2DObstacleMesh(caseDir, spec);
    if (!meshResult.meshOk) {
      console.error(JSON.stringify({ ok: false, stage: 'mesh-2d', meshResult }, null, 2));
      process.exit(1);
    }
    const obsPatch = meshResult.obstaclePatch;
    patches = [
      { name: 'inlet', type: 'patch', role: 'inlet' },
      { name: 'outlet', type: 'patch', role: 'outlet' },
      { name: 'walls', type: 'wall', role: 'wall' },
      { name: obsPatch, type: 'wall', role: 'wall' },
      { name: 'front', type: 'empty', role: 'empty' },
      { name: 'back', type: 'empty', role: 'empty' },
    ];
  } else if (spec.xRange && spec.yRange && spec.nx && spec.ny) {
    const [x0, x1] = spec.xRange;
    const [y0, y1] = spec.yRange;
    const [z0, z1] = spec.zRange || [0, 0.01];
    const scale = spec.scale ?? 1;
    const isCavity = spec.topology === 'cavity';
    const bm = [
      'FoamFile { version 2.0; format ascii; class dictionary; object blockMeshDict; }',
      `scale ${scale};`,
      'vertices',
      '(',
      `    (${x0} ${y0} ${z0}) (${x1} ${y0} ${z0}) (${x1} ${y1} ${z0}) (${x0} ${y1} ${z0})`,
      `    (${x0} ${y0} ${z1}) (${x1} ${y0} ${z1}) (${x1} ${y1} ${z1}) (${x0} ${y1} ${z1})`,
      ');',
      `blocks ( hex (0 1 2 3 4 5 6 7) (${spec.nx} ${spec.ny} 1) simpleGrading (1 1 1) );`,
      'boundary',
      '(',
      ...(isCavity ? [
        '    movingWall { type wall; faces ( (3 7 6 2) ); }',
        '    fixedWalls { type wall; faces ( (0 4 7 3) (2 6 5 1) (1 5 4 0) ); }',
        '    frontAndBack { type empty; faces ( (0 3 2 1) (4 5 6 7) ); }',
      ] : [
        '    inlet  { type patch; faces ( (0 4 7 3) ); }',
        '    outlet { type patch; faces ( (1 2 6 5) ); }',
        '    walls  { type wall;  faces ( (0 1 5 4) (3 7 6 2) ); }',
        '    frontAndBack { type empty; faces ( (0 3 2 1) (4 5 6 7) ); }',
      ]),
      ');',
      '',
    ].join('\n');
    await fsp.mkdir(path.join(caseDir, 'system'), { recursive: true });
    await fsp.writeFile(path.join(caseDir, 'system', 'blockMeshDict'), bm, 'utf8');
    if (!patches) {
      patches = isCavity
        ? [
          { name: 'movingWall', type: 'wall', role: 'movingWall', U: spec.movingWallU || [1, 0, 0] },
          { name: 'fixedWalls', type: 'wall', role: 'wall' },
          { name: 'frontAndBack', type: 'empty', role: 'empty' },
        ]
        : [
          { name: 'inlet', type: 'patch', role: 'inlet' },
          { name: 'outlet', type: 'patch', role: 'outlet' },
          { name: 'walls', type: 'wall', role: 'wall' },
          { name: 'frontAndBack', type: 'empty', role: 'empty' },
        ];
    }
  }
  const compiled = compilePhysIRToCase({ ...spec, dialect: spec.dialect || 'foundation-v13', patches });
  for (const [rel, content] of Object.entries(compiled.files)) {
    const full = path.join(caseDir, rel);
    await fsp.mkdir(path.dirname(full), { recursive: true });
    await fsp.writeFile(full, content, 'utf8');
  }
  if (!meshResult && fs.existsSync(path.join(caseDir, 'system', 'blockMeshDict'))) {
    const r = runRemoteBash(caseDir, 'blockMesh > log.blockMesh 2>&1 && checkMesh > log.checkMesh 2>&1', 120);
    const cmLog = fs.existsSync(path.join(caseDir, 'log.checkMesh')) ? await fsp.readFile(path.join(caseDir, 'log.checkMesh'), 'utf8') : '';
    meshResult = { rc: r.rc, meshOk: /Mesh OK/i.test(cmLog) };
  }
  console.log(JSON.stringify({
    ok: compiled.verification.ok,
    meshResult,
    priors: compiled.priors,
    verificationErrors: compiled.verification.errors,
  }, null, 2));
  process.exit(compiled.verification.ok ? 0 : 1);
} else if (cmd === 'mesh-2d') {
  const caseDir = path.resolve(pos[1] || '.');
  const spec = flags.spec ? JSON.parse(flags.spec) : JSON.parse(await fsp.readFile(path.resolve(flags['spec-file']), 'utf8'));
  const res = await generate2DObstacleMesh(caseDir, spec);
  console.log(JSON.stringify(res, null, 2));
  process.exit(res.rc === 0 && res.meshOk ? 0 : 1);
} else if (cmd === 'post-add') {
  const caseDir = path.resolve(pos[1] || '.');
  const specs = flags.spec ? JSON.parse(flags.spec) : JSON.parse(await fsp.readFile(path.resolve(flags['spec-file']), 'utf8'));
  const arr = Array.isArray(specs) ? specs : [specs];
  // Auto-detect quasi-2D empty-patch spanwise thickness min(dx,dy,dz) when Aref is omitted
  try {
    const bndPath = path.join(caseDir, 'constant', 'polyMesh', 'boundary');
    const ptsPath = path.join(caseDir, 'constant', 'polyMesh', 'points');
    if (fs.existsSync(bndPath) && fs.existsSync(ptsPath) && /\btype\s+empty\s*;/.test(fs.readFileSync(bndPath, 'utf8'))) {
      const ptsTxt = fs.readFileSync(ptsPath, 'utf8').slice(0, 600000);
      let xMin = Infinity, xMax = -Infinity, yMin = Infinity, yMax = -Infinity, zMin = Infinity, zMax = -Infinity;
      for (const pm of ptsTxt.matchAll(/\(\s*([-+0-9.eE]+)\s+([-+0-9.eE]+)\s+([-+0-9.eE]+)\s*\)/g)) {
        const xv = Number(pm[1]), yv = Number(pm[2]), zv = Number(pm[3]);
        if (Number.isFinite(xv)) { if (xv < xMin) xMin = xv; if (xv > xMax) xMax = xv; }
        if (Number.isFinite(yv)) { if (yv < yMin) yMin = yv; if (yv > yMax) yMax = yv; }
        if (Number.isFinite(zv)) { if (zv < zMin) zMin = zv; if (zv > zMax) zMax = zv; }
      }
      const spanThickness = Math.min(xMax - xMin, yMax - yMin, zMax - zMin);
      if (Number.isFinite(spanThickness) && spanThickness > 1e-6 && Math.abs(spanThickness - 1.0) > 0.05) {
        for (const s of arr) {
          if (s.type === 'forceCoeffs' && s.Aref === undefined) {
            const lRef = Number(s.lRef ?? 1.0);
            s.Aref = Number((lRef * spanThickness).toPrecision(8));
          }
        }
      }
    }
  } catch {}
  const files = await loadCaseFilesMap(caseDir);
  const g = verifyCaseGraph(files, { dialect: flags.dialect || 'foundation-v13' });
  const isComp = ['fluid', 'shockFluid', 'compressibleVoF', 'multicomponentFluid', 'rhoSimpleFoam', 'rhoPimpleFoam', 'rhoCentralFoam'].includes(g.detectedSolver);
  const next = injectFunctionObjectsIntoCase(files, arr, { dialect: g.dialect, isCompressible: isComp });
  const changed = await savePatchedFiles(caseDir, files, next);
  console.log(JSON.stringify({ ok: true, dialect: g.dialect, isCompressible: isComp, injected: arr.map(s => s.name || s.type), changedFiles: changed }, null, 2));
} else if (cmd === 'sweep') {
  const baseCaseDir = path.resolve(pos[1] || '.');
  const outRoot = path.resolve(flags['out-dir'] || path.dirname(baseCaseDir));
  const branches = flags.branches ? JSON.parse(flags.branches) : JSON.parse(await fsp.readFile(path.resolve(flags['spec-file']), 'utf8'));
  const baseFiles = await loadCaseFilesMap(baseCaseDir);
  const compiled = compileSensitivityBranches(baseFiles, branches, { dialect: flags.dialect || 'foundation-v13' });
  const written = [];
  for (const br of compiled.branches) {
    const dst = path.join(outRoot, br.id);
    copyDirRecursive(baseCaseDir, dst);
    await savePatchedFiles(dst, baseFiles, br.files);
    written.push({ id: br.id, dir: dst, ok: br.ok, errors: br.errors });
  }
  console.log(JSON.stringify({ allOk: compiled.allOk, branchCount: compiled.branchCount, branches: written }, null, 2));
  process.exit(compiled.allOk ? 0 : 1);
} else if (cmd === 'run') {
  const caseDir = path.resolve(pos[1] || '.');
  const receipt = await runWithCloseout(caseDir, {
    cores: flags.cores ? Number(flags.cores) : 1,
    prep: flags.prep || '',
    solver: flags.solver || 'foamRun',
    timeout: flags.timeout ? Number(flags.timeout) : 3600,
    autoFix: flags['no-autofix'] ? false : true,
  });
  console.log(JSON.stringify(receipt, null, 2));
  process.exit(receipt.passedCloseout ? 0 : 1);
} else {
  console.error('Usage: cfdriver_cli.mjs <search|clone|verify|compile-ir|run> ...');
  process.exit(1);
}
