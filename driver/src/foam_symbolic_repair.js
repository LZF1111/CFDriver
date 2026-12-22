// foam_symbolic_repair.js
// CFDriver 2.0: Tier-1 Deterministic Symbolic Fault-Tree Repair Engine (0-token, <50ms)
// + Tier-2 Compressed Root-Cause Packet Builder (eliminating 800k-token LLM debug loops).
//
// Operates on both static case-graph errors (from verifyCaseGraph) and runtime OpenFOAM logs
// (FOAM FATAL IO ERROR, FPE/Courant blowup, missing field/patch, pressure dimension mismatch,
// dialect mismatch, VOF capillary instability, missing gas-liquid closures, post-End SIGABRT).

import crypto from 'node:crypto';
import {
  CANONICAL_DIMENSIONS,
  verifyCaseGraph,
  stripFoamComments,
} from './foam_physir_compiler.js';

const sha256 = s => crypto.createHash('sha256').update(String(s || '')).digest('hex');

export const RUNTIME_FAULT_SIGNATURES = Object.freeze([
  {
    code: 'RUNTIME_MISSING_FIELD',
    tier: 1,
    regex: /cannot find file\s+"[^"]*\/0\/([A-Za-z0-9_.]+)"/i,
    extract: m => ({ field: m[1] }),
  },
  {
    code: 'RUNTIME_MISSING_PATCH',
    tier: 1,
    regex: /Cannot find patchField entry for\s+([A-Za-z0-9_.:-]+)/i,
    extract: m => ({ patch: m[1] }),
  },
  {
    code: 'RUNTIME_DIMENSION_CONFLICT',
    tier: 1,
    regex: /Incompatible dimensions for operation[\s\S]{0,240}?\[([^\]]+)\][\s\S]{0,120}?\[([^\]]+)\]/i,
    extract: m => ({ leftDim: m[1].trim(), rightDim: m[2].trim() }),
  },
  {
    code: 'RUNTIME_COURANT_BLOWUP',
    tier: 1,
    regex: /Maximum Courant Number exceeded|Courant Number.*max:\s*(?:nan|inf|-inf)|time step continuity errors.*global\s*=\s*(?:nan|inf|[-+]?[0-9.]+e\+(?:0?[2-9]|[1-9]\d))/i,
    extract: () => ({ maxCoObserved: Infinity }),
  },
  {
    code: 'RUNTIME_FPE_DIVERGENCE',
    tier: 1,
    regex: /(?<!Enabling )Floating point exception(?! trapping)|(?<!FOAM_)SIGFPE(?!\s*:)\b|FOAM FATAL ERROR:\s*Maximum number of iterations exceeded|solution singularity|\bNaN\b/i,
    extract: () => ({}),
  },
  {
    code: 'RUNTIME_MISSING_SOLVER_ENTRY',
    tier: 1,
    regex: /keyword\s+([A-Za-z0-9_.]+Final|[A-Za-z0-9_.]+)\s+is undefined in dictionary\s+"[^"]*fvSolution\.solvers"/i,
    extract: m => ({ solverEntry: m[1] }),
  },
  {
    code: 'RUNTIME_MISSING_DIV_SCHEME',
    tier: 1,
    regex: /keyword\s+(div\([^)]+\))\s+is undefined in dictionary\s+"[^"]*fvSchemes\.divSchemes"/i,
    extract: m => ({ divTerm: m[1] }),
  },
  {
    code: 'RUNTIME_POST_END_SIGABRT',
    tier: 1,
    regex: /\bEnd\b[\s\S]*(?:SIGABRT|Aborted|double free|corrupted|munmap_chunk|exit\s*[:=]\s*-6)/i,
    extract: () => ({}),
  },
  {
    code: 'RUNTIME_DECOMPOSE_MISMATCH',
    tier: 1,
    regex: /number of processor directories.*does not match|numberOfSubdomains.*mismatch|MPI_Init.*ranks/i,
    extract: () => ({}),
  },
  {
    code: 'RUNTIME_MISSING_WALLDIST',
    tier: 1,
    regex: /entry\s+'wallDist'\s+not found in dictionary|keyword\s+wallDist\s+is undefined/i,
    extract: () => ({}),
  },
  {
    code: 'RUNTIME_LES_MISSING_DELTA',
    tier: 1,
    regex: /entry\s+'delta'\s+not found in dictionary|keyword\s+delta\s+is undefined/i,
    extract: () => ({}),
  },
  {
    code: 'RUNTIME_MISSING_TURB_MODEL_KEY',
    tier: 1,
    regex: /keyword\s+model\s+is undefined in dictionary\s+"[^"]*momentumTransport/i,
    extract: () => ({}),
  },
  {
    code: 'RUNTIME_LEGACY_SOLVER_V13',
    tier: 1,
    regex: /Unknown solver(?: type)?\s+([A-Za-z0-9_]+)|([A-Za-z0-9_]+Foam):\s*command not found/i,
    extract: m => ({ legacySolver: m[1] || m[2] }),
  },
  {
    code: 'RUNTIME_MISSING_RELAXATION_OR_P_REF',
    tier: 1,
    regex: /keyword\s+pRefCell\s+is undefined|keyword\s+pRefValue\s+is undefined/i,
    extract: () => ({}),
  },
  {
    code: 'RUNTIME_ADJUSTPHI_CLOSED_DOMAIN',
    tier: 1,
    regex: /Continuity error cannot be removed by adjusting the outflow/i,
    extract: () => ({}),
  },
  {
    code: 'RUNTIME_MESH_TOPOLOGY_ERROR',
    tier: 2,
    regex: /Failed \d+ mesh checks|Zero or negative cell volume|Illegal cell|cannot find surface/i,
    extract: () => ({}),
  },
]);

/**
 * Parse runtime OpenFOAM stderr/stdout into structured fault records.
 */
export function classifyRuntimeLog(logText = '') {
  const text = String(logText || '');
  const faults = [];
  for (const sig of RUNTIME_FAULT_SIGNATURES) {
    const m = sig.regex.exec(text);
    if (m) {
      faults.push({
        code: sig.code,
        tier: sig.tier,
        match: m[0].slice(0, 200),
        details: sig.extract ? sig.extract(m) : {},
      });
    }
  }
  if (!faults.some(f => f.code === 'RUNTIME_COURANT_BLOWUP')) {
    let peakCo = -1;
    let peakMatch = '';
    const coRe = /Courant Number[^\n]*?\bmax:\s*([-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?|nan|inf)/gi;
    let cm;
    while ((cm = coRe.exec(text)) !== null) {
      const v = Number(cm[1]);
      if (!Number.isFinite(v) || v > peakCo) {
        peakCo = Number.isFinite(v) ? v : Infinity;
        peakMatch = cm[0];
      }
    }
    if (peakCo > 5.0) {
      faults.push({
        code: 'RUNTIME_COURANT_BLOWUP',
        tier: 1,
        match: peakMatch.slice(0, 200),
        details: { maxCoObserved: peakCo },
      });
    }
  }
  return faults;
}

function defaultBcForPatch(patchType, fieldName) {
  if (['empty', 'wedge', 'symmetry', 'symmetryPlane'].includes(patchType)) {
    return `        type            ${patchType};`;
  }
  if (patchType === 'wall') {
    if (fieldName === 'U') return '        type            noSlip;';
    if (fieldName === 'k') return '        type            kqRWallFunction;\n        value           uniform 0.01;';
    if (fieldName === 'epsilon') return '        type            epsilonWallFunction;\n        value           uniform 0.1;';
    if (fieldName === 'omega') return '        type            omegaWallFunction;\n        value           uniform 10;';
    if (fieldName === 'nut') return '        type            nutkWallFunction;\n        value           uniform 0;';
    if (fieldName === 'nuTilda' || fieldName === 'v2' || fieldName === 'f') {
      return '        type            fixedValue;\n        value           uniform 0;';
    }
    return '        type            zeroGradient;';
  }
  return '        type            zeroGradient;';
}

function synthesizeMissingField(fieldName, patches, { pressureKind = 'kinematic' } = {}) {
  const isVec = fieldName === 'U' || fieldName.startsWith('U.');
  const base = fieldName.includes('.') ? fieldName.split('.')[0] : fieldName;
  const dim = (base === 'p' || base === 'p_rgh')
    ? (pressureKind === 'dynamic' ? CANONICAL_DIMENSIONS.p_dynamic : CANONICAL_DIMENSIONS.p_kinematic)
    : (CANONICAL_DIMENSIONS[base] || '[0 0 0 0 0 0 0]');
  const defaultVal = isVec
    ? '(0 0 0)'
    : (base === 'T' ? '300' : (base === 'k' ? '0.01' : (base === 'epsilon' ? '0.1' : (base === 'omega' ? '10' : (base === 'nuTilda' ? '1e-4' : '0')))));

  const patchLines = (patches.length ? patches : [{ name: '".*"', type: 'patch' }]).map(p => [
    `    ${p.name}`,
    '    {',
    defaultBcForPatch(p.type, base),
    '    }',
  ].join('\n'));

  return [
    'FoamFile',
    '{',
    '    format      ascii;',
    `    class       ${isVec ? 'volVectorField' : 'volScalarField'};`,
    '    location    "0";',
    `    object      ${fieldName};`,
    '}',
    `dimensions      ${dim};`,
    `internalField   uniform ${defaultVal};`,
    'boundaryField',
    '{',
    ...patchLines,
    '}',
    '',
  ].join('\n');
}

function upsertControlDictEntry(cdText, key, value) {
  const re = new RegExp(`(^|\\n)(\\s*${key}\\s+)([^;]+)(;)`, 'm');
  if (re.test(cdText)) return cdText.replace(re, `$1$2${value}$4`);
  const funcIdx = cdText.search(/\n\s*functions\s*\{/);
  const insertion = `\n${key.padEnd(16)}${value};\n`;
  if (funcIdx >= 0) return cdText.slice(0, funcIdx) + insertion + cdText.slice(funcIdx);
  return cdText.trimEnd() + insertion;
}

function insertPatchIntoBoundaryField(fieldText, patchName, patchType, fieldName) {
  const bfIdx = fieldText.search(/\bboundaryField\s*\{/);
  if (bfIdx < 0) return fieldText;
  const openIdx = fieldText.indexOf('{', bfIdx);
  let depth = 0;
  let closeIdx = -1;
  for (let i = openIdx; i < fieldText.length; i++) {
    if (fieldText[i] === '{') depth++;
    else if (fieldText[i] === '}') {
      depth--;
      if (depth === 0) { closeIdx = i; break; }
    }
  }
  if (closeIdx < 0) return fieldText;
  const block = `\n    ${patchName}\n    {\n${defaultBcForPatch(patchType, fieldName)}\n    }\n`;
  return fieldText.slice(0, closeIdx) + block + fieldText.slice(closeIdx);
}

function fixPatchTypeInField(fieldText, patchName, expectedType) {
  const re = new RegExp(`(${patchName}\\s*\\{[^{}]*?\\btype\\s+)([A-Za-z0-9_.:-]+)(\\s*;)`, 'm');
  if (re.test(fieldText)) return fieldText.replace(re, `$1${expectedType}$3`);
  return fieldText;
}

function injectFvSolutionSolver(solText, entryName) {
  const sIdx = solText.search(/\bsolvers\s*\{/);
  if (sIdx < 0) return solText;
  const openIdx = solText.indexOf('{', sIdx);
  const block = entryName.endsWith('Final')
    ? `\n    "${entryName}"\n    {\n        solver          GAMG;\n        smoother        GaussSeidel;\n        tolerance       1e-6;\n        relTol          0;\n    }\n`
    : `\n    "${entryName}"\n    {\n        solver          smoothSolver;\n        smoother        symGaussSeidel;\n        tolerance       1e-6;\n        relTol          0.01;\n    }\n`;
  return solText.slice(0, openIdx + 1) + block + solText.slice(openIdx + 1);
}

function injectDivScheme(schText, divTerm) {
  const dIdx = schText.search(/\bdivSchemes\s*\{/);
  if (dIdx < 0) return schText;
  const openIdx = schText.indexOf('{', dIdx);
  const line = `\n    ${divTerm}    bounded Gauss upwind;\n`;
  return schText.slice(0, openIdx + 1) + line + schText.slice(openIdx + 1);
}

/**
 * Tier-1 Deterministic Symbolic Repair Engine + Tier-2 Compressed Root-Cause Packet.
 *
 * @param {Object} params
 * @param {Record<string, string>} params.files - Case dictionary map (will not be mutated in place)
 * @param {string} [params.logText] - Optional runtime stdout/stderr log
 * @param {string} [params.dialect='auto'] - Target OpenFOAM dialect
 * @param {string[]} [params.requiredQoIs=[]] - Required QoI functionObject names
 * @param {number} [params.attempt=1] - Repair attempt index (controls progressive stabilization ladder)
 */
export function repairCaseSymbolic({
  files,
  logText = '',
  dialect = 'auto',
  requiredQoIs = [],
  attempt = 1,
} = {}) {
  const next = { ...files };
  const beforeGraph = verifyCaseGraph(next, { dialect, requiredQoIs, strictDialect: dialect !== 'auto', strictPhysics: true });
  const runtimeFaults = classifyRuntimeLog(logText);
  const actions = [];
  const unresolved = [];

  const pressureKind = beforeGraph.detectedSolver && ['simpleFoam', 'pimpleFoam', 'pisoFoam', 'icoFoam', 'incompressibleFluid'].includes(beforeGraph.detectedSolver)
    ? 'kinematic'
    : 'dynamic';

  // Pass 1: Fix static case-graph errors deterministically (0 tokens)
  for (const err of beforeGraph.errors) {
    if (err.code === 'MISSING_FIELD_FILE' && err.field) {
      if (next[`0/${err.field}.orig`]) {
        next[`0/${err.field}`] = next[`0/${err.field}.orig`];
        actions.push({ tier: 1, code: err.code, file: `0/${err.field}`, summary: `Materialized 0/${err.field} from template 0/${err.field}.orig` });
      } else {
        next[`0/${err.field}`] = synthesizeMissingField(err.field, beforeGraph.patches, { pressureKind });
        actions.push({ tier: 1, code: err.code, file: `0/${err.field}`, summary: `Synthesized missing field 0/${err.field} matching ${beforeGraph.patches.length} mesh patches` });
      }
    } else if (err.code === 'ZERO_TURBULENCE_SEED' && err.field && next[`0/${err.field}`]) {
      let nuSeed = '4e-05';
      const ppTxt = stripFoamComments(next['constant/physicalProperties'] || next['constant/transportProperties'] || '');
      const nuM = ppTxt.match(/(?:^|[\s;{])nu\s+(?:nu\s+)?(?:\[[^\]]*\]\s+)?([-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?[\d]+)?)(?:\s*\[[^\]]*\])?\s*;/m);
      if (nuM && Number.isFinite(Number(nuM[1])) && Number(nuM[1]) > 0) {
        // Spalart & Allmaras (1992) recommendation: freestream/initial nuTilda = 3*nu .. 5*nu
        nuSeed = Number((4.0 * Number(nuM[1])).toPrecision(3)).toString();
      }
      const seedMap = { k: '0.00375', epsilon: '0.01', omega: '2.0', nuTilda: nuSeed };
      const seed = seedMap[err.field] || '1e-04';
      let fTxt = next[`0/${err.field}`].replace(/internalField\s+uniform\s+0(?:\.0+)?\s*;/, `internalField   uniform ${seed};`);
      if (err.field === 'k') {
        fTxt = fTxt.replace(/type\s+fixedValue\s*;\s*value\s+uniform\s+0(?:\.0+)?\s*;/g, `type            kqRWallFunction;\n        value           uniform ${seed};`);
      }
      next[`0/${err.field}`] = fTxt;
      actions.push({ tier: 1, code: err.code, file: `0/${err.field}`, summary: `Seeded non-zero initial ${err.field}=${seed} to prevent degenerate zero turbulence production` });
    } else if (err.code === 'SA_WALL_NUTILDA_NOT_DIRICHLET' && err.patch && next['0/nuTilda']) {
      const esc = err.patch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const re = new RegExp(`("?${esc}"?\\s*\\{)[^{}]*\\}`, 'm');
      next['0/nuTilda'] = next['0/nuTilda'].replace(re, `$1\n        type            fixedValue;\n        value           uniform 0;\n    }`);
      actions.push({ tier: 1, code: err.code, file: '0/nuTilda', summary: `Imposed Dirichlet nuTilda = 0 on no-slip wall '${err.patch}' (Spalart-Allmaras wall condition)` });
    } else if (err.code === 'NUT_WALL_FUNCTION_MISMATCH' && next['0/nut']) {
      next['0/nut'] = next['0/nut'].replace(/\bnutkWallFunction\b/g, 'nutUSpaldingWallFunction');
      actions.push({ tier: 1, code: err.code, file: '0/nut', summary: `Replaced k-dependent nutkWallFunction with nutUSpaldingWallFunction for non-k turbulence model '${err.turbulenceModel}'` });
    } else if (err.code === 'LES_MISSING_DELTA' && err.file && next[err.file]) {
      let mt = next[err.file];
      if (/\bLES\s*\{/.test(mt)) {
        mt = mt.replace(/(\bLES\s*\{)/, '$1\n    delta           cubeRootVol;\n    cubeRootVolCoeffs { deltaCoeff 1; }');
      } else {
        mt = `${mt.trimEnd()}\ndelta           cubeRootVol;\ncubeRootVolCoeffs { deltaCoeff 1; }\n`;
      }
      next[err.file] = mt;
      actions.push({ tier: 1, code: err.code, file: err.file, summary: 'Injected required LES filter width delta cubeRootVol' });
    } else if (err.code === 'LES_FIRST_ORDER_UPWIND_MOMENTUM' && next['system/fvSchemes']) {
      next['system/fvSchemes'] = next['system/fvSchemes'].replace(
        /(\bdiv\(phi,U\)\s+)(?:bounded\s+)?Gauss\s+upwind\s*;/,
        '$1Gauss LUST grad(U);'
      );
      actions.push({ tier: 1, code: err.code, file: 'system/fvSchemes', summary: 'Upgraded LES momentum convection div(phi,U) from dissipative Gauss upwind to second-order Gauss LUST grad(U)' });
    } else if (err.code === 'MISSING_WALLDIST_METHOD' && next['system/fvSchemes']) {
      if (!/\bwallDist\s*\{/.test(next['system/fvSchemes'])) {
        next['system/fvSchemes'] = `${next['system/fvSchemes'].trimEnd()}\n\nwallDist\n{\n    method          meshWave;\n}\n`;
        actions.push({ tier: 1, code: err.code, file: 'system/fvSchemes', summary: 'Injected wallDist { method meshWave; } into system/fvSchemes' });
      }
    } else if (err.code === 'STEADY_TRANSIENT_SCHEME_MISMATCH' && next['system/fvSchemes']) {
      next['system/fvSchemes'] = next['system/fvSchemes'].replace(
        /(ddtSchemes\s*\{[^}]*\bdefault\s+)[A-Za-z0-9_]+(\s*;)/,
        '$1steadyState$2'
      );
      actions.push({ tier: 1, code: err.code, file: 'system/fvSchemes', summary: 'Aligned ddtSchemes default to steadyState to match SIMPLE algorithm in fvSolution' });
    } else if (err.code === 'MISSING_PATCH_BC' && err.field && err.patch && next[`0/${err.field}`]) {
      next[`0/${err.field}`] = insertPatchIntoBoundaryField(next[`0/${err.field}`], err.patch, err.patchType || 'patch', err.field);
      actions.push({ tier: 1, code: err.code, file: `0/${err.field}`, summary: `Inserted missing BC for patch '${err.patch}' (${err.patchType})` });
    } else if (err.code === 'PATCH_TYPE_MISMATCH' && err.field && err.patch && err.expectedType && next[`0/${err.field}`]) {
      next[`0/${err.field}`] = fixPatchTypeInField(next[`0/${err.field}`], err.patch, err.expectedType);
      actions.push({ tier: 1, code: err.code, file: `0/${err.field}`, summary: `Aligned patch '${err.patch}' BC type to '${err.expectedType}'` });
    } else if ((err.code === 'WRONG_PRESSURE_DIMENSIONS' || err.code === 'WRONG_FIELD_DIMENSIONS') && err.field && err.expectedDimensions && next[`0/${err.field}`]) {
      next[`0/${err.field}`] = next[`0/${err.field}`].replace(/dimensions\s+\[[^\]]+\]\s*;/, `dimensions      ${err.expectedDimensions};`);
      actions.push({ tier: 1, code: err.code, file: `0/${err.field}`, summary: `Corrected dimensions to ${err.expectedDimensions}` });
    } else if (err.code === 'ILL_POSED_INCOMPRESSIBLE_INLET_PRESSURE' && err.inletPatch && err.outletPatch && next['0/p']) {
      let pTxt = next['0/p'];
      const inRe = new RegExp(`(\\b${err.inletPatch}\\s*\\{)[^{}]*(\\})`, 'm');
      const outRe = new RegExp(`(\\b${err.outletPatch}\\s*\\{)[^{}]*(\\})`, 'm');
      pTxt = pTxt.replace(inRe, '$1\n        type            zeroGradient;\n    $2');
      pTxt = pTxt.replace(outRe, '$1\n        type            fixedValue;\n        value           uniform 0;\n    $2');
      next['0/p'] = pTxt;
      actions.push({ tier: 1, code: err.code, file: '0/p', summary: `Set Neumann zeroGradient on velocity-inlet '${err.inletPatch}' and Dirichlet fixedValue 0 on velocity-outlet '${err.outletPatch}'` });
    } else if (err.code === 'WRITE_CONTROL_MISMATCH' && next['system/controlDict']) {
      next['system/controlDict'] = upsertControlDictEntry(next['system/controlDict'], 'writeControl', 'adjustableRunTime');
      actions.push({ tier: 1, code: err.code, file: 'system/controlDict', summary: 'Set writeControl adjustableRunTime for adjustTimeStep on' });
    } else if (err.code === 'VOF_CAPILLARY_VIOLATION' && err.capillaryDtLimit && next['system/controlDict']) {
      const safeDt = Number((0.75 * err.capillaryDtLimit).toPrecision(4));
      let cd = upsertControlDictEntry(next['system/controlDict'], 'maxDeltaT', String(safeDt));
      // Also clamp initial deltaT if larger
      const dtM = stripFoamComments(cd).match(/(?:^|[\s;{])deltaT\s+([-+0-9.eE]+)\s*;/m);
      if (!dtM || Number(dtM[1]) > safeDt) {
        cd = upsertControlDictEntry(cd, 'deltaT', String(safeDt));
      }
      next['system/controlDict'] = cd;
      actions.push({ tier: 1, code: err.code, file: 'system/controlDict', summary: `Clamped deltaT and maxDeltaT to ${safeDt} s (0.75 * Brackbill dt_cap)` });
    } else if (err.code === 'DIALECT_LEGACY_SOLVER' && next['system/controlDict']) {
      const legacyToV13 = {
        simpleFoam: 'incompressibleFluid',
        pimpleFoam: 'incompressibleFluid',
        pisoFoam: 'incompressibleFluid',
        icoFoam: 'incompressibleFluid',
        rhoSimpleFoam: 'fluid',
        rhoPimpleFoam: 'fluid',
        sonicFoam: 'fluid',
        buoyantSimpleFoam: 'fluid',
        buoyantPimpleFoam: 'fluid',
        rhoCentralFoam: 'shockFluid',
        interFoam: 'incompressibleVoF',
        interIsoFoam: 'incompressibleVoF',
        compressibleInterFoam: 'compressibleVoF',
        reactingFoam: 'multicomponentFluid',
        twoPhaseEulerFoam: 'multiphaseEuler',
        multiphaseEulerFoam: 'multiphaseEuler',
      };
      const mod = legacyToV13[err.application];
      if (mod) {
        let cd = upsertControlDictEntry(next['system/controlDict'], 'application', 'foamRun');
        cd = upsertControlDictEntry(cd, 'solver', mod);
        next['system/controlDict'] = cd;
        actions.push({ tier: 1, code: err.code, file: 'system/controlDict', summary: `Translated legacy application ${err.application} -> foamRun + solver ${mod}` });
      } else {
        unresolved.push({ source: 'static_graph', ...err });
      }
    } else if (err.code === 'FOAMRUN_MISSING_SOLVER' && next['system/controlDict']) {
      const inferredMod = next['0/alpha.water'] ? 'incompressibleVoF' : (next['0/T'] ? 'fluid' : 'incompressibleFluid');
      next['system/controlDict'] = upsertControlDictEntry(next['system/controlDict'], 'solver', inferredMod);
      actions.push({ tier: 1, code: err.code, file: 'system/controlDict', summary: `Injected inferred foamRun solver module '${inferredMod}'` });
    } else if (err.code === 'DIALECT_SNAPPY_TRISURFACE' && next['system/snappyHexMeshDict']) {
      next['system/snappyHexMeshDict'] = next['system/snappyHexMeshDict'].replace(/\btriSurfaceMesh\b/g, 'triSurface');
      actions.push({ tier: 1, code: err.code, file: 'system/snappyHexMeshDict', summary: 'Converted legacy triSurfaceMesh -> Foundation v13 triSurface' });
    } else if (err.code === 'DIALECT_TURBULENCE_FILE') {
      if (beforeGraph.dialect === 'foundation-v13' && next['constant/turbulenceProperties']) {
        const translated = next['constant/turbulenceProperties']
          .replace(/object\s+turbulenceProperties\s*;/, 'object      momentumTransport;')
          .replace(/\bRASModel\b/g, 'model')
          .replace(/\bLESModel\b/g, 'model');
        next['constant/momentumTransport'] = translated;
        delete next['constant/turbulenceProperties'];
        actions.push({ tier: 1, code: err.code, file: 'constant/momentumTransport', summary: 'Translated ESI turbulenceProperties to Foundation v13 momentumTransport' });
      } else if (beforeGraph.dialect === 'esi-v2306' && next['constant/momentumTransport']) {
        const translated = next['constant/momentumTransport']
          .replace(/object\s+momentumTransport\s*;/, 'object      turbulenceProperties;')
          .replace(/\bmodel\s+([A-Za-z0-9_]+)\s*;/, 'RASModel        $1;');
        next['constant/turbulenceProperties'] = translated;
        delete next['constant/momentumTransport'];
        actions.push({ tier: 1, code: err.code, file: 'constant/turbulenceProperties', summary: 'Translated Foundation momentumTransport to ESI v2306 turbulenceProperties' });
      }
    } else if (err.code === 'MISSING_QOI_FUNCTION_OBJECT' && err.qoi && next['system/controlDict']) {
      const fnBlock = err.qoi === 'yPlus'
        ? '\n    yPlus { type yPlus; libs (fieldFunctionObjects); writeControl writeTime; }\n'
        : `\n    ${err.qoi} { type fieldAverage; libs (fieldFunctionObjects); writeControl writeTime; fields (U p); }\n`;
      if (/\bfunctions\s*\{/.test(next['system/controlDict'])) {
        next['system/controlDict'] = next['system/controlDict'].replace(/\bfunctions\s*\{/, `functions\n{${fnBlock}`);
      } else {
        next['system/controlDict'] = `${next['system/controlDict'].trimEnd()}\nfunctions\n{${fnBlock}}\n`;
      }
      actions.push({ tier: 1, code: err.code, file: 'system/controlDict', summary: `Injected missing QoI functionObject '${err.qoi}'` });
    } else {
      unresolved.push({ source: 'static_graph', ...err });
    }
  }

  // Pass 1b: Static safety warnings that are deterministically auto-fixable
  for (const w of beforeGraph.warnings) {
    if (w.code === 'POST_END_SIGABRT_RISK' && next['system/controlDict']) {
      if (!/libs\s*\([^)]*libfieldFunctionObjects\.so/.test(next['system/controlDict'])) {
        next['system/controlDict'] = next['system/controlDict'].replace(
          /(application\s+[^;]+;)/,
          'libs            ("libfieldFunctionObjects.so");\n$1'
        );
        actions.push({ tier: 1, code: w.code, file: 'system/controlDict', summary: 'Preloaded libfieldFunctionObjects.so to prevent ESI v2306 post-End SIGABRT' });
      }
    } else if (w.code === 'GAS_LIQUID_CLOSURE_WARNING' && next['constant/phaseProperties']) {
      let pp = next['constant/phaseProperties'];
      const phM = stripFoamComments(pp).match(/\bphases\s*\(\s*([A-Za-z0-9_.-]+)\s+([A-Za-z0-9_.-]+)/);
      const dispPhase = phM ? phM[1] : 'air';
      const contPhase = phM ? phM[2] : 'water';
      const pairKey = `(${dispPhase} in ${contPhase})`;
      if (/lift\s*\(\s*\)\s*;/.test(pp)) {
        pp = pp.replace(/lift\s*\(\s*\)\s*;/, `lift ( ${pairKey} { type constantCoefficient; Cl 0.5; } );`);
        actions.push({ tier: 1, code: 'GAS_LIQUID_INJECT_LIFT', file: 'constant/phaseProperties', summary: `Injected constantCoefficient lift closure (Cl=0.5) for ${pairKey}` });
      }
      if (/virtualMass\s*\(\s*\)\s*;/.test(pp)) {
        pp = pp.replace(/virtualMass\s*\(\s*\)\s*;/, `virtualMass ( ${pairKey} { type constantCoefficient; Cvm 0.5; } );`);
        actions.push({ tier: 1, code: 'GAS_LIQUID_INJECT_VM', file: 'constant/phaseProperties', summary: `Injected constantCoefficient virtualMass closure (Cvm=0.5) for ${pairKey}` });
      }
      next['constant/phaseProperties'] = pp;
    } else if (w.code === 'MISSING_PFINAL_SOLVER' && next['system/fvSolution']) {
      const pTarget = next['0/p_rgh'] ? 'p_rghFinal' : 'pFinal';
      next['system/fvSolution'] = injectFvSolutionSolver(next['system/fvSolution'], pTarget);
      actions.push({ tier: 1, code: w.code, file: 'system/fvSolution', summary: `Injected ${pTarget} solver entry` });
    }
  }

  // Pass 2: Fix runtime log faults deterministically
  for (const rf of runtimeFaults) {
    if (rf.code === 'RUNTIME_MISSING_FIELD' && rf.details.field && !next[`0/${rf.details.field}`]) {
      next[`0/${rf.details.field}`] = synthesizeMissingField(rf.details.field, beforeGraph.patches, { pressureKind });
      actions.push({ tier: 1, code: rf.code, file: `0/${rf.details.field}`, summary: `Synthesized runtime-missing field 0/${rf.details.field}` });
    } else if (rf.code === 'RUNTIME_MISSING_SOLVER_ENTRY' && rf.details.solverEntry && next['system/fvSolution']) {
      next['system/fvSolution'] = injectFvSolutionSolver(next['system/fvSolution'], rf.details.solverEntry);
      actions.push({ tier: 1, code: rf.code, file: 'system/fvSolution', summary: `Added missing fvSolution solver '${rf.details.solverEntry}'` });
    } else if (rf.code === 'RUNTIME_MISSING_DIV_SCHEME' && rf.details.divTerm && next['system/fvSchemes']) {
      next['system/fvSchemes'] = injectDivScheme(next['system/fvSchemes'], rf.details.divTerm);
      actions.push({ tier: 1, code: rf.code, file: 'system/fvSchemes', summary: `Added bounded upwind scheme for ${rf.details.divTerm}` });
    } else if (rf.code === 'RUNTIME_MISSING_WALLDIST' && next['system/fvSchemes']) {
      if (!/\bwallDist\s*\{/.test(next['system/fvSchemes'])) {
        next['system/fvSchemes'] = `${next['system/fvSchemes'].trimEnd()}\n\nwallDist\n{\n    method          meshWave;\n}\n`;
        actions.push({ tier: 1, code: rf.code, file: 'system/fvSchemes', summary: 'Injected required wallDist { method meshWave; } into system/fvSchemes' });
      }
    } else if (rf.code === 'RUNTIME_LES_MISSING_DELTA') {
      const tFile = next['constant/momentumTransport'] ? 'constant/momentumTransport' : (next['constant/turbulenceProperties'] ? 'constant/turbulenceProperties' : null);
      if (tFile && !/\bdelta\s+[A-Za-z0-9_]+\s*;/.test(next[tFile])) {
        next[tFile] = /\bLES\s*\{/.test(next[tFile])
          ? next[tFile].replace(/(\bLES\s*\{)/, '$1\n    delta           cubeRootVol;\n    cubeRootVolCoeffs { deltaCoeff 1; }')
          : `${next[tFile].trimEnd()}\ndelta           cubeRootVol;\ncubeRootVolCoeffs { deltaCoeff 1; }\n`;
        actions.push({ tier: 1, code: rf.code, file: tFile, summary: 'Injected required LES filter width delta cubeRootVol' });
      }
    } else if (rf.code === 'RUNTIME_MISSING_TURB_MODEL_KEY' && next['constant/momentumTransport']) {
      next['constant/momentumTransport'] = next['constant/momentumTransport']
        .replace(/\bRASModel\b/g, 'model')
        .replace(/\bLESModel\b/g, 'model');
      actions.push({ tier: 1, code: rf.code, file: 'constant/momentumTransport', summary: 'Translated RASModel/LESModel -> model for OpenFOAM Foundation v13' });
    } else if (rf.code === 'RUNTIME_LEGACY_SOLVER_V13' && rf.details.legacySolver && next['system/controlDict']) {
      const legacyToV13 = {
        simpleFoam: 'incompressibleFluid',
        pimpleFoam: 'incompressibleFluid',
        pisoFoam: 'incompressibleFluid',
        icoFoam: 'incompressibleFluid',
        rhoSimpleFoam: 'fluid',
        rhoPimpleFoam: 'fluid',
        sonicFoam: 'fluid',
        rhoCentralFoam: 'shockFluid',
        interFoam: 'incompressibleVoF',
        interIsoFoam: 'incompressibleVoF',
        compressibleInterFoam: 'compressibleVoF',
        reactingFoam: 'multicomponentFluid',
        twoPhaseEulerFoam: 'multiphaseEuler',
        multiphaseEulerFoam: 'multiphaseEuler',
      };
      const mod = legacyToV13[rf.details.legacySolver];
      if (mod) {
        let cd = upsertControlDictEntry(next['system/controlDict'], 'application', 'foamRun');
        cd = upsertControlDictEntry(cd, 'solver', mod);
        next['system/controlDict'] = cd;
        actions.push({ tier: 1, code: rf.code, file: 'system/controlDict', summary: `Migrated legacy ${rf.details.legacySolver} -> foamRun -solver ${mod}` });
      }
    } else if (rf.code === 'RUNTIME_ADJUSTPHI_CLOSED_DOMAIN') {
      if (next['system/decomposeParDict'] && !/\bpreservePatches\b/.test(next['system/decomposeParDict'])) {
        next['system/decomposeParDict'] = `${next['system/decomposeParDict'].trimEnd()}\nconstraints\n{\n    preserveAMI\n    {\n        type            preservePatches;\n        patches         (".*AMI.*" ".*cyclic.*");\n    }\n}\n`;
      }
      actions.push({ tier: 1, code: rf.code, file: 'system/decomposeParDict', summary: 'Added preservePatches constraint for closed-domain cyclicAMI adjustPhi conservation (+ serial fallback eligible)' });
    } else if (rf.code === 'RUNTIME_MISSING_RELAXATION_OR_P_REF' && next['system/fvSolution']) {
      next['system/fvSolution'] = next['system/fvSolution'].replace(
        /((?:SIMPLE|PIMPLE|PISO)\s*\{)/,
        '$1\n    pRefCell        0;\n    pRefValue       0;'
      );
      actions.push({ tier: 1, code: rf.code, file: 'system/fvSolution', summary: 'Added pRefCell 0; pRefValue 0; to pressure-velocity algorithm block' });
    } else if (rf.code === 'RUNTIME_POST_END_SIGABRT' && next['system/controlDict']) {
      if (!/libs\s*\([^)]*libfieldFunctionObjects\.so/.test(next['system/controlDict'])) {
        next['system/controlDict'] = next['system/controlDict'].replace(
          /(application\s+[^;]+;)/,
          'libs            ("libfieldFunctionObjects.so");\n$1'
        );
        actions.push({ tier: 1, code: rf.code, file: 'system/controlDict', summary: 'Preloaded libfieldFunctionObjects.so after observing post-End SIGABRT' });
      }
    } else if ((rf.code === 'RUNTIME_COURANT_BLOWUP' || rf.code === 'RUNTIME_FPE_DIVERGENCE') && next['system/controlDict']) {
      // Progressive stabilization ladder based on attempt index
      const dtM = stripFoamComments(next['system/controlDict']).match(/(?:^|[\s;{])deltaT\s+([-+0-9.eE]+)\s*;/m);
      const curDt = dtM ? Number(dtM[1]) : 1e-3;
      const factor = attempt >= 2 ? 0.25 : 0.5;
      const newDt = Number((curDt * factor).toPrecision(3));
      let cd = upsertControlDictEntry(next['system/controlDict'], 'deltaT', String(newDt));
      cd = upsertControlDictEntry(cd, 'maxCo', attempt >= 2 ? '0.3' : '0.5');
      next['system/controlDict'] = cd;
      actions.push({ tier: 1, code: rf.code, file: 'system/controlDict', summary: `Stabilization ladder (attempt ${attempt}): reduced deltaT ${curDt} -> ${newDt}, maxCo -> ${attempt >= 2 ? 0.3 : 0.5}` });
      if (attempt >= 2 && next['system/fvSchemes']) {
        next['system/fvSchemes'] = next['system/fvSchemes'].replace(
          /(div\([^,]+,U\)\s+)(?:bounded\s+)?Gauss\s+[^;]+;/g,
          '$1bounded Gauss upwind;'
        );
        actions.push({ tier: 1, code: 'STABILIZE_UPWIND_WARMSTART', file: 'system/fvSchemes', summary: 'Switched momentum convection to bounded Gauss upwind for warm-start stabilization' });
      }
      if (next['system/fvSolution']) {
        next['system/fvSolution'] = next['system/fvSolution'].replace(
          /(nNonOrthogonalCorrectors\s+)\d+(\s*;)/g,
          `$1${attempt >= 2 ? 3 : 2}$2`
        );
      }
    } else if (rf.tier === 2) {
      unresolved.push({ source: 'runtime_log', ...rf });
    }
  }

  const afterGraph = verifyCaseGraph(next, { dialect, requiredQoIs, strictDialect: dialect !== 'auto', strictPhysics: true });
  const tier1Resolved = actions.length > 0 && afterGraph.ok && unresolved.length === 0;

  // Compact Tier-2 Root-Cause Packet (<500 tokens) only when Tier-1 cannot fully resolve
  const tier2Packet = tier1Resolved ? null : {
    schema: 'cfdriver.repair_packet.v2',
    dialect: afterGraph.dialect,
    solver: afterGraph.detectedSolver,
    turbulenceModel: afterGraph.turbulence.model,
    attempt,
    remainingStaticErrors: afterGraph.errors.slice(0, 8),
    unresolvedRuntimeFaults: unresolved.slice(0, 6),
    appliedTier1Actions: actions,
    guidance: 'Edit only the offending PhysIR/dictionary fields listed in remainingStaticErrors or unresolvedRuntimeFaults; do not rewrite unaffected dictionaries.',
  };

  return {
    tier: tier1Resolved ? 1 : 2,
    resolvedByTier1: tier1Resolved,
    llmTokensUsed: 0,
    actions,
    beforeErrorCount: beforeGraph.errors.length,
    afterErrorCount: afterGraph.errors.length,
    beforeGraph,
    afterGraph,
    runtimeFaults,
    tier2Packet,
    files: next,
    digestBefore: sha256(JSON.stringify(Object.keys(files).sort().map(k => [k, files[k]]))),
    digestAfter: sha256(JSON.stringify(Object.keys(next).sort().map(k => [k, next[k]]))),
  };
}

/**
 * Tier-1 Numerical Convergence Auto-Repair (`repairNumericalConvergence`, 0 LLM tokens).
 * Triggered ONLY when execution succeeded (`End` reached, `rc=0`), yet post-run numerical audit
 * detects tail initial/final residuals or cumulative continuity errors exceeding scientific bounds
 * (e.g., `maxInitialResidualTailP95 > 1e-3` or `continuityCumulativeFinal > 1e-3`).
 */
export function repairNumericalConvergence({ files, audit, attempt = 1 } = {}) {
  const next = { ...files };
  const actions = [];
  const ls = audit?.numerical?.logSummary || {};
  const initHigh = Number.isFinite(ls.maxInitialResidualTailP95) && ls.maxInitialResidualTailP95 > 1e-3;
  const finalHigh = Number.isFinite(ls.maxFinalResidualTailP95) && ls.maxFinalResidualTailP95 > 1e-4;
  const contHigh = Number.isFinite(ls.continuityCumulativeFinal) && ls.continuityCumulativeFinal > 1e-3;
  const coHigh = (Number.isFinite(ls.courantPeak) && ls.courantPeak > 2.0) || (Number.isFinite(ls.courantTailP95) && ls.courantTailP95 > 1.0);
  if (!initHigh && !finalHigh && !contHigh && !coHigh) {
    return { needed: false, actions, files: next };
  }

  // 1) Tighten fvSolution linear tolerances & outer/inner correctors
  if (next['system/fvSolution']) {
    let sol = next['system/fvSolution'];
    let changed = false;
    // Tighten loose tolerances (1e-4 / 1e-5 / 1e-6 -> 1e-7)
    const tightened = sol.replace(/(\btolerance\s+)(1e-0?[3-6]|0\.0{2,5}1)(\s*;)/gi, '$11e-07$3');
    if (tightened !== sol) { sol = tightened; changed = true; }
    // Ensure PIMPLE uses at least 2 outer correctors when continuity or initial residual is elevated
    if (/\bPIMPLE\s*\{/.test(sol)) {
      if (/\bnOuterCorrectors\s+1\s*;/.test(sol)) {
        sol = sol.replace(/\bnOuterCorrectors\s+1\s*;/, 'nOuterCorrectors 3;');
        changed = true;
      } else if (!/\bnOuterCorrectors\b/.test(sol)) {
        sol = sol.replace(/(\bPIMPLE\s*\{)/, '$1\n    nOuterCorrectors 2;');
        changed = true;
      }
      if (/\bnCorrectors\s+1\s*;/.test(sol)) {
        sol = sol.replace(/\bnCorrectors\s+1\s*;/, 'nCorrectors     2;');
        changed = true;
      }
    }
    if (changed) {
      next['system/fvSolution'] = sol;
      actions.push({
        tier: 1,
        code: 'NUMERICAL_TIGHTEN_FVSOLUTION',
        file: 'system/fvSolution',
        summary: `Tightened linear tolerances/correctors (initResP95=${ls.maxInitialResidualTailP95}, contCum=${ls.continuityCumulativeFinal})`,
      });
    }
  }

  // 2) Steady SIMPLE plateau extension vs transient adaptive Courant refinement
  if (next['system/controlDict']) {
    const cleanCd = stripFoamComments(next['system/controlDict']);
    const isSteady = /\bdefault\s+steadyState\s*;/.test(stripFoamComments(next['system/fvSchemes'] || ''));
    if (isSteady && initHigh) {
      const endM = cleanCd.match(/(?:^|[\s;{])endTime\s+([-+0-9.eE]+)\s*;/m);
      const wiM = cleanCd.match(/(?:^|[\s;{])writeInterval\s+([-+0-9.eE]+)\s*;/m);
      if (endM && Number(endM[1]) > 0) {
        const curEnd = Number(endM[1]);
        const wi = wiM && Number(wiM[1]) > 0 ? Number(wiM[1]) : 0;
        let newEnd = Math.ceil(curEnd * 1.5);
        if (wi >= 1 && Number.isInteger(wi)) {
          newEnd = Math.ceil(newEnd / wi) * wi;
        }
        let cd = upsertControlDictEntry(next['system/controlDict'], 'endTime', String(newEnd));
        next['system/controlDict'] = cd;
        actions.push({
          tier: 1,
          code: 'NUMERICAL_EXTEND_STEADY_ITERATIONS',
          file: 'system/controlDict',
          summary: `Extended steady-state endTime ${curEnd} -> ${newEnd} to reach outer SIMPLE residual & QoI plateau`,
        });
      }
    } else if (!isSteady) {
      let cd = next['system/controlDict'];
      const hasAdjust = /(?:^|[\s;{])adjustTimeStep\s+(on|yes|true)\s*;/m.test(cleanCd);
      const coM = cleanCd.match(/(?:^|[\s;{])maxCo\s+([-+0-9.eE]+)\s*;/m);
      const dtM = cleanCd.match(/(?:^|[\s;{])deltaT\s+([-+0-9.eE]+)\s*;/m);
      if (hasAdjust && coM && Number(coM[1]) > 0.08) {
        const capCo = coHigh ? 0.5 : 1.0;
        const newCo = Number(Math.min(capCo, Math.max(0.05, Number(coM[1]) * 0.5)).toPrecision(3));
        cd = upsertControlDictEntry(cd, 'maxCo', String(newCo));
        if (coHigh && dtM && Number(dtM[1]) > 1e-4) {
          const safeSeedDt = Number(Math.min(1e-4, Number(dtM[1]) * 0.25).toPrecision(3));
          cd = upsertControlDictEntry(cd, 'deltaT', String(safeSeedDt));
        }
        next['system/controlDict'] = cd;
        actions.push({
          tier: 1,
          code: 'NUMERICAL_HALVE_MAXCO',
          file: 'system/controlDict',
          summary: `Reduced maxCo ${coM[1]} -> ${newCo} to bring CFL / tail residual / continuity within numerical bounds`,
        });
      }
      // Strictly preserve user-prescribed fixed transient deltaT (!hasAdjust) on completed runs so wave/instability phase is never distorted.
    }
  }

  return { needed: actions.length > 0, actions, files: next };
}
