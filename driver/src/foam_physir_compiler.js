// foam_physir_compiler.js
// CFDriver 2.0: Physics-Typed OpenFOAM Intermediate Representation (PhysIR),
// Deterministic Physics Pre-Compiler, Cross-File Static Graph & Dimension Verifier,
// and Multi-Dialect Backend Code Emitter (Foundation v13, Foundation v10, ESI v2306+).
//
// Directly bridges the executability-acceptability gap (ExtFoamBench TAR) by making
// cross-file consistency, physical dimensions, turbulence/multiphase closures, wall-y+
// boundary matching, and QoI functionObject instrumentation verified by construction.

import fs from 'node:fs/promises';
import path from 'node:path';
import {
  classifyFluidizationRegime,
  computeCapillaryLimit,
  estimateBlockMeshDx,
  checkVofCapillary,
  checkTwoFluidGasLiquid,
} from './foam_multiphase_gate.js';

export const PHYSIR_SCHEMA_VERSION = 'cfdriver.physir.v2';
const finite = Number.isFinite;

// OpenFOAM 7-entry physical dimensions [kg m s K mol A cd]
export const CANONICAL_DIMENSIONS = Object.freeze({
  U: '[0 1 -1 0 0 0 0]',
  p_kinematic: '[0 2 -2 0 0 0 0]',
  p_dynamic: '[1 -1 -2 0 0 0 0]',
  T: '[0 0 0 1 0 0 0]',
  k: '[0 2 -2 0 0 0 0]',
  epsilon: '[0 2 -3 0 0 0 0]',
  omega: '[0 0 -1 0 0 0 0]',
  nut: '[0 2 -1 0 0 0 0]',
  nuTilda: '[0 2 -1 0 0 0 0]',
  v2: '[0 2 -2 0 0 0 0]',
  f: '[0 0 -1 0 0 0 0]',
  q: '[0 1 -1 0 0 0 0]',
  zeta: '[0 0 -1 0 0 0 0]',
  alphat_incomp: '[0 2 -1 0 0 0 0]',
  alphat_comp: '[1 -1 -1 0 0 0 0]',
  alpha: '[0 0 0 0 0 0 0]',
  Theta: '[0 2 -2 0 0 0 0]',
  h: '[0 1 0 0 0 0 0]',
  h0: '[0 1 0 0 0 0 0]',
});

// Required 0/* fields per turbulence model across general CFD & ExtFoamBench/FoamBench
export const TURBULENCE_REQUIRED_FIELDS = Object.freeze({
  laminar: [],
  kEpsilon: ['k', 'epsilon', 'nut'],
  RNGkEpsilon: ['k', 'epsilon', 'nut'],
  realizableKE: ['k', 'epsilon', 'nut'],
  LaunderSharmaKE: ['k', 'epsilon', 'nut'],
  LamBremhorstKE: ['k', 'epsilon', 'nut'],
  LienCubicKE: ['k', 'epsilon', 'nut'],
  kOmega: ['k', 'omega', 'nut'],
  kOmegaSST: ['k', 'omega', 'nut'],
  kOmegaSSTLM: ['k', 'omega', 'nut'],
  kOmegaSSTDES: ['k', 'omega', 'nut'],
  kOmegaSSTDDES: ['k', 'omega', 'nut'],
  SpalartAllmaras: ['nuTilda', 'nut'],
  SpalartAllmarasDES: ['nuTilda', 'nut'],
  SpalartAllmarasDDES: ['nuTilda', 'nut'],
  SpalartAllmarasIDDES: ['nuTilda', 'nut'],
  v2f: ['k', 'epsilon', 'v2', 'f', 'nut'],
  qZeta: ['k', 'epsilon', 'q', 'zeta', 'nut'],
  Smagorinsky: ['nut'],
  WALE: ['nut'],
  kEqn: ['k', 'nut'],
  dynamicKEqn: ['k', 'nut'],
  dynamicLagrangian: ['nut'],
  DeardorffDiffStress: ['nut'],
});

// Solver taxonomy covering Foundation v10, Foundation v13 (foamRun -solver ...), and ESI v2306+
export const SOLVER_PROFILES = Object.freeze({
  // Incompressible single-phase
  incompressibleFluid: { pressureKind: 'kinematic', thermal: false, multiphase: 'none', transient: 'auto' },
  simpleFoam: { pressureKind: 'kinematic', thermal: false, multiphase: 'none', transient: false, algorithm: 'SIMPLE' },
  pimpleFoam: { pressureKind: 'kinematic', thermal: false, multiphase: 'none', transient: true, algorithm: 'PIMPLE' },
  pisoFoam: { pressureKind: 'kinematic', thermal: false, multiphase: 'none', transient: true, algorithm: 'PISO' },
  icoFoam: { pressureKind: 'kinematic', thermal: false, multiphase: 'none', transient: true, algorithm: 'PISO' },
  potentialFoam: { pressureKind: 'kinematic', thermal: false, multiphase: 'none', transient: false, algorithm: 'none' },
  shallowWaterFoam: { pressureKind: 'shallow', thermal: false, multiphase: 'none', transient: true, algorithm: 'none' },
  // Compressible & thermal & reacting
  fluid: { pressureKind: 'dynamic', thermal: true, multiphase: 'none', transient: 'auto' },
  shockFluid: { pressureKind: 'dynamic', thermal: true, multiphase: 'none', transient: true, algorithm: 'none' },
  rhoCentralFoam: { pressureKind: 'dynamic', thermal: true, multiphase: 'none', transient: true, algorithm: 'none' },
  sonicFoam: { pressureKind: 'dynamic', thermal: true, multiphase: 'none', transient: true, algorithm: 'PIMPLE' },
  rhoSimpleFoam: { pressureKind: 'dynamic', thermal: true, multiphase: 'none', transient: false, algorithm: 'SIMPLE' },
  rhoPimpleFoam: { pressureKind: 'dynamic', thermal: true, multiphase: 'none', transient: true, algorithm: 'PIMPLE' },
  buoyantSimpleFoam: { pressureKind: 'dynamic', thermal: true, multiphase: 'none', transient: false, algorithm: 'SIMPLE' },
  buoyantPimpleFoam: { pressureKind: 'dynamic', thermal: true, multiphase: 'none', transient: true, algorithm: 'PIMPLE' },
  buoyantBoussinesqSimpleFoam: { pressureKind: 'kinematic', thermal: true, multiphase: 'none', transient: false, algorithm: 'SIMPLE' },
  buoyantBoussinesqPimpleFoam: { pressureKind: 'kinematic', thermal: true, multiphase: 'none', transient: true, algorithm: 'PIMPLE' },
  reactingFoam: { pressureKind: 'dynamic', thermal: true, multiphase: 'none', transient: true, algorithm: 'PIMPLE' },
  multicomponentFluid: { pressureKind: 'dynamic', thermal: true, multiphase: 'none', transient: true, algorithm: 'PIMPLE' },
  // Multiphase VOF & Euler-Euler (Chemical Reactors & Free-Surface)
  incompressibleVoF: { pressureKind: 'dynamic', thermal: false, multiphase: 'vof', transient: true, algorithm: 'PIMPLE' },
  interFoam: { pressureKind: 'dynamic', thermal: false, multiphase: 'vof', transient: true, algorithm: 'PIMPLE' },
  interIsoFoam: { pressureKind: 'dynamic', thermal: false, multiphase: 'vof', transient: true, algorithm: 'PIMPLE' },
  compressibleVoF: { pressureKind: 'dynamic', thermal: true, multiphase: 'vof', transient: true, algorithm: 'PIMPLE' },
  compressibleInterFoam: { pressureKind: 'dynamic', thermal: true, multiphase: 'vof', transient: true, algorithm: 'PIMPLE' },
  multiphaseEuler: { pressureKind: 'dynamic', thermal: false, multiphase: 'euler_euler', transient: true, algorithm: 'PIMPLE' },
  twoPhaseEulerFoam: { pressureKind: 'dynamic', thermal: false, multiphase: 'euler_euler', transient: true, algorithm: 'PIMPLE' },
  reactingTwoPhaseEulerFoam: { pressureKind: 'dynamic', thermal: true, multiphase: 'euler_euler', transient: true, algorithm: 'PIMPLE' },
  multiphaseEulerFoam: { pressureKind: 'dynamic', thermal: false, multiphase: 'euler_euler', transient: true, algorithm: 'PIMPLE' },
});

export const DIALECT_TABLE = Object.freeze({
  'foundation-v13': Object.freeze({
    turbulenceFile: 'constant/momentumTransport',
    transportFile: 'constant/physicalProperties',
    usesFoamRun: true,
    solverMap: Object.freeze({
      incompressible_steady: { application: 'foamRun', solver: 'incompressibleFluid', algorithm: 'SIMPLE' },
      incompressible_transient: { application: 'foamRun', solver: 'incompressibleFluid', algorithm: 'PIMPLE' },
      compressible_steady: { application: 'foamRun', solver: 'fluid', algorithm: 'SIMPLE' },
      compressible_transient: { application: 'foamRun', solver: 'fluid', algorithm: 'PIMPLE' },
      shock_compressible: { application: 'foamRun', solver: 'shockFluid', algorithm: 'none' },
      vof_incompressible: { application: 'foamRun', solver: 'incompressibleVoF', algorithm: 'PIMPLE' },
      vof_compressible: { application: 'foamRun', solver: 'compressibleVoF', algorithm: 'PIMPLE' },
      euler_gas_solid: { application: 'foamRun', solver: 'multiphaseEuler', algorithm: 'PIMPLE' },
      euler_gas_liquid: { application: 'foamRun', solver: 'multiphaseEuler', algorithm: 'PIMPLE' },
    }),
  }),
  'foundation-v10': Object.freeze({
    turbulenceFile: 'constant/momentumTransport',
    transportFile: 'constant/physicalProperties',
    usesFoamRun: false,
    solverMap: Object.freeze({
      incompressible_steady: { application: 'simpleFoam', solver: null, algorithm: 'SIMPLE' },
      incompressible_transient: { application: 'pimpleFoam', solver: null, algorithm: 'PIMPLE' },
      compressible_steady: { application: 'rhoSimpleFoam', solver: null, algorithm: 'SIMPLE' },
      compressible_transient: { application: 'rhoPimpleFoam', solver: null, algorithm: 'PIMPLE' },
      shock_compressible: { application: 'rhoCentralFoam', solver: null, algorithm: 'none' },
      vof_incompressible: { application: 'interFoam', solver: null, algorithm: 'PIMPLE' },
      vof_compressible: { application: 'compressibleInterFoam', solver: null, algorithm: 'PIMPLE' },
      euler_gas_solid: { application: 'multiphaseEulerFoam', solver: null, algorithm: 'PIMPLE' },
      euler_gas_liquid: { application: 'multiphaseEulerFoam', solver: null, algorithm: 'PIMPLE' },
    }),
  }),
  'esi-v2306': Object.freeze({
    turbulenceFile: 'constant/turbulenceProperties',
    transportFile: 'constant/transportProperties',
    usesFoamRun: false,
    solverMap: Object.freeze({
      incompressible_steady: { application: 'simpleFoam', solver: null, algorithm: 'SIMPLE' },
      incompressible_transient: { application: 'pimpleFoam', solver: null, algorithm: 'PIMPLE' },
      compressible_steady: { application: 'rhoSimpleFoam', solver: null, algorithm: 'SIMPLE' },
      compressible_transient: { application: 'rhoPimpleFoam', solver: null, algorithm: 'PIMPLE' },
      shock_compressible: { application: 'rhoCentralFoam', solver: null, algorithm: 'none' },
      vof_incompressible: { application: 'interFoam', solver: null, algorithm: 'PIMPLE' },
      vof_compressible: { application: 'compressibleInterFoam', solver: null, algorithm: 'PIMPLE' },
      euler_gas_solid: { application: 'twoPhaseEulerFoam', solver: null, algorithm: 'PIMPLE' },
      euler_gas_liquid: { application: 'twoPhaseEulerFoam', solver: null, algorithm: 'PIMPLE' },
    }),
  }),
});

export function stripFoamComments(text) {
  return String(text || '')
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/\/\/[^\n]*/g, ' ');
}

function readWord(text, key) {
  const clean = stripFoamComments(text);
  const m = clean.match(new RegExp(`(?:^|[\\s;{])${key}\\s+([A-Za-z0-9_.:-]+)\\s*;`, 'm'));
  return m ? m[1] : null;
}

function readScalar(text, key) {
  const clean = stripFoamComments(text);
  const m = clean.match(
    new RegExp(`(?:^|[\\s;{])${key}\\s+(?:${key}\\s+)?(?:\\[[^\\]]*\\]\\s+)?([-+]?(?:\\d+\\.?\\d*|\\.\\d+)(?:[eE][-+]?\\d+)?)(?:\\s*\\[[^\\]]*\\])?\\s*;`, 'm')
  );
  if (!m) return null;
  const v = Number(m[1]);
  return finite(v) ? v : null;
}

function readDimensions(text) {
  const clean = stripFoamComments(text);
  const m = clean.match(/dimensions\s+\[\s*([^\]]+)\s*\]\s*;/);
  if (!m) return null;
  const nums = m[1].trim().split(/\s+/).map(Number);
  if (nums.length !== 7 || nums.some(x => !finite(x))) return null;
  return `[${nums.join(' ')}]`;
}

// Parse patch names and geometric types from constant/polyMesh/boundary or system/blockMeshDict
export function parseMeshPatches(files) {
  const boundaryText = files['constant/polyMesh/boundary'];
  if (boundaryText) {
    const clean = stripFoamComments(boundaryText);
    const listMatch = /\d+\s*\(([\s\S]*)\)/.exec(clean);
    const body = listMatch ? listMatch[1] : clean;
    const patches = [];
    const patchRe = /([A-Za-z0-9_.:-]+)\s*\{([^{}]*)\}/g;
    for (const m of body.matchAll(patchRe)) {
      const name = m[1];
      if (['FoamFile', 'boundaryField'].includes(name)) continue;
      const type = readWord(m[2], 'type') || 'patch';
      const nFaces = readScalar(m[2], 'nFaces');
      patches.push({ name, type, nFaces, source: 'polyMesh/boundary' });
    }
    if (patches.length) return patches;
  }

  const bmText = files['system/blockMeshDict'];
  if (bmText) {
    const clean = stripFoamComments(bmText);
    const bIdx = clean.search(/\bboundary\s*\(/);
    if (bIdx >= 0) {
      const openIdx = clean.indexOf('(', bIdx);
      let depth = 0;
      let endIdx = -1;
      for (let i = openIdx; i < clean.length; i++) {
        if (clean[i] === '(') depth++;
        else if (clean[i] === ')') {
          depth--;
          if (depth === 0) { endIdx = i; break; }
        }
      }
      const body = endIdx > openIdx ? clean.slice(openIdx + 1, endIdx) : '';
      const patches = [];
      let i = 0;
      while (i < body.length) {
        const sub = body.slice(i);
        const m = /^\s*([A-Za-z0-9_.:-]+)\s*\{/.exec(sub);
        if (!m) { i++; continue; }
        const name = m[1];
        const braceStart = i + m[0].length - 1;
        let bDepth = 0;
        let braceEnd = -1;
        for (let j = braceStart; j < body.length; j++) {
          if (body[j] === '{') bDepth++;
          else if (body[j] === '}') {
            bDepth--;
            if (bDepth === 0) { braceEnd = j; break; }
          }
        }
        if (braceEnd < 0) break;
        const inner = body.slice(braceStart + 1, braceEnd);
        const type = readWord(inner, 'type') || 'patch';
        patches.push({ name, type, nFaces: null, source: 'blockMeshDict' });
        i = braceEnd + 1;
      }
      if (patches.length) return patches;
    }
  }
  return [];
}

// Extract top-level patch entries inside `boundaryField { ... }` of a 0/<field> file
export function parseBoundaryField(fieldText) {
  const clean = stripFoamComments(fieldText);
  const bfMatch = /\bboundaryField\s*\{/.exec(clean);
  if (!bfMatch) return { found: false, hasInclude: false, entries: [] };
  const start = bfMatch.index + bfMatch[0].length - 1;
  let depth = 0;
  let end = -1;
  for (let i = start; i < clean.length; i++) {
    if (clean[i] === '{') depth++;
    else if (clean[i] === '}') {
      depth--;
      if (depth === 0) { end = i; break; }
    }
  }
  if (end < 0) return { found: false, hasInclude: false, entries: [] };
  const body = clean.slice(start + 1, end);
  const hasInclude = /#include(?:Etc|IfPresent)?\b/.test(body);
  const entries = [];
  let idx = 0;
  while (idx < body.length) {
    const rest = body.slice(idx);
    const m = /^\s*(?:"([^"]+)"|([A-Za-z0-9_.*:?^$[\]()|/-]+))\s*\{/.exec(rest);
    if (!m) { idx++; continue; }
    const pattern = m[1] || m[2];
    const isRegex = Boolean(m[1]) || /[*?|[\]()^$]/.test(pattern);
    const bStart = idx + m[0].length - 1;
    let d = 0;
    let bEnd = -1;
    for (let j = bStart; j < body.length; j++) {
      if (body[j] === '{') d++;
      else if (body[j] === '}') {
        d--;
        if (d === 0) { bEnd = j; break; }
      }
    }
    if (bEnd < 0) break;
    const inner = body.slice(bStart + 1, bEnd);
    const type = readWord(inner, 'type');
    entries.push({ pattern, isRegex, type, raw: inner });
    idx = bEnd + 1;
  }
  return { found: true, hasInclude, entries };
}

function matchBoundaryEntry(patch, entries) {
  const patchName = typeof patch === 'string' ? patch : patch.name;
  const patchType = typeof patch === 'string' ? null : patch.type;
  const patchGroups = (typeof patch === 'object' && Array.isArray(patch.groups)) ? patch.groups : [];
  for (const e of entries) {
    if (!e.isRegex && e.pattern === patchName) return e;
  }
  for (const e of entries) {
    if (e.isRegex) {
      try {
        const re = new RegExp(`^(?:${e.pattern})$`);
        if (re.test(patchName)) return e;
      } catch {
        // Ignore non-JS regex dialects safely
      }
    }
  }
  // OpenFOAM implicit patch-group matching: patches of type `wall` belong to group `wall`,
  // and explicit `inGroups` entries also match boundaryField keys.
  const implicitGroups = new Set([...patchGroups, ...(patchType ? [patchType] : [])]);
  for (const e of entries) {
    if (!e.isRegex && implicitGroups.has(e.pattern)) return e;
  }
  return null;
}

/**
 * Deterministic Physics Pre-Compiler:
 * Computes Reynolds, Mach, y+ first-layer thickness, wall treatment regime, turbulent inlet
 * quantities (k, epsilon, omega, nuTilda), VOF capillary dt limit, KTGF Geldart/u_mf, and MRF omega.
 */
export function compilePhysicsPriors(ir = {}) {
  const U = finite(ir.U_ref) ? Math.abs(ir.U_ref) : null;
  const L = finite(ir.L_ref) ? ir.L_ref : null;
  const nu = finite(ir.nu) ? ir.nu : (finite(ir.mu) && finite(ir.rho) ? ir.mu / ir.rho : null);
  const rho = finite(ir.rho) ? ir.rho : null;
  const T = finite(ir.T_ref) ? ir.T_ref : null;
  const gamma = finite(ir.gamma) ? ir.gamma : 1.4;
  const R = finite(ir.R_gas) ? ir.R_gas : 287.05;
  const out = {};

  if (U !== null && L !== null && nu !== null && nu > 0) {
    const Re = (U * L) / nu;
    out.Re = Number(Re.toPrecision(5));
    // Flat-plate / channel skin friction Schlichting correlation
    const Cf = Re > 1e4 ? Math.pow(2 * Math.log10(Re) - 0.65, -2.3) : 1.328 / Math.sqrt(Math.max(1, Re));
    const uTau = U * Math.sqrt(0.5 * Cf);
    const yPlusTarget = finite(ir.yPlusTarget) ? ir.yPlusTarget : 1.0;
    // Cell-centered FVM (OpenFOAM): wall-to-cell-centroid distance y_P = 0.5 * deltaY_1 -> deltaY_1 = 2 * y+ * nu / u_tau
    const firstLayerHeightM = uTau > 0 ? (2.0 * yPlusTarget * nu) / uTau : null;
    out.Cf = Number(Cf.toPrecision(4));
    out.uTau = Number(uTau.toPrecision(4));
    out.yPlusTarget = yPlusTarget;
    out.firstLayerHeightM = firstLayerHeightM !== null ? Number(firstLayerHeightM.toPrecision(4)) : null;
    out.wallTreatment = yPlusTarget <= 5
      ? 'low_re_resolved'
      : (yPlusTarget >= 30 ? 'wall_function' : 'buffer_layer_warning');

    // Turbulent inlet estimates
    const I = finite(ir.turbulenceIntensity) ? ir.turbulenceIntensity : Math.min(0.10, Math.max(0.01, 0.16 * Math.pow(Math.max(100, Re), -0.125)));
    const lt = finite(ir.turbulenceLengthScale) ? ir.turbulenceLengthScale : 0.07 * L;
    const Cmu = 0.09;
    const k = 1.5 * (U * I) ** 2;
    const epsilon = (Math.pow(Cmu, 0.75) * Math.pow(k, 1.5)) / Math.max(1e-9, lt);
    const omega = Math.sqrt(k) / (Math.pow(Cmu, 0.25) * Math.max(1e-9, lt));
    const nuTilda = Math.sqrt(1.5) * U * I * lt;
    out.turbulenceIntensity = Number(I.toPrecision(4));
    out.turbulenceLengthScale = Number(lt.toPrecision(4));
    out.kInlet = Number(k.toPrecision(4));
    out.epsilonInlet = Number(epsilon.toPrecision(4));
    out.omegaInlet = Number(omega.toPrecision(4));
    out.nuTildaInlet = Number(nuTilda.toPrecision(4));
  }

  if (U !== null && T !== null && T > 0) {
    const a = Math.sqrt(gamma * R * T);
    out.speedOfSound = Number(a.toPrecision(5));
    out.Mach = Number((U / a).toPrecision(4));
    out.compressibleRecommended = out.Mach >= 0.3;
  }

  if (finite(ir.sigma) && finite(ir.rho1) && finite(ir.rho2) && finite(ir.dxMin)) {
    const dtCap = computeCapillaryLimit({
      rho1: ir.rho1, rho2: ir.rho2, sigma: ir.sigma, dx: ir.dxMin, safetyFactor: 1.0,
    });
    if (dtCap !== null) {
      out.capillaryDtLimitS = Number(dtCap.toPrecision(4));
      out.recommendedMaxDeltaTS = Number((0.75 * dtCap).toPrecision(4));
    }
  }

  if (finite(ir.dp) && finite(ir.rhoS)) {
    const reg = classifyFluidizationRegime({
      dp: ir.dp,
      rhoS: ir.rhoS,
      rhoG: finite(ir.rhoG) ? ir.rhoG : (rho ?? 1.18),
      muG: finite(ir.muG) ? ir.muG : 1.7894e-5,
    });
    if (reg) out.fluidization = reg;
  }

  if (finite(ir.rpm)) {
    const omegaRadS = (2 * Math.PI * ir.rpm) / 60;
    out.mrfOmegaRadS = Number(omegaRadS.toPrecision(5));
    if (finite(ir.impellerDiameter)) {
      out.tipSpeedM_s = Number((omegaRadS * 0.5 * ir.impellerDiameter).toPrecision(4));
    }
  }

  return out;
}

/**
 * Load an OpenFOAM case directory into an in-memory normalized file map for static graph verification.
 */
export async function loadCaseFilesMap(caseDir) {
  const files = {};
  const subdirs = ['0', '0.orig', 'constant', 'constant/polyMesh', 'system'];
  for (const sub of subdirs) {
    const fullDir = path.join(caseDir, sub);
    let entries;
    try { entries = await fs.readdir(fullDir, { withFileTypes: true }); } catch { continue; }
    for (const e of entries) {
      if (!e.isFile()) continue;
      // Skip large binary polyMesh arrays except boundary
      if (sub === 'constant/polyMesh' && e.name !== 'boundary') continue;
      const rel = `${sub}/${e.name}`;
      try {
        const st = await fs.stat(path.join(fullDir, e.name));
        if (st.size > 4 * 1024 * 1024) continue;
        files[rel] = await fs.readFile(path.join(fullDir, e.name), 'utf8');
      } catch {
        // ignore unreadable files
      }
    }
  }
  try {
    const metaPath = path.join(caseDir, '.cfdriver_origin_meta.json');
    files['.cfdriver_origin_meta.json'] = await fs.readFile(metaPath, 'utf8');
  } catch {}
  return files;
}

function detectTurbulenceInfo(files) {
  const mt = files['constant/momentumTransport'];
  const tp = files['constant/turbulenceProperties'];
  const raw = mt || tp || '';
  const sourceFile = mt ? 'constant/momentumTransport' : (tp ? 'constant/turbulenceProperties' : null);
  if (!raw) return { sourceFile: null, simulationType: null, model: null, dormantModel: null };
  const clean = stripFoamComments(raw);
  const simulationType = readWord(clean, 'simulationType');
  const subModel = readWord(clean, 'model') || readWord(clean, 'RASModel') || readWord(clean, 'LESModel');
  if (simulationType === 'laminar') {
    return { sourceFile, simulationType: 'laminar', model: 'laminar', dormantModel: subModel || null };
  }
  return { sourceFile, simulationType, model: subModel, dormantModel: null };
}

function inferDialect(files, requestedDialect = 'auto') {
  if (requestedDialect && requestedDialect !== 'auto') return requestedDialect;
  const cd = files['system/controlDict'] || '';
  const app = readWord(cd, 'application');
  const slv = readWord(cd, 'solver');
  if (app === 'foamRun' || slv) return 'foundation-v13';
  if (files['constant/momentumTransport'] || files['constant/physicalProperties'] ||
      Object.keys(files).some(k => k.startsWith('constant/physicalProperties.'))) {
    return 'foundation-v10';
  }
  return 'esi-v2306';
}

/**
 * CFDriver 2.0 Cross-File Static Graph Verifier (`verifyCaseGraph`).
 * Checks 7 orthogonal invariants across the entire OpenFOAM case graph in milliseconds:
 *   1) Required core dictionaries & OpenFOAM version dialect consistency;
 *   2) Solver <-> Algorithm (SIMPLE/PISO/PIMPLE) <-> Time-control alignment;
 *   3) Turbulence/Multiphase model <-> Required 0/* field completeness;
 *   4) Mesh patch <-> 0/* boundaryField type & coverage graph;
 *   5) Physical dimensions [kg m s K mol A cd] closure (kinematic vs dynamic pressure, etc.);
 *   6) fvSchemes/fvSolution completeness & multiphase physics gates (VOF capillary, gas-liquid closures);
 *   7) Declared QoI functionObject instrumentation & ESI v2306 post-End SIGABRT preload guard.
 */
export function verifyCaseGraph(files, {
  dialect = 'auto',
  requiredQoIs = [],
  strictDialect = false,
  strictPhysics = true,
} = {}) {
  const errors = [];
  const warnings = [];
  const addErr = (code, file, detail, extra = {}) =>
    errors.push({ code, file, detail, autoFixable: Boolean(extra.autoFixable), ...extra });
  const addWarn = (code, file, detail, extra = {}) =>
    warnings.push({ code, file, detail, ...extra });

  const resolvedDialect = inferDialect(files, dialect);
  const dialectSpec = DIALECT_TABLE[resolvedDialect] || DIALECT_TABLE['esi-v2306'];

  // 1) Core dictionaries presence
  for (const req of ['system/controlDict', 'system/fvSchemes', 'system/fvSolution']) {
    if (!files[req]) {
      addErr('MISSING_CORE_DICT', req, `Missing required OpenFOAM dictionary ${req}`, { autoFixable: false });
    }
  }

  const cd = files['system/controlDict'] || '';
  const fvSchemes = files['system/fvSchemes'] || '';
  const fvSolution = files['system/fvSolution'] || '';
  const application = readWord(cd, 'application');
  const foamRunSolver = readWord(cd, 'solver');
  const effectiveSolver = foamRunSolver || application || null;
  const solverProfile = effectiveSolver ? (SOLVER_PROFILES[effectiveSolver] || null) : null;

  if (application === 'foamRun' && !foamRunSolver) {
    addErr('FOAMRUN_MISSING_SOLVER', 'system/controlDict', 'application is foamRun but no `solver <module>;` entry is declared.', { autoFixable: true });
  }
  if (strictDialect && resolvedDialect === 'foundation-v13' && application && application !== 'foamRun') {
    addErr('DIALECT_LEGACY_SOLVER', 'system/controlDict', `OpenFOAM Foundation v13 expects application foamRun + solver module, found legacy application ${application}.`, { autoFixable: true, application });
  }
  if (strictDialect && resolvedDialect === 'foundation-v13' && files['constant/turbulenceProperties'] && !files['constant/momentumTransport']) {
    addErr('DIALECT_TURBULENCE_FILE', 'constant/turbulenceProperties', 'OpenFOAM Foundation v13 requires constant/momentumTransport instead of constant/turbulenceProperties.', { autoFixable: true });
  }
  if (resolvedDialect === 'foundation-v13' && files['system/snappyHexMeshDict'] && /\btriSurfaceMesh\b/.test(stripFoamComments(files['system/snappyHexMeshDict']))) {
    addErr('DIALECT_SNAPPY_TRISURFACE', 'system/snappyHexMeshDict', 'OpenFOAM Foundation v13 uses `type triSurface; file "...";` in constant/geometry/ instead of legacy `type triSurfaceMesh;`.', { autoFixable: true });
  }
  if (strictDialect && resolvedDialect === 'esi-v2306' && files['constant/momentumTransport'] && !files['constant/turbulenceProperties']) {
    addErr('DIALECT_TURBULENCE_FILE', 'constant/momentumTransport', 'OpenFOAM ESI v2306 requires constant/turbulenceProperties instead of constant/momentumTransport.', { autoFixable: true });
  }

  // 2) Time-control & algorithm contract
  const adjustTimeStep = /(?:^|[\s;{])adjustTimeStep\s+(on|yes|true)\s*;/m.test(stripFoamComments(cd));
  const writeControl = readWord(cd, 'writeControl');
  const endTime = readScalar(cd, 'endTime');
  const startTime = readScalar(cd, 'startTime') ?? 0;
  const deltaT = readScalar(cd, 'deltaT');
  const writeInterval = readScalar(cd, 'writeInterval');
  if (!adjustTimeStep && finite(endTime) && finite(deltaT) && deltaT > 0 && (endTime - startTime) / deltaT > 5_000_000) {
    addErr('STEP_COUNT_EXPLOSION', 'system/controlDict', `Fixed-step horizon (${endTime - startTime}) / deltaT (${deltaT}) = ${((endTime - startTime) / deltaT).toExponential(2)} steps (> 5e6), which will hang execution; verify endTime/deltaT units or enable adjustTimeStep.`, { autoFixable: false });
  }
  if (adjustTimeStep && writeControl && !/^adjustable(RunTime)?$/i.test(writeControl)) {
    addErr('WRITE_CONTROL_MISMATCH', 'system/controlDict', `adjustTimeStep is on, but writeControl=${writeControl} (must be adjustableRunTime so endTime writes cleanly).`, { autoFixable: true });
  }
  if (writeControl && /runtime/i.test(writeControl) && finite(endTime) && finite(writeInterval) && writeInterval > 0) {
    const k = (endTime - startTime) / writeInterval;
    if (Math.abs(k - Math.round(k)) > 1e-5) {
      addWarn('WRITE_INTERVAL_UNALIGNED', 'system/controlDict', `(endTime - startTime)=${endTime - startTime} is not an integer multiple of writeInterval=${writeInterval}.`);
    }
  }

  const cleanSol = stripFoamComments(fvSolution);
  const cleanSchTop = stripFoamComments(fvSchemes);
  const foundAlgs = ['SIMPLE', 'PISO', 'PIMPLE'].filter(a => new RegExp(`(?:^|\\s)${a}\\s*\\{`, 'm').test(cleanSol));
  if (solverProfile?.algorithm && solverProfile.algorithm !== 'none' && foundAlgs.length && !foundAlgs.includes(solverProfile.algorithm)) {
    addErr('ALGORITHM_MISMATCH', 'system/fvSolution', `Solver ${effectiveSolver} expects ${solverProfile.algorithm} block in fvSolution, found [${foundAlgs.join(', ')}].`, { autoFixable: true, expected: solverProfile.algorithm });
  }
  const ddtBlock = (cleanSchTop.match(/\bddtSchemes\s*\{([^}]*)\}/) || [])[1] || '';
  const isDdtSteady = /\bdefault\s+steadyState\s*;/.test(ddtBlock);
  const isDdtTransient = /\bdefault\s+(Euler|backward|CrankNicolson|localEuler)\b/.test(ddtBlock);
  if (isDdtSteady && foundAlgs.length && !foundAlgs.includes('SIMPLE') && !/\bSIMPLE\b/.test(cleanSol) && !/\bPIMPLE\s*\{[^}]*\bnOuterCorrectors\s+1\b/.test(cleanSol)) {
    // Note: OpenFOAM-13 `fluid` steady tutorials sometimes use `PIMPLE { residualControl ... }` with steadyState ddt; flag as warning unless `deltaT=1` transient mismatch
    addWarn('STEADY_TRANSIENT_SCHEME_ADVISORY', 'system/fvSolution', 'ddtSchemes is steadyState while fvSolution has no SIMPLE block; verify steady convergence controls.');
  }
  if (isDdtTransient && foundAlgs.length === 1 && foundAlgs[0] === 'SIMPLE') {
    addErr('STEADY_TRANSIENT_SCHEME_MISMATCH', 'system/fvSchemes', 'fvSolution only defines steady-state SIMPLE, but ddtSchemes uses a transient time derivative instead of steadyState.', { autoFixable: true, expectedDdt: 'steadyState' });
  }

  // 3) Turbulence & Multiphase required 0/* fields
  const turb = detectTurbulenceInfo(files);
  const zeroFields = {};
  for (const [k, v] of Object.entries(files)) {
    const m = /^0\/([^/]+)$/.exec(k);
    if (m && !m[1].endsWith('.orig')) zeroFields[m[1]] = v;
  }

  if (turb.model && TURBULENCE_REQUIRED_FIELDS[turb.model]) {
    const reqFields = TURBULENCE_REQUIRED_FIELDS[turb.model];
    // For multiphase Euler-Euler, turbulence fields can be phase-suffixed (e.g., k.air, nut.water)
    const isEuler = solverProfile?.multiphase === 'euler_euler';
    for (const f of reqFields) {
      const present = Boolean(zeroFields[f]) || (isEuler && Object.keys(zeroFields).some(zf => zf.startsWith(`${f}.`)));
      if (!present) {
        addErr('MISSING_FIELD_FILE', `0/${f}`, `Turbulence model '${turb.model}' requires field 0/${f}, which is missing.`, { autoFixable: true, field: f, turbulenceModel: turb.model });
      } else if (['k', 'epsilon', 'omega', 'nuTilda'].includes(f) && zeroFields[f]) {
        const cleanF = stripFoamComments(zeroFields[f]);
        const intZero = /internalField\s+uniform\s+0(?:\.0+)?\s*;/.test(cleanF);
        // Parabolic maximum principle: if internalField is 0 AND no boundary supplies a positive scalar value,
        // k/epsilon/omega stay identically 0 for all t >= 0 (for nuTilda, emit advisory warning only to match OF tutorials).
        const allUniformVals = [...cleanF.matchAll(/\bvalue\s+uniform\s+([-+0-9.eE]+)\s*;/g)].map(m => Number(m[1]));
        const hasPositiveBoundarySeed = allUniformVals.some(v => Number.isFinite(v) && v > 0);
        if (intZero && !hasPositiveBoundarySeed) {
          if (f === 'nuTilda') {
            addWarn('ZERO_NUTILDA_ADVISORY', `0/${f}`, `SpalartAllmaras field 0/nuTilda has uniform 0 internalField and zero BCs (verify whether non-zero eddy viscosity seed is intended).`);
          } else {
            addErr('ZERO_TURBULENCE_SEED', `0/${f}`, `Active turbulence model '${turb.model}' has 'internalField uniform 0;' and zero/homogeneous BCs in 0/${f}, trapping turbulence identically at 0 for all t >= 0.`, {
              autoFixable: true, field: f, turbulenceModel: turb.model,
            });
          }
        }
      }
    }
    // 3c: Enforce compatible eddy-viscosity wall function when turbulence model does not transport k
    if (turb.model !== 'laminar' && !reqFields.includes('k') && zeroFields.nut && /\bnutkWallFunction\b/.test(stripFoamComments(zeroFields.nut))) {
      addErr('NUT_WALL_FUNCTION_MISMATCH', '0/nut', `Turbulence model '${turb.model}' does not transport k, so k-dependent nutkWallFunction is invalid on walls (use nutUSpaldingWallFunction).`, {
        autoFixable: true, turbulenceModel: turb.model,
      });
    }
    // 3c-2: Static LES filter-width delta & low-dissipation momentum convection check
    if (turb.simulationType === 'LES') {
      const mtClean = stripFoamComments(files[turb.sourceFile] || '');
      if (mtClean && !/\bdelta\s+[A-Za-z0-9_]+\s*;/.test(mtClean)) {
        addErr('LES_MISSING_DELTA', turb.sourceFile, `LES configuration '${turb.model}' is missing required filter width 'delta cubeRootVol;' entry.`, {
          autoFixable: true, turbulenceModel: turb.model,
        });
      }
      if (cleanSchTop && /\bdiv\(phi,U\)\s+(?:bounded\s+)?Gauss\s+upwind\s*;/.test(cleanSchTop)) {
        addErr('LES_FIRST_ORDER_UPWIND_MOMENTUM', 'system/fvSchemes', `LES model '${turb.model}' uses first-order 'Gauss upwind' for div(phi,U), whose numerical viscosity overwhelms subgrid-scale stresses; use 'Gauss LUST grad(U)' or 'Gauss linearUpwind grad(U)'.`, {
          autoFixable: true, turbulenceModel: turb.model,
        });
      }
    }
    // 3c-3: Static wallDist prerequisite for wall-distance-dependent closures (kOmegaSST, SpalartAllmaras, DES)
    if (/(?:kOmegaSST|SpalartAllmaras|DES|DDES|IDDES)/i.test(turb.model) && fvSchemes && !/\bwallDist\s*\{/.test(cleanSchTop)) {
      addErr('MISSING_WALLDIST_METHOD', 'system/fvSchemes', `Turbulence closure '${turb.model}' requires 'wallDist { method meshWave; }' in system/fvSchemes.`, {
        autoFixable: true, turbulenceModel: turb.model,
      });
    }
    // 3d) Spalart-Allmaras wall boundary well-posedness: the modified eddy viscosity must vanish on
    // no-slip walls (Spalart & Allmaras 1992, nuTilda_w = 0). A Neumann (zeroGradient) wall condition lets
    // nuTilda float at the wall, over-producing eddy viscosity and over-damping wall-driven shear layers.
    if (reqFields.includes('nuTilda') && zeroFields.nuTilda) {
      const wallPatches = parseMeshPatches(files).filter(p => p.type === 'wall').map(p => p.name);
      const ntClean = stripFoamComments(zeroFields.nuTilda);
      const bfIdx = ntClean.search(/\bboundaryField\s*\{/);
      if (bfIdx >= 0 && wallPatches.length) {
        for (const m of ntClean.slice(bfIdx).matchAll(/^\s*"?([A-Za-z0-9_.*-]+)"?\s*\{([^{}]*)\}/gm)) {
          const pName = m[1];
          if (pName === 'boundaryField') continue;
          const tM = m[2].match(/\btype\s+([A-Za-z0-9_.:-]+)\s*;/);
          const isWall = wallPatches.some(w => w === pName || (pName.includes('*') && new RegExp(`^${pName.replace(/[.]/g, '\\.').replace(/\*/g, '.*')}$`).test(w)));
          if (isWall && tM && ['zeroGradient', 'slip', 'inletOutlet'].includes(tM[1])) {
            addErr('SA_WALL_NUTILDA_NOT_DIRICHLET', '0/nuTilda', `Spalart-Allmaras requires nuTilda = 0 on no-slip wall '${pName}', but 0/nuTilda assigns '${tM[1]}'.`, {
              autoFixable: true, field: 'nuTilda', patch: pName, actualType: tM[1],
            });
          }
        }
      }
    }
  }

  if (solverProfile?.multiphase === 'vof') {
    const hasAlpha = Object.keys(zeroFields).some(k => k.startsWith('alpha.'));
    if (!hasAlpha) {
      addErr('MISSING_VOF_ALPHA', '0/alpha.*', `VOF solver ${effectiveSolver} requires an alpha.<phase> field in 0/.`, { autoFixable: true });
    }
    if (!zeroFields.p_rgh && !zeroFields.p) {
      addErr('MISSING_PRESSURE_FIELD', '0/p_rgh', `VOF solver ${effectiveSolver} requires 0/p_rgh.`, { autoFixable: true, field: 'p_rgh' });
    }
  } else if (solverProfile?.multiphase === 'euler_euler') {
    const hasAlpha = Object.keys(zeroFields).some(k => k.startsWith('alpha.'));
    const hasPhaseU = Object.keys(zeroFields).some(k => k.startsWith('U.'));
    if (!hasAlpha || !hasPhaseU) {
      addErr('MISSING_EULER_PHASE_FIELDS', '0/', `Euler-Euler solver ${effectiveSolver} requires phase-indexed alpha.<phase> and U.<phase> fields in 0/.`, { autoFixable: false });
    }
  } else if (solverProfile && solverProfile.pressureKind !== 'shallow') {
    if (!zeroFields.U) addErr('MISSING_FIELD_FILE', '0/U', 'Velocity field 0/U is missing.', { autoFixable: true, field: 'U' });
    if (!zeroFields.p && !zeroFields.p_rgh) addErr('MISSING_FIELD_FILE', '0/p', 'Pressure field 0/p (or 0/p_rgh) is missing.', { autoFixable: true, field: 'p' });
    if (solverProfile.thermal && !zeroFields.T && !zeroFields.e && !zeroFields.h) {
      addErr('MISSING_FIELD_FILE', '0/T', `Thermal/compressible solver ${effectiveSolver} requires temperature field 0/T.`, { autoFixable: true, field: 'T' });
    }
  }

  // 4) Patch <-> BoundaryField graph check
  const patches = parseMeshPatches(files);
  if (patches.length) {
    const geomLockedTypes = new Set(['empty', 'wedge', 'symmetry', 'symmetryPlane']);
    for (const [fName, fText] of Object.entries(zeroFields)) {
      const bf = parseBoundaryField(fText);
      if (!bf.found) {
        addErr('MISSING_BOUNDARY_FIELD', `0/${fName}`, `Field 0/${fName} has no boundaryField block.`, { autoFixable: false, field: fName });
        continue;
      }
      if (bf.hasInclude) continue; // Dynamic #includeEtc BCs cannot be rejected statically
      for (const patch of patches) {
        const entry = matchBoundaryEntry(patch, bf.entries);
        if (!entry) {
          addErr('MISSING_PATCH_BC', `0/${fName}`, `Patch '${patch.name}' (${patch.type}) is missing from 0/${fName} boundaryField.`, {
            autoFixable: true, field: fName, patch: patch.name, patchType: patch.type,
          });
          continue;
        }
        if (geomLockedTypes.has(patch.type) && entry.type && entry.type !== patch.type) {
          // OpenFOAM allows symmetryPlane <-> symmetry interchange in some legacy cases, otherwise strict
          const bothSym = patch.type.startsWith('symmetry') && entry.type.startsWith('symmetry');
          if (!bothSym) {
            addErr('PATCH_TYPE_MISMATCH', `0/${fName}`, `Patch '${patch.name}' has mesh type '${patch.type}' but 0/${fName} assigns BC type '${entry.type}'.`, {
              autoFixable: true, field: fName, patch: patch.name, expectedType: patch.type, actualType: entry.type,
            });
          }
        }
      }
    }
  }

  // 5) Physical dimensions check
  for (const [fName, fText] of Object.entries(zeroFields)) {
    const dim = readDimensions(fText);
    if (!dim) continue;
    const baseName = fName.includes('.') ? fName.split('.')[0] : fName;
    if (baseName === 'p' || baseName === 'p_rgh') {
      if (solverProfile?.pressureKind === 'kinematic' && dim !== CANONICAL_DIMENSIONS.p_kinematic) {
        addErr('WRONG_PRESSURE_DIMENSIONS', `0/${fName}`, `Incompressible solver ${effectiveSolver} requires kinematic pressure dimensions ${CANONICAL_DIMENSIONS.p_kinematic}, found ${dim}.`, {
          autoFixable: true, field: fName, expectedDimensions: CANONICAL_DIMENSIONS.p_kinematic, actualDimensions: dim,
        });
      } else if (solverProfile?.pressureKind === 'dynamic' && dim !== CANONICAL_DIMENSIONS.p_dynamic) {
        addErr('WRONG_PRESSURE_DIMENSIONS', `0/${fName}`, `Compressible/multiphase solver ${effectiveSolver} requires dynamic pressure dimensions ${CANONICAL_DIMENSIONS.p_dynamic}, found ${dim}.`, {
          autoFixable: true, field: fName, expectedDimensions: CANONICAL_DIMENSIONS.p_dynamic, actualDimensions: dim,
        });
      }
    } else if (['U', 'T', 'k', 'epsilon', 'omega', 'nut', 'nuTilda', 'v2', 'f', 'alpha', 'Theta'].includes(baseName)) {
      const expected = CANONICAL_DIMENSIONS[baseName];
      if (expected && dim !== expected) {
        addErr('WRONG_FIELD_DIMENSIONS', `0/${fName}`, `Field 0/${fName} has dimensions ${dim}, expected ${expected}.`, {
          autoFixable: true, field: fName, expectedDimensions: expected, actualDimensions: dim,
        });
      }
    }
  }

  // 5b) Incompressible Navier-Stokes Dirichlet/Neumann pressure-velocity boundary well-posedness
  if (solverProfile?.pressureKind === 'kinematic' && (!solverProfile?.multiphase || solverProfile.multiphase === 'none') && zeroFields.U && zeroFields.p) {
    const uClean = stripFoamComments(zeroFields.U);
    const pClean = stripFoamComments(zeroFields.p);
    const extractPatchTypesAndVals = raw => {
      const bfIdx = raw.search(/\bboundaryField\s*\{/);
      if (bfIdx < 0) return {};
      const sub = raw.slice(bfIdx);
      const map = {};
      for (const m of sub.matchAll(/^\s*([A-Za-z0-9_.*"-]+)\s*\{([^{}]*)\}/gm)) {
        const pName = m[1].replace(/"/g, '');
        if (pName === 'boundaryField') continue;
        const body = m[2];
        const tM = body.match(/\btype\s+([A-Za-z0-9_.:-]+)\s*;/);
        const vM = body.match(/\bvalue\s+uniform\s*\(\s*([-+0-9.eE]+)\s+([-+0-9.eE]+)\s+([-+0-9.eE]+)\s*\)/);
        const sp = vM ? Math.hypot(Number(vM[1]), Number(vM[2]), Number(vM[3])) : 0;
        if (tM) map[pName] = { type: tM[1], speed: sp };
      }
      return map;
    };
    const uMap = extractPatchTypesAndVals(uClean);
    const pMap = extractPatchTypesAndVals(pClean);
    const dirichletInlets = Object.keys(uMap).filter(k =>
      uMap[k].type === 'fixedValue' && uMap[k].speed > 1e-8 && /^(?:inlet|left|inflow)/i.test(k) && pMap[k]?.type === 'fixedValue'
    );
    const neumannOutlets = Object.keys(uMap).filter(k =>
      /^(?:zeroGradient|inletOutlet|pressureInletOutletVelocity)$/.test(uMap[k].type) && /^(?:outlet|right|outflow)/i.test(k) && pMap[k]?.type === 'zeroGradient'
    );
    if (dirichletInlets.length === 1 && neumannOutlets.length === 1) {
      addErr(
        'ILL_POSED_INCOMPRESSIBLE_INLET_PRESSURE',
        '0/p',
        `Ill-posed incompressible Navier-Stokes BCs: inlet patch '${dirichletInlets[0]}' specifies both fixedValue velocity and fixedValue pressure, while outlet '${neumannOutlets[0]}' has zeroGradient on both U and p. Set '${dirichletInlets[0]}' to zeroGradient and '${neumannOutlets[0]}' to fixedValue (uniform 0) in 0/p.`,
        { autoFixable: true, inletPatch: dirichletInlets[0], outletPatch: neumannOutlets[0] }
      );
    }
  }

  // 6) fvSchemes & fvSolution solver coverage + Multiphase physical gates
  if (fvSchemes) {
    const cleanSch = stripFoamComments(fvSchemes);
    for (const reqSec of ['ddtSchemes', 'gradSchemes', 'divSchemes', 'laplacianSchemes']) {
      if (!new RegExp(`(?:^|\\s)${reqSec}\\s*\\{`, 'm').test(cleanSch)) {
        addErr('MISSING_FVSCHEMES_SECTION', 'system/fvSchemes', `Missing ${reqSec} block in system/fvSchemes.`, { autoFixable: true, section: reqSec });
      }
    }
  }
  if (fvSolution && foundAlgs.includes('PIMPLE')) {
    const nOuter = readScalar(cleanSol, 'nOuterCorrectors');
    if (nOuter != null && nOuter > 1 && !/pFinal|p_rghFinal|"\(.*Final\)"|"\.\*Final"/.test(cleanSol)) {
      addWarn('MISSING_PFINAL_SOLVER', 'system/fvSolution', 'PIMPLE has nOuterCorrectors > 1 without an explicit pFinal/p_rghFinal solver entry.');
    }
  }

  // Multiphase physics gates (VOF capillary + Euler-Euler gas-liquid closures)
  const multiphaseFacts = {};
  if (solverProfile?.multiphase === 'vof') {
    const transportText = [
      files['constant/transportProperties'] || '',
      files['constant/phaseProperties'] || '',
      ...Object.entries(files).filter(([k]) => k.startsWith('constant/physicalProperties.')).map(([, v]) => v),
    ].join('\n');
    const vofRes = checkVofCapillary({
      controlDictText: cd,
      transportText,
      blockMeshText: files['system/blockMeshDict'] || '',
      strict: strictPhysics,
    });
    Object.assign(multiphaseFacts, vofRes.facts);
    // Distinguish capillary-stiff VOF (cell Eotvos Eo_h < 20 or dt_cap < 0.05s or initial deltaT > dt_cap)
    // from gravity-dominated macroscale dam-breaks where CFL keeps actual dt << dt_cap.
    const { rho1, rho2, sigma, minCellSizeM: h, capillaryDtLimit: dtCap, deltaT: dt0 } = vofRes.facts;
    const cellEotvos = (finite(rho1) && finite(rho2) && finite(sigma) && sigma > 0 && finite(h))
      ? (Math.abs(rho1 - rho2) * 9.81 * h * h) / sigma
      : null;
    if (cellEotvos !== null) multiphaseFacts.cellEotvosNumber = Number(cellEotvos.toPrecision(4));
    const hasAlphaCoGuard = adjustTimeStep && /(?:^|[\s;{])maxAlphaCo\s+[-+0-9.eE]+\s*;/m.test(stripFoamComments(cd));
    const stepOneViolatesCap = finite(dt0) && finite(dtCap) && dt0 > dtCap * 1.25;
    const capillaryStiff = stepOneViolatesCap || (
      !hasAlphaCoGuard && (
        (finite(dtCap) && dtCap < 0.05) ||
        (cellEotvos !== null && cellEotvos < 20)
      )
    );
    for (const msg of vofRes.issues) {
      if (capillaryStiff) {
        addErr('VOF_CAPILLARY_VIOLATION', 'system/controlDict', msg, { autoFixable: true, capillaryDtLimit: dtCap });
      } else {
        addWarn('VOF_CAPILLARY_ADVISORY', 'system/controlDict', `${msg} (gravity-dominated cell Eo_h=${multiphaseFacts.cellEotvosNumber}; advisory only)`);
      }
    }
    for (const msg of vofRes.warnings) addWarn('VOF_CAPILLARY_WARNING', 'system/controlDict', msg);
    if (resolvedDialect === 'foundation-v13' && fvSchemes) {
      const alphaSchemeM = stripFoamComments(fvSchemes).match(/div\(phi,alpha\)\s+([^;]+);/);
      if (alphaSchemeM && !/(?:interfaceCompression|noInterfaceCompression|MPLIC|PLIC)/i.test(alphaSchemeM[1])) {
        addWarn('VOF_V13_ALPHA_SCHEME', 'system/fvSchemes', `OpenFOAM-13 VOF div(phi,alpha) uses '${alphaSchemeM[1].trim()}' without an explicit interfaceCompression/noInterfaceCompression/MPLIC scheme.`);
      }
    }
  }
  if (solverProfile?.multiphase === 'euler_euler' && files['constant/phaseProperties']) {
    const glRes = checkTwoFluidGasLiquid({
      phasePropertiesText: files['constant/phaseProperties'],
      blockMeshText: files['system/blockMeshDict'] || '',
    });
    Object.assign(multiphaseFacts, glRes.facts);
    for (const msg of glRes.issues) addErr('GAS_LIQUID_PHYSICS_ERROR', 'constant/phaseProperties', msg, { autoFixable: false });
    for (const msg of glRes.warnings) addWarn('GAS_LIQUID_CLOSURE_WARNING', 'constant/phaseProperties', msg);
  }

  // 7) QoI functionObjects & ESI v2306 post-End SIGABRT preload guard
  const cleanCd = stripFoamComments(cd);
  for (const qoi of requiredQoIs) {
    const hasFn = new RegExp(`\\b${qoi}\\b`).test(cleanCd) || new RegExp(`\\b${qoi}\\b`).test(files['system/functions'] || '');
    if (!hasFn) {
      addErr('MISSING_QOI_FUNCTION_OBJECT', 'system/controlDict', `Required QoI monitor '${qoi}' is not declared in controlDict/functions.`, {
        autoFixable: true, qoi,
      });
    }
  }
  if (resolvedDialect === 'esi-v2306' && effectiveSolver === 'twoPhaseEulerFoam') {
    const hasFieldAvg = /\bfieldAverage\b/.test(cleanCd);
    const hasPreload = /libs\s*\([^)]*libfieldFunctionObjects\.so[^)]*\)/.test(cleanCd);
    if (hasFieldAvg && !hasPreload) {
      addWarn('POST_END_SIGABRT_RISK', 'system/controlDict', 'ESI v2306 twoPhaseEulerFoam with fieldAverage without top-level libs ("libfieldFunctionObjects.so") risks post-End SIGABRT (-6).', { autoFixable: true });
    }
  }

  return {
    ok: errors.length === 0,
    dialect: resolvedDialect,
    dialectSpec,
    detectedSolver: effectiveSolver,
    application,
    turbulence: turb,
    patchCount: patches.length,
    patches,
    fieldCount: Object.keys(zeroFields).length,
    fields: Object.keys(zeroFields).sort(),
    multiphaseFacts,
    errors,
    warnings,
  };
}

function foamHeader(cls, object, location = null) {
  return [
    'FoamFile',
    '{',
    '    format      ascii;',
    `    class       ${cls};`,
    ...(location ? [`    location    "${location}";`] : []),
    `    object      ${object};`,
    '}',
    '',
  ].join('\n');
}

function buildFieldFile(fieldName, { cls = 'volScalarField', dimensions, internalField, patches, bcMap }) {
  const lines = [
    foamHeader(cls, fieldName, '0'),
    `dimensions      ${dimensions};`,
    '',
    `internalField   ${internalField};`,
    '',
    'boundaryField',
    '{',
  ];
  for (const p of patches) {
    const bc = bcMap(p);
    lines.push(`    ${p.name}`);
    lines.push('    {');
    for (const [k, v] of Object.entries(bc)) {
      lines.push(`        ${k.padEnd(16)} ${v};`);
    }
    lines.push('    }');
  }
  lines.push('}', '');
  return lines.join('\n');
}

/**
 * Deterministic PhysIR -> Multi-Dialect OpenFOAM Case Compiler (`compilePhysIRToCase`).
 * Compiles a compact physics specification into a complete, cross-file-verified dictionary set
 * targeting `foundation-v13`, `foundation-v10`, or `esi-v2306`, with automatic QoI instrumentation.
 */
export function compilePhysIRToCase(ir) {
  if (!ir || typeof ir !== 'object') throw new TypeError('PhysIR specification object required');
  const dialect = DIALECT_TABLE[ir.dialect] ? ir.dialect : 'foundation-v13';
  const dSpec = DIALECT_TABLE[dialect];
  const regimeKey = ir.regime || 'incompressible_steady';
  const sMap = dSpec.solverMap[regimeKey];
  if (!sMap) throw new RangeError(`Unsupported PhysIR regime '${regimeKey}'`);

  const priors = compilePhysicsPriors(ir.physics || {});
  const turbModel = ir.turbulenceModel || 'kOmegaSST';
  const simType = turbModel === 'laminar' ? 'laminar' : (/(Smagorinsky|WALE|kEqn|dynamic|DES|DDES|IDDES)/i.test(turbModel) ? 'LES' : 'RAS');
  const patches = Array.isArray(ir.patches) && ir.patches.length
    ? ir.patches
    : [
        { name: 'inlet', type: 'patch', role: 'inlet' },
        { name: 'outlet', type: 'patch', role: 'outlet' },
        { name: 'walls', type: 'wall', role: 'wall' },
        { name: 'frontAndBack', type: 'empty', role: 'empty' },
      ];

  const isComp = regimeKey.startsWith('compressible') || regimeKey === 'shock_compressible' || regimeKey === 'vof_compressible';
  const isVof = regimeKey.startsWith('vof_');
  const activeAlg = ir.algorithm || sMap.algorithm;
  const isSteady = activeAlg === 'SIMPLE';
  const hasOutlet = patches.some(p => p.role === 'outlet');
  const uInlet = ir.physics?.U_inlet || [ir.physics?.U_ref ?? 1.0, 0, 0];
  const uInternal = ir.physics?.U_internal || (hasOutlet ? uInlet : [0, 0, 0]);
  const uVec = `(${uInlet.join(' ')})`;
  const uIntVec = `(${uInternal.join(' ')})`;
  const pRef = isComp || isVof ? (ir.physics?.p_ref ?? 101325) : 0;
  const tRef = ir.physics?.T_ref ?? 300;
  const nu = ir.physics?.nu ?? 1.5e-5;

  const files = {};

  // 1) system/controlDict with auto-injected QoI functionObjects + CFL-safe initial deltaT seed
  const endTime = ir.controls?.endTime ?? (isSteady ? 1000 : 1.0);
  const rawDeltaT = ir.controls?.deltaT ?? (priors.recommendedMaxDeltaTS ?? (isSteady ? 1 : 1e-3));
  const writeInterval = ir.controls?.writeInterval ?? (isSteady ? 200 : Number((endTime / 5).toPrecision(4)));
  const adjustTs = !isSteady && (ir.controls?.adjustTimeStep === true || Boolean(ir.controls?.maxCo) || (ir.controls?.adjustTimeStep !== false && !ir.controls?.writeControl));
  const explicitWriteControl = ir.controls?.writeControl || (adjustTs ? 'adjustableRunTime' : (isSteady ? 'timeStep' : 'runTime'));
  const maxCo = ir.controls?.maxCo ?? (isVof ? 0.5 : 0.8);
  const maxDeltaT = ir.controls?.maxDeltaT ?? priors.recommendedMaxDeltaTS ?? null;
  // Prevent Step-1 Courant spike before adjustTimeStep kicks in: seed deltaT <= 0.25 * maxCo * dx_est / U_ref
  let deltaT = rawDeltaT;
  if (adjustTs) {
    const uMag = Math.max(1e-6, Math.hypot(...uInlet), Math.abs(ir.physics?.U_ref ?? 0));
    const dxEst = ir.physics?.dxMin
      ?? (Array.isArray(ir.xRange) && ir.nx ? ((ir.xRange[1] - ir.xRange[0]) / ir.nx) / Math.pow(2, Number(ir.refineLevel || 0)) : null)
      ?? ((ir.physics?.L_ref ?? 1.0) / 50);
    const cflSafeDt = Number(((0.25 * maxCo * dxEst) / uMag).toPrecision(3));
    if (cflSafeDt > 0 && deltaT > cflSafeDt) {
      deltaT = cflSafeDt;
    }
  }

  const qoiBlocks = [];
  const qois = Array.isArray(ir.qois) ? ir.qois : [];
  for (const q of qois) {
    if (q.type === 'yPlus') {
      qoiBlocks.push([
        '    yPlus',
        '    {',
        '        type            yPlus;',
        '        libs            (fieldFunctionObjects);',
        '        writeControl    writeTime;',
        '    }',
      ].join('\n'));
    } else if (q.type === 'forceCoeffs') {
      const wallPatches = (q.patches || patches.filter(p => p.role === 'wall').map(p => p.name)).join(' ');
      qoiBlocks.push([
        `    ${q.name || 'forceCoeffs'}`,
        '    {',
        '        type            forceCoeffs;',
        '        libs            (forces);',
        '        writeControl    timeStep;',
        '        writeInterval   1;',
        `        patches         (${wallPatches});`,
        `        rho             ${isComp ? 'rho' : 'rhoInf'};`,
        ...(isComp ? [] : [`        rhoInf          ${ir.physics?.rho ?? 1.225};`]),
        `        CofR            (${(q.CofR || [0, 0, 0]).join(' ')});`,
        `        liftDir         (${(q.liftDir || [0, 1, 0]).join(' ')});`,
        `        dragDir         (${(q.dragDir || [1, 0, 0]).join(' ')});`,
        `        pitchAxis       (${(q.pitchAxis || [0, 0, 1]).join(' ')});`,
        `        magUInf         ${ir.physics?.U_ref ?? 1.0};`,
        `        lRef            ${ir.physics?.L_ref ?? 1.0};`,
        `        Aref            ${q.Aref ?? (ir.physics?.L_ref ?? 1.0)};`,
        '    }',
      ].join('\n'));
    } else if (q.type === 'surfaceAverage') {
      qoiBlocks.push([
        `    ${q.name || `avg_${q.patch}`}`,
        '    {',
        '        type            surfaceFieldValue;',
        '        libs            (fieldFunctionObjects);',
        '        writeControl    timeStep;',
        '        writeInterval   1;',
        '        writeFields     false;',
        '        regionType      patch;',
        `        name            ${q.patch};`,
        `        operation       ${q.operation || 'areaAverage'};`,
        `        fields          (${(q.fields || [isVof ? 'p_rgh' : 'p']).join(' ')});`,
        '    }',
      ].join('\n'));
    }
  }

  const preloadLibs = dialect === 'esi-v2306' && qoiBlocks.length
    ? ['libs            ("libfieldFunctionObjects.so");', '']
    : [];

  files['system/controlDict'] = [
    foamHeader('dictionary', 'controlDict', 'system'),
    ...preloadLibs,
    `application     ${sMap.application};`,
    ...(sMap.solver ? [`solver          ${sMap.solver};`] : []),
    'startFrom       startTime;',
    `startTime       ${ir.controls?.startTime ?? 0};`,
    'stopAt          endTime;',
    `endTime         ${endTime};`,
    `deltaT          ${deltaT};`,
    `writeControl    ${explicitWriteControl};`,
    `writeInterval   ${writeInterval};`,
    'purgeWrite      0;',
    'writeFormat     ascii;',
    'writePrecision  8;',
    'writeCompression off;',
    'timeFormat      general;',
    'timePrecision   6;',
    'runTimeModifiable true;',
    ...(adjustTs ? [`adjustTimeStep  yes;`, `maxCo           ${maxCo};`, ...(maxDeltaT ? [`maxDeltaT       ${maxDeltaT};`] : [])] : []),
    ...(qoiBlocks.length ? ['', 'functions', '{', ...qoiBlocks, '}'] : []),
    '',
  ].join('\n');

  // 2) Turbulence dictionary (dialect-aware, including LES dynamicKEqn / Smagorinsky coeffs)
  const turbModelKey = dialect === 'esi-v2306' ? (simType === 'LES' ? 'LESModel' : 'RASModel') : 'model';
  files[dSpec.turbulenceFile] = [
    foamHeader('dictionary', path.basename(dSpec.turbulenceFile), 'constant'),
    `simulationType  ${simType};`,
    ...(simType === 'laminar' ? [] : [
      `${simType}`,
      '{',
      `    ${turbModelKey.padEnd(16)} ${turbModel};`,
      '    turbulence      on;',
      ...(simType === 'RAS' ? ['    printCoeffs     on;'] : [
        '    delta           cubeRootVol;',
        '    cubeRootVolCoeffs { deltaCoeff 1; }',
        ...(turbModel === 'dynamicKEqn' ? ['    dynamicKEqnCoeffs { filter simple; }'] : []),
      ]),
      '}',
    ]),
    '',
  ].join('\n');

  // 3) Transport / Physical properties (dialect-aware)
  if (!isVof) {
    files[dSpec.transportFile] = [
      foamHeader('dictionary', path.basename(dSpec.transportFile), 'constant'),
      ...(dialect === 'esi-v2306'
        ? ['transportModel  Newtonian;', `nu              [0 2 -1 0 0 0 0] ${nu};`]
        : ['viscosityModel  constant;', `nu              ${nu};`]),
      '',
    ].join('\n');
  } else {
    const rho1 = ir.physics?.rho1 ?? 1000;
    const rho2 = ir.physics?.rho2 ?? 1.2;
    const nu1 = ir.physics?.nu1 ?? 1e-6;
    const nu2 = ir.physics?.nu2 ?? 1.48e-5;
    const sigma = ir.physics?.sigma ?? 0.07;
    if (dialect === 'esi-v2306') {
      files['constant/transportProperties'] = [
        foamHeader('dictionary', 'transportProperties', 'constant'),
        'phases (water air);',
        `water { transportModel Newtonian; nu [0 2 -1 0 0 0 0] ${nu1}; rho [1 -3 0 0 0 0 0] ${rho1}; }`,
        `air   { transportModel Newtonian; nu [0 2 -1 0 0 0 0] ${nu2}; rho [1 -3 0 0 0 0 0] ${rho2}; }`,
        `sigma           [1 0 -2 0 0 0 0] ${sigma};`,
        '',
      ].join('\n');
    } else {
      files['constant/phaseProperties'] = [
        foamHeader('dictionary', 'phaseProperties', 'constant'),
        'phases (water air);',
        `sigma           ${sigma};`,
        '',
      ].join('\n');
      files['constant/physicalProperties.water'] = [
        foamHeader('dictionary', 'physicalProperties.water', 'constant'),
        'viscosityModel  constant;',
        `nu              ${nu1};`,
        `rho             ${rho1};`,
        '',
      ].join('\n');
      files['constant/physicalProperties.air'] = [
        foamHeader('dictionary', 'physicalProperties.air', 'constant'),
        'viscosityModel  constant;',
        `nu              ${nu2};`,
        `rho             ${rho2};`,
        '',
      ].join('\n');
    }
  }

  // 4) Required 0/* fields (guaranteed dimensions & boundary type consistency)
  const geomPassthrough = p => (['empty', 'wedge', 'symmetry', 'symmetryPlane'].includes(p.type) ? { type: p.type } : null);
  const pFieldName = isVof ? 'p_rgh' : 'p';
  const pDim = isComp || isVof ? CANONICAL_DIMENSIONS.p_dynamic : CANONICAL_DIMENSIONS.p_kinematic;

  files['0/U'] = buildFieldFile('U', {
    cls: 'volVectorField',
    dimensions: CANONICAL_DIMENSIONS.U,
    internalField: `uniform ${uIntVec}`,
    patches,
    bcMap: p => geomPassthrough(p) || (
      p.role === 'inlet' ? { type: 'fixedValue', value: `uniform (${(p.U || uInlet).join(' ')})` }
        : p.role === 'movingWall' ? { type: 'fixedValue', value: `uniform (${(p.U || [1, 0, 0]).join(' ')})` }
          : p.role === 'slipWall' ? { type: 'slip' }
            : p.role === 'outlet' ? { type: 'zeroGradient' }
              : { type: 'noSlip' }
    ),
  });

  files[`0/${pFieldName}`] = buildFieldFile(pFieldName, {
    cls: 'volScalarField',
    dimensions: pDim,
    internalField: `uniform ${pRef}`,
    patches,
    bcMap: p => geomPassthrough(p) || (
      p.role === 'outlet' ? { type: 'fixedValue', value: `uniform ${pRef}` }
        : (isVof ? { type: 'fixedFluxPressure', value: `uniform ${pRef}` } : { type: 'zeroGradient' })
    ),
  });

  if (isComp) {
    files['0/T'] = buildFieldFile('T', {
      cls: 'volScalarField',
      dimensions: CANONICAL_DIMENSIONS.T,
      internalField: `uniform ${tRef}`,
      patches,
      bcMap: p => geomPassthrough(p) || (
        p.role === 'inlet' ? { type: 'fixedValue', value: `uniform ${tRef}` } : { type: 'zeroGradient' }
      ),
    });
  }

  if (isVof) {
    files['0/alpha.water'] = buildFieldFile('alpha.water', {
      cls: 'volScalarField',
      dimensions: CANONICAL_DIMENSIONS.alpha,
      internalField: 'uniform 0',
      patches,
      bcMap: p => geomPassthrough(p) || (
        p.role === 'outlet' ? { type: 'inletOutlet', inletValue: 'uniform 0', value: 'uniform 0' } : { type: 'zeroGradient' }
      ),
    });
  }

  const reqTurbFields = TURBULENCE_REQUIRED_FIELDS[turbModel] || [];
  const lowRe = priors.wallTreatment === 'low_re_resolved';
  const wallNutType = lowRe ? 'nutLowReWallFunction' : (reqTurbFields.includes('k') ? 'nutkWallFunction' : 'nutUSpaldingWallFunction');
  const turbDefaults = {
    k: { dim: CANONICAL_DIMENSIONS.k, val: priors.kInlet ?? 0.01, wall: lowRe ? { type: 'fixedValue', value: 'uniform 1e-10' } : { type: 'kqRWallFunction', value: `uniform ${priors.kInlet ?? 0.01}` } },
    epsilon: { dim: CANONICAL_DIMENSIONS.epsilon, val: priors.epsilonInlet ?? 0.1, wall: { type: 'epsilonWallFunction', value: `uniform ${priors.epsilonInlet ?? 0.1}` } },
    omega: { dim: CANONICAL_DIMENSIONS.omega, val: priors.omegaInlet ?? 10.0, wall: { type: 'omegaWallFunction', value: `uniform ${priors.omegaInlet ?? 10.0}` } },
    nut: { dim: CANONICAL_DIMENSIONS.nut, val: 0, wall: { type: wallNutType, value: 'uniform 0' } },
    nuTilda: { dim: CANONICAL_DIMENSIONS.nuTilda, val: priors.nuTildaInlet ?? 1e-4, wall: { type: 'fixedValue', value: 'uniform 0' } },
    v2: { dim: CANONICAL_DIMENSIONS.v2, val: (priors.kInlet ?? 0.01) * 0.5, wall: { type: 'fixedValue', value: 'uniform 0' } },
    f: { dim: CANONICAL_DIMENSIONS.f, val: 0, wall: { type: 'fixedValue', value: 'uniform 0' } },
    q: { dim: CANONICAL_DIMENSIONS.q, val: Math.sqrt(priors.kInlet ?? 0.01), wall: { type: 'fixedValue', value: 'uniform 0' } },
    zeta: { dim: CANONICAL_DIMENSIONS.zeta, val: 0.1, wall: { type: 'fixedValue', value: 'uniform 0' } },
  };
  for (const tf of reqTurbFields) {
    const td = turbDefaults[tf];
    if (!td) continue;
    files[`0/${tf}`] = buildFieldFile(tf, {
      cls: 'volScalarField',
      dimensions: td.dim,
      internalField: `uniform ${td.val}`,
      patches,
      bcMap: p => geomPassthrough(p) || (
        (p.role === 'wall' || p.role === 'movingWall') ? td.wall
          : p.role === 'inlet' ? { type: 'fixedValue', value: `uniform ${td.val}` }
            : { type: 'zeroGradient' }
      ),
    });
  }

  // 5) system/fvSchemes & system/fvSolution matching solver & transported fields
  const boundedPrefix = isSteady ? 'bounded ' : '';
  const uDivScheme = simType === 'LES'
    ? 'Gauss LUST grad(U);'
    : `${boundedPrefix}Gauss linearUpwind grad(U);`;
  const ddtScheme = isSteady ? 'steadyState' : (simType === 'LES' ? 'backward' : 'Euler');
  const divLines = [
    '    default         none;',
    `    div(phi,U)      ${uDivScheme}`,
    ...reqTurbFields.filter(f => f !== 'nut').map(f => `    div(phi,${f})      ${simType === 'LES' ? 'Gauss limitedLinear 1' : `${boundedPrefix}Gauss upwind`};`),
    ...(isComp ? [`    div(phi,K)      ${boundedPrefix}Gauss upwind;`, `    div(phi,h)      ${boundedPrefix}Gauss upwind;`, `    div(phi,e)      ${boundedPrefix}Gauss upwind;`] : []),
    ...(isVof ? [
      '    div(rhoPhi,U)   Gauss linearUpwind grad(U);',
      dialect === 'foundation-v13'
        ? (ir.vofInterfaceCompression === false
          ? '    div(phi,alpha)  Gauss noInterfaceCompression vanLeer;'
          : '    div(phi,alpha)  Gauss interfaceCompression vanLeer 1;')
        : '    div(phi,alpha)  Gauss vanLeer;',
      '    div(phirb,alpha) Gauss linear;',
    ] : []),
    '    div((nuEff*dev2(T(grad(U))))) Gauss linear;',
  ];

  files['system/fvSchemes'] = [
    foamHeader('dictionary', 'fvSchemes', 'system'),
    `ddtSchemes { default ${ddtScheme}; }`,
    `gradSchemes { default Gauss linear;${isSteady ? ' grad(U) cellLimited Gauss linear 1;' : ''} }`,
    'divSchemes',
    '{',
    ...divLines,
    '}',
    'laplacianSchemes { default Gauss linear corrected; }',
    'interpolationSchemes { default linear; }',
    'snGradSchemes { default corrected; }',
    ...(reqTurbFields.includes('omega') || reqTurbFields.includes('nuTilda') ? ['wallDist { method meshWave; }'] : []),
    '',
  ].join('\n');

  const transportedReg = ['U', ...reqTurbFields.filter(f => f !== 'nut'), ...(isComp ? ['T', 'e', 'h'] : [])].join('|');
  const pRefLines = !hasOutlet ? '    pRefCell        0;\n    pRefValue       0;\n' : '';
  const algBlock = activeAlg === 'SIMPLE'
    ? `SIMPLE\n{\n    nNonOrthogonalCorrectors 1;\n    consistent      yes;\n${pRefLines}    residualControl { p 1e-4; U 1e-4; "(k|epsilon|omega|nuTilda)" 1e-4; }\n}\nrelaxationFactors { fields { p 0.3; } equations { ".*" 0.7; } }`
    : activeAlg === 'PISO'
      ? `PISO\n{\n    nCorrectors     2;\n    nNonOrthogonalCorrectors 1;\n${pRefLines}}`
      : activeAlg === 'PIMPLE'
        ? `PIMPLE\n{\n    nOuterCorrectors 2;\n    nCorrectors     2;\n    nNonOrthogonalCorrectors 1;\n${pRefLines}}\nrelaxationFactors { equations { ".*" 1; } }`
        : '';

  files['system/fvSolution'] = [
    foamHeader('dictionary', 'fvSolution', 'system'),
    'solvers',
    '{',
    ...(isVof ? ['    "alpha.water.*" { nAlphaCorr 2; nAlphaSubCycles 1; cAlpha 1; MULESCorr yes; nLimiterIter 5; solver smoothSolver; smoother symGaussSeidel; tolerance 1e-8; relTol 0; }'] : []),
    `    "${pFieldName}" { solver GAMG; smoother GaussSeidel; tolerance 1e-6; relTol ${isSteady ? '0.1' : '0.01'}; }`,
    `    "${pFieldName}Final" { $${pFieldName}; relTol 0; }`,
    `    "(${transportedReg})" { solver smoothSolver; smoother symGaussSeidel; tolerance 1e-6; relTol ${isSteady ? '0.1' : '0.01'}; }`,
    `    "(${transportedReg})Final" { solver smoothSolver; smoother symGaussSeidel; tolerance 1e-6; relTol 0; }`,
    '}',
    algBlock,
    '',
  ].join('\n');

  // 6) Deterministic acceptance contract
  files['system/cfdriver.acceptance.json'] = JSON.stringify({
    schema: 'cfdriver.acceptance.v1',
    physirVersion: PHYSIR_SCHEMA_VERSION,
    dialect,
    regime: regimeKey,
    requiredFunctions: qois.map(q => q.name || q.type),
    priors,
  }, null, 2) + '\n';

  const verification = verifyCaseGraph(files, {
    dialect,
    requiredQoIs: qois.map(q => q.name || q.type),
    strictDialect: true,
    strictPhysics: true,
  });

  return { files, priors, dialect, verification };
}

/**
 * General Requirement-to-Case Semantic Consistency Auditor (`auditCaseAgainstRequirement`).
 * Purely deterministic, domain-general check (zero benchmark knowledge!) verifying that the
 * generated OpenFOAM case dictionaries match explicitly declared physical requirements in a
 * user's natural-language specification (turbulence model, viscosity nu, endTime, requested monitors).
 */
export function auditCaseAgainstRequirement(files, requirementText = '') {
  const txt = String(requirementText || '');
  if (!txt.trim()) return { ok: true, mismatches: [], warnings: [] };
  const mismatches = [];
  const warnings = [];
  const turb = detectTurbulenceInfo(files);
  const cd = stripFoamComments(files['system/controlDict'] || '');
  const pp = stripFoamComments(files['constant/physicalProperties'] || files['constant/transportProperties'] || '');
  const systemFnTexts = Object.entries(files)
    .filter(([k]) => /^system\/(controlDict|functions|sample|force|patchFlow|yPlus)/i.test(k))
    .map(([, v]) => stripFoamComments(v || ''));
  const fnTxt = systemFnTexts.join('\n');

  // 1) Turbulence model alignment (only when prompt names a single unambiguous model)
  const modelPatterns = [
    ['SpalartAllmaras', /\bSpalart[\s-]?Allmaras\b/i],
    ['kOmegaSST', /\bk[\s-]?omega[\s-]?SST\b/i],
    ['kOmega', /\bk[\s-]?omega\b(?!\s*[- ]?SST)/i],
    ['kEpsilon', /\bk[\s-]?epsilon\b/i],
    ['dynamicKEqn', /\bdynamic\s+kinetic\s+energy|\bdynamicKEqn\b/i],
    ['Smagorinsky', /\bSmagorinsky\b/i],
    ['WALE', /\bWALE\b/],
  ];
  const matchedModels = modelPatterns.filter(([, re]) => re.test(txt)).map(([name]) => name);
  const mentionsLaminar = /\blaminar\b/i.test(txt) && !/\bdistinct from\b[^.\n]*\blaminar\b/i.test(txt) && !/\bturbulen/i.test(txt);
  if (matchedModels.length === 1 && turb.model && turb.model !== matchedModels[0]) {
    // Avoid false flag when prompt says "distinct from kEpsilon" or "comparison against kEpsilon"
    const reqModel = matchedModels[0];
    const negCtx = new RegExp(`(?:distinct from|instead of|against|compared to|unlike)[^.\\n]{0,60}${reqModel.replace(/([A-Z])/g, '.?$1')}`, 'i');
    if (!negCtx.test(txt)) {
      mismatches.push({
        code: 'REQ_TURBULENCE_MISMATCH',
        file: turb.sourceFile || 'constant/momentumTransport',
        expected: reqModel,
        actual: turb.model,
        detail: `User requirement specifies turbulence model '${reqModel}', but case configures '${turb.model}'.`,
      });
    }
  } else if (mentionsLaminar && matchedModels.length === 0 && turb.simulationType && turb.simulationType !== 'laminar') {
    mismatches.push({
      code: 'REQ_LAMINAR_MISMATCH',
      file: turb.sourceFile || 'constant/momentumTransport',
      expected: 'laminar',
      actual: `${turb.simulationType}/${turb.model}`,
      detail: `User requirement specifies laminar flow, but case configures ${turb.simulationType} (${turb.model}).`,
    });
  } else if (
    !mentionsLaminar &&
    matchedModels.length === 0 &&
    turb.simulationType === 'laminar' &&
    !/\bicoFoam\b/i.test(txt) &&
    /\b(?:pisoFoam|pimpleFoam|simpleFoam|incompressibleFluid)\b/i.test(txt)
  ) {
    // General continuum Reynolds-number check: estimate Re = U * L / nu from case dictionaries
    const caseNuRe = pp ? readScalar(pp, 'nu') : null;
    const uRaw = stripFoamComments(files['0/U'] || files['0.orig/U'] || '');
    let uMagMax = 0;
    for (const um of uRaw.matchAll(/uniform\s*\(\s*([-+0-9.eE]+)\s+([-+0-9.eE]+)\s+([-+0-9.eE]+)\s*\)/g)) {
      const sp = Math.hypot(Number(um[1]), Number(um[2]), Number(um[3]));
      if (finite(sp) && sp > uMagMax) uMagMax = sp;
    }
    const bmRaw = stripFoamComments(files['system/blockMeshDict'] || '');
    const bmScale = readScalar(bmRaw, 'convertToMeters') ?? readScalar(bmRaw, 'scale') ?? 1.0;
    let lChar = null;
    const vertBlock = (bmRaw.match(/vertices\s*\(([\s\S]*?)\)\s*;/) || [])[1] || '';
    const xs = [], ys = [];
    for (const vm of vertBlock.matchAll(/\(\s*([-+0-9.eE]+)\s+([-+0-9.eE]+)\s+([-+0-9.eE]+)\s*\)/g)) {
      xs.push(Number(vm[1]) * bmScale);
      ys.push(Number(vm[2]) * bmScale);
    }
    if (xs.length >= 4) {
      lChar = Math.max(1e-9, Math.min(Math.max(...xs) - Math.min(...xs), Math.max(...ys) - Math.min(...ys)));
    }
    if (caseNuRe && caseNuRe > 0 && uMagMax > 0 && lChar && lChar > 0) {
      const estRe = (uMagMax * lChar) / caseNuRe;
      if (estRe >= 2500) {
        mismatches.push({
          code: 'REQ_HIGH_RE_SILENT_LAMINAR',
          file: turb.sourceFile || 'constant/momentumTransport',
          expected: 'RAS (e.g. kEpsilon / kOmegaSST)',
          actual: turb.dormantModel ? `laminar (dormant ${turb.dormantModel} ignored)` : 'laminar',
          detail: `Estimated Reynolds number Re = ${Math.round(estRe)} (>= 2500) with ${/\bpisoFoam\b/i.test(txt) ? 'pisoFoam' : 'turbulent-capable solver'}, yet simulationType is 'laminar'${turb.dormantModel ? ` (dormant RAS model '${turb.dormantModel}' is inactive)` : ''}. Activate 'simulationType RAS;' and initialize k/epsilon/nut fields.`,
        });
      }
    }
  }

  // 1b) Cloned reference quasi-2D `empty` symmetry patch preservation guard
  if (files['.cfdriver_origin_meta.json']) {
    try {
      const meta = JSON.parse(files['.cfdriver_origin_meta.json']);
      const bmClean = stripFoamComments(files['system/blockMeshDict'] || '');
      const asksSpanwiseWalls = /\b(?:no[\s-]?slip\s+front|frontAndBack[^.\n]{0,40}wall|\b\d+\s*x\s*\d+\s*x\s*(?:[2-9]|\d{2,})\b)/i.test(txt);
      if (Array.isArray(meta.emptyPatches) && !asksSpanwiseWalls) {
        for (const ep of meta.emptyPatches) {
          const rePatch = new RegExp(`\\b${ep}\\s*\\{[\\s\\S]{0,160}?\\btype\\s+(wall|patch)\\s*;`);
          if (rePatch.test(bmClean)) {
            mismatches.push({
              code: 'REQ_QUASI2D_EMPTY_CONVERTED_TO_WALL',
              file: 'system/blockMeshDict',
              expected: `${ep} { type empty; } (1 spanwise cell as in reference skeleton)`,
              actual: `${ep} converted to wall/patch`,
              detail: `Reference tutorial uses '${ep} { type empty; }' (quasi-2D symmetry plane). Converting '${ep}' to a wall alters roll/vortex orientation; restore '${ep} { type empty; }' with 1 cell in the empty direction unless spanwise wall grid counts were explicitly specified.`,
            });
          }
        }
      }
    } catch {}
  }

  // 2) Single-phase kinematic viscosity `nu` check (when explicitly stated once and not a multi-branch sweep)
  const isMultiBranchPrompt = /\b(?:three|multiple|several)\s+(?:nominal\s+)?branches\b/i.test(txt);
  const nuMatches = [...txt.matchAll(/(?:kinematic\s+viscosity|viscosity\s*\(?`?nu`?\)?|\bnu\s*(?:=|value\s+of|is\s+set\s+as\s+constant\s+with\s+a\s+value\s+of|is))\s*[:=]?\s*([-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?)/gi)]
    .map(m => Number(m[1])).filter(v => finite(v) && v > 0);
  const uniqueNu = [...new Set(nuMatches)];
  if (!isMultiBranchPrompt && uniqueNu.length === 1 && pp) {
    const caseNu = readScalar(pp, 'nu');
    if (caseNu !== null && Math.abs(caseNu - uniqueNu[0]) / Math.max(1e-30, uniqueNu[0]) > 0.05) {
      mismatches.push({
        code: 'REQ_VISCOSITY_MISMATCH',
        file: files['constant/physicalProperties'] ? 'constant/physicalProperties' : 'constant/transportProperties',
        expected: uniqueNu[0],
        actual: caseNu,
        detail: `User requirement specifies nu=${uniqueNu[0]}, but case defines nu=${caseNu}.`,
      });
    }
  }

  // 3) Explicit requested functionObjects (forceCoeffs / yPlus)
  if (
    /\bforceCoeffs\b|force\s+coefficient\s+function\s+object/i.test(txt) &&
    !/(?:\btype\s+forceCoeffs\s*;|#includeFunc\s+forceCoeffs|\bforceCoeffs\.cfg\b)/i.test(fnTxt)
  ) {
    mismatches.push({
      code: 'REQ_MISSING_FORCECOEFFS',
      file: 'system/functions',
      expected: 'type forceCoeffs; (or #includeFunc forceCoeffsCompressible / forceCoeffsIncompressible)',
      actual: /\btype\s+forces\s*;/.test(fnTxt) ? 'type forces; (dimensional forces, missing Cd/Cl/Cm)' : null,
      detail: 'User requirement explicitly requests force coefficients (Cd, Cl, Cm), which requires `type forceCoeffs;` (or `#includeFunc forceCoeffsCompressible` / `cfdriver post-add --kind forceCoeffs`), NOT `type forces;`.',
    });
  }
  if (/\b(?:yPlus|y\+)\b/i.test(txt) && /wall\s+y\+\s+verification/i.test(txt) && !/\byPlus\b/.test(fnTxt)) {
    warnings.push({
      code: 'REQ_MISSING_YPLUS_MONITOR',
      file: 'system/functions',
      detail: 'Wall y+ verification requested; consider enabling yPlus functionObject.',
    });
  }
  if (/\bspalding\b/i.test(txt) && files['0/nut'] && /\bnutkWallFunction\b/.test(stripFoamComments(files['0/nut']))) {
    mismatches.push({
      code: 'REQ_SPALDING_WALL_FUNCTION_MISMATCH',
      file: '0/nut',
      expected: 'nutUSpaldingWallFunction',
      actual: 'nutkWallFunction',
      detail: 'Composite Spalding wall-law verification requires continuous all-y+ `nutUSpaldingWallFunction` on wall patches in `0/nut` (valid across viscous, buffer, and log layers), not pure log-layer `nutkWallFunction`.',
    });
  }
  if (/\b(?:patchFlowRate|mass[\s-]?flow[\s-]?rate|mass[\s-]?flux[\s-]?ratio)\b/i.test(txt) && !/\b(?:patchFlowRate|surfaceFieldValue)\b/.test(fnTxt)) {
    warnings.push({
      code: 'REQ_MISSING_FLOWRATE_MONITOR',
      file: 'system/controlDict',
      detail: 'Requirement references patch/mass flow rate, but no patchFlowRate/surfaceFieldValue functionObject is configured (use `cfdriver post-add`).',
    });
  }
  if (/\b(?:centreline|centerline)\b/i.test(txt) && /\btype\s+sets\s*;/.test(fnTxt)) {
    const sampleFieldsMatch = fnTxt.match(/\bfields\s*\(([^)]*)\)/);
    if (sampleFieldsMatch && !/\bU\b/.test(sampleFieldsMatch[1])) {
      warnings.push({
        code: 'REQ_SAMPLE_MISSING_VELOCITY',
        file: 'system/sample',
        detail: 'Centerline sampling dictionary omits velocity field `U`; include `(rho p U T)` or `(p U)` for complete profile extraction.',
      });
    }
  }

  // 4) Explicit steady SIMPLE vs transient PIMPLE/PISO ddtSchemes consistency check
  const dtMatchesPre = [
    ...txt.matchAll(/(?:\bdeltaT\s*(?:=|is|of)\s*|\btime\s*step\s*(?:\(deltaT\)\s*)?(?:is|of|=)\s*)([-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?)/gi),
  ].map(m => Number(m[1])).filter(v => finite(v) && v > 0);
  const uniqDt = [...new Set(dtMatchesPre)];
  const hasAcousticMicroDt = uniqDt.length === 1 && uniqDt[0] <= 1e-3;
  const ddtBlock = (stripFoamComments(files['system/fvSchemes'] || '').match(/\bddtSchemes\s*\{([^}]*)\}/) || [])[1] || '';
  const asksSteady = !hasAcousticMicroDt && (
    /\bsteady[\s-]state\s+SIMPLE\b|\blegacy\s+(?:rho)?simpleFoam\b|\bsimpleFoam[-\s]style\b/i.test(txt) ||
    (/\b(?:perform|run|simulate)\s+(?:a|the|an)\s+steady\b/i.test(txt) && !/\b(?:transient|unsteady|PIMPLE|PISO)\b/i.test(txt))
  );
  if (asksSteady) {
    if (ddtBlock && !/\bsteadyState\b/.test(ddtBlock)) {
      mismatches.push({
        code: 'REQ_STEADY_DDT_MISMATCH',
        file: 'system/fvSchemes',
        expected: 'steadyState',
        actual: ddtBlock.trim(),
        detail: 'User requirement specifies a steady-state simulation, but ddtSchemes is not steadyState.',
      });
    }
  } else if (
    /\b(?:PIMPLE|PISO|pimpleFoam|pisoFoam|icoFoam|interFoam|buoyantFoam)\b/i.test(txt) &&
    !/\bsteady[\s-]state\b/i.test(txt) &&
    ddtBlock &&
    /\bsteadyState\b/.test(ddtBlock)
  ) {
    mismatches.push({
      code: 'REQ_TRANSIENT_DDT_MISMATCH',
      file: 'system/fvSchemes',
      expected: 'Euler or backward (transient)',
      actual: 'steadyState',
      detail: 'User requirement specifies transient PIMPLE/PISO simulation, but ddtSchemes is configured as steadyState (clone the transient tutorial or set ddtSchemes default Euler + PIMPLE in fvSolution).',
    });
  }

  // 5) Explicit time-integration horizon (`endTime`), fixed `deltaT`, and pseudo-time steadyState checks
  const isSteadyCase = /\bsteadyState\b/.test(ddtBlock);
  const hasAdjustCase = /(?:^|[\s;{])adjustTimeStep\s+(on|yes|true)\s*;/m.test(cd);
  const endMatches = [
    ...txt.matchAll(/(?:run\s+from\s+t\s*=\s*[-+0-9.eE]+\s*s?\s+to\s+t\s*=\s*|runtime\s+from\s+[-+0-9.eE]+\s+to\s+|runs?\s+from\s+(?:time\s+|t\s*=\s*)?[-+0-9.eE]+\s*s?\s+(?:to|until)\s+|runs?\s+(?:till|until)\s+(?:a\s+)?(?:final\s+time\s+of\s+)?|\bfinal\s*time\s*(?:is|of|=)\s*|\bend\s*time\s*(?:is|of|=)\s*)([-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?)/gi),
  ].map(m => Number(m[1])).filter(v => finite(v) && v > 0);
  const uniqEnd = [...new Set(endMatches)];
  const caseEnd = readScalar(cd, 'endTime');
  if (uniqEnd.length === 1 && caseEnd !== null && caseEnd > 0) {
    const reqEnd = uniqEnd[0];
    const badEnd = isSteadyCase
      ? (caseEnd < 0.95 * reqEnd)
      : (Math.abs(caseEnd - reqEnd) / reqEnd > 0.05);
    if (badEnd) {
      mismatches.push({
        code: 'REQ_ENDTIME_MISMATCH',
        file: 'system/controlDict',
        expected: reqEnd,
        actual: caseEnd,
        detail: `User requirement specifies endTime=${reqEnd}, but system/controlDict sets endTime=${caseEnd}.`,
      });
    }
  }

  const caseDt = readScalar(cd, 'deltaT');
  if (uniqDt.length === 1 && caseDt !== null && !hasAdjustCase) {
    const reqDt = uniqDt[0];
    const badDt = isSteadyCase
      ? (caseDt < 0.05 * reqDt || caseDt > 20.0 * reqDt)
      : (Math.abs(caseDt - reqDt) / reqDt > 0.05);
    if (badDt) {
      mismatches.push({
        code: 'REQ_DELTAT_MISMATCH',
        file: 'system/controlDict',
        expected: reqDt,
        actual: caseDt,
        detail: `User requirement specifies deltaT=${reqDt}, but system/controlDict sets deltaT=${caseDt}.`,
      });
    }
  }

  // 5b) Explicit physical-time output cadence (`writeInterval` in seconds) check on transient runs
  if (!isSteadyCase) {
    const wiSecMatches = [
      ...txt.matchAll(/(?:save|write|output|record)(?:[^.\n;]{0,45}?)\bevery\s+([-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?)\s*(?:s|sec|seconds)\b/gi),
      ...txt.matchAll(/\bwriteInterval\s*(?:=|is|of)\s*([-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?)\s*(?:s|sec|seconds)\b/gi),
    ].map(m => Number(m[1])).filter(v => finite(v) && v > 0);
    const uniqWiSec = [...new Set(wiSecMatches)];
    const caseWi = readScalar(cd, 'writeInterval');
    const caseWc = readWord(cd, 'writeControl') || '';
    if (uniqWiSec.length === 1 && caseWi !== null && caseWi > 0) {
      const reqWi = uniqWiSec[0];
      let effWiSec = null;
      if (/^(?:runTime|adjustable(?:RunTime)?)$/i.test(caseWc)) {
        effWiSec = caseWi;
      } else if (/^timeStep$/i.test(caseWc) && !hasAdjustCase && caseDt !== null && caseDt > 0) {
        effWiSec = caseWi * caseDt;
      }
      if (effWiSec === null || Math.abs(effWiSec - reqWi) / reqWi > 0.05) {
        mismatches.push({
          code: 'REQ_WRITE_INTERVAL_MISMATCH',
          file: 'system/controlDict',
          expected: `${reqWi} s (writeControl ${hasAdjustCase ? 'adjustableRunTime' : 'runTime'}; writeInterval ${reqWi};)`,
          actual: `${caseWc} / writeInterval=${caseWi}${effWiSec !== null ? ` (effective ${effWiSec} s)` : ''}`,
          detail: `User requirement requests saving outputs every ${reqWi} s of physical time, but system/controlDict configures writeControl=${caseWc}, writeInterval=${caseWi}.`,
        });
      }
    }
  }

  // Pseudo-time aerodynamic steady-state consistency: e.g., Ma=0.15 (U=52 m/s) with deltaT=1, endTime=500, writeControl=timeStep
  if (
    uniqDt.length === 1 &&
    uniqEnd.length === 1 &&
    uniqDt[0] >= 0.2 &&
    uniqEnd[0] / uniqDt[0] >= 100 &&
    /writeControl\s*=\s*timeStep/i.test(txt) &&
    !/\b(?:PIMPLE|PISO|pimpleFoam|pisoFoam|icoFoam|interFoam|rhoCentralFoam|shockFluid|transient|unsteady)\b/i.test(txt) &&
    ddtBlock &&
    !isSteadyCase
  ) {
    mismatches.push({
      code: 'REQ_PSEUDOTIME_NEEDS_STEADY_DDT',
      file: 'system/fvSchemes',
      expected: 'steadyState (with adjustTimeStep no)',
      actual: ddtBlock.trim(),
      detail: `Requirement specifies pseudo-time iteration controls (deltaT=${uniqDt[0]}, endTime=${uniqEnd[0]}, writeControl=timeStep), which requires 'ddtSchemes { default steadyState; }' and 'adjustTimeStep no;' rather than transient time-stepping.`,
    });
  }

  // 6) Explicit boundary value checks for inlet velocity (`0/U`) and boundary temperatures (`0/T`)
  const readPatchUniformText = (rawField, patchRegex) => {
    const bfIdx = rawField.search(/\bboundaryField\s*\{/);
    if (bfIdx < 0) return null;
    const sub = rawField.slice(bfIdx);
    for (const m of sub.matchAll(/^\s*([A-Za-z0-9_.*"-]+)\s*\{([^{}]*)\}/gm)) {
      const pName = m[1].replace(/"/g, '');
      if (pName !== 'boundaryField' && patchRegex.test(pName)) return { patch: pName, body: m[2] };
    }
    return null;
  };

  if (files['0/U']) {
    const uClean = stripFoamComments(files['0/U']);
    const uInVecM = txt.match(/inlet[^.\n]{0,60}velocity\s+(?:is|of|=)\s*\(\s*([-+0-9.eE]+)\s*,\s*([-+0-9.eE]+)\s*,\s*([-+0-9.eE]+)\s*\)\s*m\/s/i);
    const uInScalars = [
      ...txt.matchAll(/\binlet\s+velocity\s+(?:is|of|=)\s*([-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?)\s*m\/s/gi),
      ...txt.matchAll(/(?:fixed\s+)?velocity\s+of\s*([-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?)\s*m\/s\s+at\s+the\s+inlet/gi),
      ...txt.matchAll(/\bspeed\s*=\s*([-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?)\s*m\/s/gi),
    ].map(m => Number(m[1])).filter(v => finite(v) && v > 0);
    // Avoid matching multiphase fuel/air opposing jets ("velocity of fuel is 0.1 m/s and velocity of air is -0.1 m/s")
    const uniqU = uInVecM
      ? [Math.hypot(Number(uInVecM[1]), Number(uInVecM[2]), Number(uInVecM[3]))]
      : [...new Set(uInScalars)];
    if (uniqU.length === 1 && !/velocity\s+of\s+(?:fuel|air|oxidizer|gas|liquid)/i.test(txt)) {
      const reqSpeed = uniqU[0];
      const topSpeedMacro = readScalar(uClean, 'speed');
      if (topSpeedMacro !== null && /#codeStream|\$speed\b/.test(uClean)) {
        if (Math.abs(topSpeedMacro - reqSpeed) / reqSpeed > 0.05) {
          mismatches.push({
            code: 'REQ_INLET_VELOCITY_MISMATCH',
            file: '0/U',
            expected: reqSpeed,
            actual: topSpeedMacro,
            detail: `User requirement specifies speed=${reqSpeed} m/s, but 0/U defines speed=${topSpeedMacro}.`,
          });
        }
      } else {
        const pEntry = readPatchUniformText(uClean, /^(?:inlet|left|freestream|inflow)$/i);
        if (pEntry) {
          let vecM = pEntry.body.match(/uniform\s*\(\s*([-+0-9.eE]+)\s+([-+0-9.eE]+)\s+([-+0-9.eE]+)\s*\)/);
          if (!vecM && /\$internalField\b/.test(pEntry.body)) {
            vecM = uClean.match(/internalField\s+uniform\s*\(\s*([-+0-9.eE]+)\s+([-+0-9.eE]+)\s+([-+0-9.eE]+)\s*\)/);
          }
          if (vecM) {
            const actualSpeed = Math.hypot(Number(vecM[1]), Number(vecM[2]), Number(vecM[3]));
            if (actualSpeed > 0 && Math.abs(actualSpeed - reqSpeed) / reqSpeed > 0.05) {
              mismatches.push({
                code: 'REQ_INLET_VELOCITY_MISMATCH',
                file: '0/U',
                expected: reqSpeed,
                actual: Number(actualSpeed.toPrecision(6)),
                detail: `User requirement specifies inlet speed ${reqSpeed} m/s, but patch '${pEntry.patch}' in 0/U has speed ${actualSpeed.toPrecision(6)} m/s.`,
              });
            }
          }
        }
      }
    }
  }

  if (files['0/T']) {
    const tClean = stripFoamComments(files['0/T']);
    const tIntM = tClean.match(/internalField\s+uniform\s+([-+0-9.eE]+)\s*;/);
    const tInt = tIntM ? Number(tIntM[1]) : null;
    const checkTempPatch = (rePrompt, rePatch, label) => {
      const ms = [...txt.matchAll(rePrompt)].map(m => Number(m[1])).filter(v => finite(v) && v > 0);
      const uniqT = [...new Set(ms)];
      if (uniqT.length !== 1) return;
      const pEntry = readPatchUniformText(tClean, rePatch);
      if (!pEntry) return;
      const vM = pEntry.body.match(/uniform\s+([-+0-9.eE]+)\s*;/);
      const actualT = vM ? Number(vM[1]) : (/\$internalField\b/.test(pEntry.body) ? tInt : null);
      if (actualT !== null && actualT > 0 && Math.abs(actualT - uniqT[0]) / uniqT[0] > 0.04) {
        mismatches.push({
          code: 'REQ_BOUNDARY_TEMPERATURE_MISMATCH',
          file: '0/T',
          expected: uniqT[0],
          actual: actualT,
          detail: `User requirement specifies ${label} temperature ${uniqT[0]} K, but patch '${pEntry.patch}' in 0/T is set to ${actualT} K.`,
        });
      }
    };
    checkTempPatch(/\binlet\s+temperature\s*(?:is|of|=)\s*([-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?)\s*K\b/gi, /^(?:inlet|left|inflow)$/i, 'inlet');
    checkTempPatch(/\btop\s+(?:boundary\s+)?temperature\s*(?:is|of|=)\s*([-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?)\s*K\b/gi, /^top$/i, 'top');
  }

  return { ok: mismatches.length === 0, mismatches, warnings };
}
