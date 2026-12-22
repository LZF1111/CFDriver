// foam_multiphase_gate.js
// Deterministic pre-launch physics verification for multiphase OpenFOAM cases (root module so
// both server/prelaunch and isolated bridge fixtures load it without depending on integrations/).
//   1) VOF capillary timestep limit (Brackbill et al., 1992):
//      dt_cap = sqrt(rho_avg * h_min^3 / (2 * pi * sigma))
//      Supports OpenFOAM.com (transportProperties / interFoam) and Foundation v11+ (physicalProperties.* / foamRun).
//   2) Multi-block + simpleGrading blockMeshDict minimum cell size estimator.
//   3) Euler-Euler gas-solid KTGF packing limit (alphaMax), drag closure, particle diameter,
//      PIMPLE nOuterCorrectors sufficiency, and gravity vector sanity check.

import fs from 'node:fs/promises';
import path from 'node:path';

function stripFoamComments(text) {
  return String(text || '')
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/\/\/[^\n]*/g, ' ');
}

function readScalar(text, key) {
  const clean = stripFoamComments(text);
  const re = new RegExp(`(?:^|[\\s;{])${key}\\s+(?:${key}\\s+)?(?:\\[[^\\]]*\\]\\s+)?([-+]?(?:\\d+\\.?\\d*|\\.\\d+)(?:[eE][-+]?\\d+)?)(?:\\s*\\[[^\\]]*\\])?\\s*;`, 'm');
  const m = clean.match(re);
  if (!m) return null;
  const v = Number(m[1]);
  return Number.isFinite(v) ? v : null;
}

function readWord(text, key) {
  const clean = stripFoamComments(text);
  const re = new RegExp(`(?:^|[\\s;{])${key}\\s+([A-Za-z0-9_.-]+)\\s*;`, 'm');
  const m = clean.match(re);
  return m ? m[1] : null;
}

function dist3(a, b) {
  const dx = a[0] - b[0], dy = a[1] - b[1], dz = a[2] - b[2];
  return Math.hypot(dx, dy, dz);
}

/**
 * Minimum cell width along a graded edge of length L, N cells, simpleGrading expansion ratio g.
 * OpenFOAM defines g = width_last / width_first; for N > 1 and |g| != 1, r = R^(1/(N-1)) where R = max(|g|, 1/|g|),
 * so w_min = L * (r - 1) / (r^N - 1).
 */
function minGradedSpacing(length, nCells, grading = 1) {
  if (!(length > 0) || !(nCells >= 1)) return null;
  if (nCells === 1) return length;
  const g = Number(grading);
  if (!Number.isFinite(g) || g <= 0 || Math.abs(g - 1) < 1e-9) return length / nCells;
  const R = g >= 1 ? g : 1 / g;
  const r = Math.pow(R, 1 / (nCells - 1));
  const denom = Math.pow(r, nCells) - 1;
  if (!(denom > 0) || !Number.isFinite(denom)) return length / nCells;
  return (length * (r - 1)) / denom;
}

/**
 * Estimate total cell count across all hex blocks in an OpenFOAM blockMeshDict.
 */
export function estimateBlockMeshCells(blockMeshText) {
  const clean = stripFoamComments(blockMeshText);
  const bBlock = /blocks\s*\(([\s\S]*?)\)\s*;/.exec(clean);
  if (!bBlock) return null;
  const hexRe = /hex\s*\(\s*\d+\s+\d+\s+\d+\s+\d+\s+\d+\s+\d+\s+\d+\s+\d+\s*\)\s*\(\s*(\d+)\s+(\d+)\s+(\d+)\s*\)/g;
  let total = 0;
  let count = 0;
  for (const m of bBlock[1].matchAll(hexRe)) {
    const nx = Number(m[1]), ny = Number(m[2]), nz = Number(m[3]);
    if (nx > 0 && ny > 0 && nz > 0) {
      total += nx * ny * nz;
      count++;
    }
  }
  return count > 0 ? total : null;
}

/**
 * Estimate total cells from an OpenFOAM polyMesh/owner header note (e.g., nCells: 11200).
 */
export function parsePolyMeshOwnerCells(ownerText) {
  const m = /nCells\s*:\s*(\d+)/.exec(String(ownerText || '').slice(0, 4096));
  if (!m) return null;
  const n = Number(m[1]);
  return Number.isInteger(n) && n > 0 ? n : null;
}

/**
 * Gas-solid fluidization regime telemetry: Archimedes number, Wen-Yu (1966) u_mf, and Geldart (1973) group.
 */
export function classifyFluidizationRegime({ dp, rhoS, rhoG = 1.18, muG = 1.7894e-5, g = 9.81 } = {}) {
  const d = Number(dp), rs = Number(rhoS), rg = Number(rhoG), mu = Number(muG), grav = Number(g);
  if (![d, rs, rg, mu, grav].every(v => Number.isFinite(v) && v > 0) || rs <= rg) return null;
  const dRho = rs - rg;
  const Ar = (d * d * d * rg * dRho * grav) / (mu * mu);
  const ReMf = Math.sqrt(33.7 * 33.7 + 0.0408 * Ar) - 33.7;
  const uMf = (ReMf * mu) / (rg * d);
  let geldartGroup = 'B';
  const dAB = 0.225 / dRho;          // Geldart (1973) A-B boundary (m)
  const dBD = Math.sqrt(1e-3 / dRho); // Geldart (1973) B-D boundary (m)
  if (d < 2.0e-5) geldartGroup = 'C';
  else if (d < dAB) geldartGroup = 'A';
  else if (d >= dBD) geldartGroup = 'D';
  return {
    geldartGroup,
    archimedesNumber: Number(Ar.toPrecision(4)),
    uMfWenYu_m_s: Number(uMf.toPrecision(4)),
  };
}

/**
 * Brackbill et al. (1992) capillary time-step stability limit:
 *   dt_cap = safetyFactor * sqrt(rho_avg * h^3 / (2 * pi * sigma))
 * where rho_avg = (rho1 + rho2) / 2.
 */
export function computeCapillaryLimit({ rho1, rho2, sigma, dx, safetyFactor = 1.0 }) {
  const r1 = Number(rho1), r2 = Number(rho2), s = Number(sigma), h = Number(dx), sf = Number(safetyFactor);
  if (![r1, r2, s, h, sf].every(v => Number.isFinite(v) && v > 0)) return null;
  const rhoAvg = 0.5 * (r1 + r2);
  return sf * Math.sqrt((rhoAvg * h * h * h) / (2 * Math.PI * s));
}

/**
 * Estimate minimum cell spacing h across all hex blocks in an OpenFOAM blockMeshDict.
 * Handles multi-block meshes, convertToMeters/scale, negative coordinates, and simpleGrading.
 */
export function estimateBlockMeshDx(blockMeshText) {
  const clean = stripFoamComments(blockMeshText);
  const scale = readScalar(clean, 'convertToMeters') ?? readScalar(clean, 'scale') ?? 1.0;

  const vBlock = /vertices\s*\(([\s\S]*?)\)\s*;/.exec(clean);
  const bBlock = /blocks\s*\(([\s\S]*?)\)\s*;/.exec(clean);
  if (!vBlock || !bBlock) return null;

  const pts = [];
  for (const m of vBlock[1].matchAll(/\(\s*([-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?)\s+([-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?)\s+([-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?)\s*\)/g)) {
    pts.push([Number(m[1]) * scale, Number(m[2]) * scale, Number(m[3]) * scale]);
  }
  if (pts.length < 8) return null;

  const hexRe = /hex\s*\(\s*(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s*\)\s*\(\s*(\d+)\s+(\d+)\s+(\d+)\s*\)(?:\s*simpleGrading\s*\(\s*([-+]?[\d.eE+]+)\s+([-+]?[\d.eE+]+)\s+([-+]?[\d.eE+]+)\s*\))?/g;
  const spacings = [];
  for (const m of bBlock[1].matchAll(hexRe)) {
    const idx = [1, 2, 3, 4, 5, 6, 7, 8].map(i => Number(m[i]));
    if (idx.some(i => i < 0 || i >= pts.length)) continue;
    const nx = Number(m[9]), ny = Number(m[10]), nz = Number(m[11]);
    const gx = m[12] != null ? Number(m[12]) : 1;
    const gy = m[13] != null ? Number(m[13]) : 1;
    const gz = m[14] != null ? Number(m[14]) : 1;
    // OpenFOAM hex vertex convention: x along 0->1, y along 0->3, z along 0->4
    const lx = dist3(pts[idx[0]], pts[idx[1]]);
    const ly = dist3(pts[idx[0]], pts[idx[3]]);
    const lz = dist3(pts[idx[0]], pts[idx[4]]);
    if (nx > 1 && lx > 0) spacings.push(minGradedSpacing(lx, nx, gx));
    if (ny > 1 && ly > 0) spacings.push(minGradedSpacing(ly, ny, gy));
    if (nz > 1 && lz > 0) spacings.push(minGradedSpacing(lz, nz, gz));
  }
  const valid = spacings.filter(v => Number.isFinite(v) && v > 0);
  return valid.length ? Math.min(...valid) : null;
}

/**
 * Parse phase densities and surface tension sigma from OpenFOAM transportProperties
 * (or combined physicalProperties.* + phaseProperties text).
 */
export function parseVofTransport(transportText) {
  const clean = stripFoamComments(transportText);
  const sigma = readScalar(clean, 'sigma');
  const rhos = [];
  for (const m of clean.matchAll(/(?:^|[\s;{])rho\s+(?:rho\s+)?(?:\[[^\]]*\]\s+)?([-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?)\s*;/gm)) {
    const v = Number(m[1]);
    if (Number.isFinite(v) && v > 0) rhos.push(v);
  }
  return {
    sigma,
    rho1: rhos[0] ?? null,
    rho2: rhos[1] ?? null,
  };
}

export function checkVofCapillary({ controlDictText = '', transportText = '', blockMeshText = '', dx = null, strict = true } = {}) {
  const issues = [];
  const warnings = [];
  const facts = {};

  const { sigma, rho1, rho2 } = parseVofTransport(transportText);
  const h = (Number.isFinite(Number(dx)) && Number(dx) > 0) ? Number(dx) : estimateBlockMeshDx(blockMeshText);
  if (sigma != null) facts.sigma = sigma;
  if (rho1 != null && rho2 != null) { facts.rho1 = rho1; facts.rho2 = rho2; }
  if (h != null) facts.minCellSizeM = Number(h.toPrecision(5));

  const dtCap = computeCapillaryLimit({ rho1, rho2, sigma, dx: h, safetyFactor: 1.0 });
  if (dtCap == null) return { issues, warnings, facts };
  facts.capillaryDtLimit = Number(dtCap.toPrecision(4));

  const cleanCtrl = stripFoamComments(controlDictText);
  const adj = /(?:^|[\s;{}])adjustTimeStep\s+(on|yes|true)\s*;/m.test(cleanCtrl);
  const deltaT = readScalar(cleanCtrl, 'deltaT');
  const maxDeltaT = readScalar(cleanCtrl, 'maxDeltaT');
  if (deltaT != null) facts.deltaT = deltaT;
  if (maxDeltaT != null) facts.maxDeltaT = maxDeltaT;

  const target = strict ? issues : warnings;
  if (deltaT == null || deltaT <= 0) {
    target.push('VOF initial deltaT is missing or non-positive; capillary stability cannot be verified.');
  } else if (adj && deltaT > dtCap * 1.05) {
    target.push(`VOF initial deltaT=${deltaT} s exceeds the Brackbill limit ${dtCap}; a small maxDeltaT alone does not bound the initial step.`);
  }
  if (adj) {
    if (maxDeltaT == null) {
      target.push(`VOF 表面张力主导算例开启了 adjustTimeStep，但未设置 maxDeltaT；按 Brackbill 毛细时间步准则 Δt_cap ≈ ${dtCap.toExponential(2)} s（h=${h.toPrecision(4)} m, σ=${sigma}），仅靠 Courant 数容易导致气泡速度系统性偏慢。请显式设置 maxDeltaT ≤ ${dtCap.toExponential(2)};`);
    } else if (maxDeltaT > dtCap * 1.05) {
      target.push(`VOF maxDeltaT=${maxDeltaT} s 超过 Brackbill 毛细时间步上限 Δt_cap ≈ ${dtCap.toExponential(2)} s（h=${h.toPrecision(4)} m, σ=${sigma}），建议下调 maxDeltaT 防止表面张力显式失稳或速度偏差。`);
    }
  } else if (deltaT != null && deltaT > dtCap * 1.05) {
    target.push(`VOF 固定步长 deltaT=${deltaT} s 超过 Brackbill 毛细时间步上限 Δt_cap ≈ ${dtCap.toExponential(2)} s（h=${h.toPrecision(4)} m, σ=${sigma}）。`);
  }

  return { issues, warnings, facts };
}

export function checkTwoFluidGasLiquid({ phasePropertiesText = '', blockMeshText = '' } = {}) {
  const issues = [];
  const warnings = [];
  const facts = {};
  const cleanPhase = stripFoamComments(phasePropertiesText);
  if (!cleanPhase.trim()) return { issues, warnings, facts };

  const isGasLiquid = /phases\s*\(\s*(?:air|gas|co2|o2|n2)\s+(?:water|liquid|oil)\s*\)|phases\s*\(\s*(?:water|liquid|oil)\s+(?:air|gas|co2|o2|n2)\s*\)/i.test(cleanPhase);
  if (!isGasLiquid) return { issues, warnings, facts };

  facts.eulerRegime = 'gas_liquid_bubble_column';
  const d0 = readScalar(cleanPhase, 'd0');
  const d = readScalar(cleanPhase, 'd');
  const db = d0 ?? d;
  if (db != null) {
    facts.bubbleDiameterM = db;
    if (db <= 0 || db > 0.05) {
      issues.push(`气液鼓泡塔气泡直径 d=${db} m 超出物理合理范围 (0, 0.05] m。`);
    }
  }

  // Extract balanced (...) or {...} block for interphase closures (drag, lift, virtualMass)
  const hasNonEmptyClosure = name => {
    const m = new RegExp(`\\b${name}\\s*([\\(\\{])`, 'm').exec(cleanPhase);
    if (!m) return false;
    const open = m[1], close = open === '(' ? ')' : '}';
    let depth = 0;
    let body = '';
    for (let i = m.index + m[0].length - 1; i < cleanPhase.length; i++) {
      const ch = cleanPhase[i];
      if (ch === open) depth++;
      else if (ch === close) {
        depth--;
        if (depth === 0) {
          body = cleanPhase.slice(m.index + m[0].length, i).trim();
          break;
        }
      }
    }
    return body.length > 0 && !/^\s*type\s+none\s*;?\s*$/i.test(body);
  };

  facts.hasDragClosure = hasNonEmptyClosure('drag');
  facts.hasLiftClosure = hasNonEmptyClosure('lift');
  facts.hasVirtualMassClosure = hasNonEmptyClosure('virtualMass');

  if (!facts.hasLiftClosure) {
    warnings.push('气液鼓泡塔 phaseProperties 中 lift 升力闭合为空或缺失（如 OpenFOAM 默认教程的 lift ();）：横向气泡羽流展宽与中心线液速剖面将显著失真，建议启用 constantCoefficient (Cl 0.5) 或 Tomiyama 升力模型。');
  }
  if (!facts.hasVirtualMassClosure) {
    warnings.push('气液鼓泡塔 phaseProperties 中 virtualMass 虚拟质量力闭合为空或缺失，瞬态气泡加速稳定性与羽流摆动频率可能失真（推荐 Cvm 0.5）。');
  }

  // Check whether a bubble column mesh was collapsed to 2D (nz=1 or type empty)
  const cleanBm = stripFoamComments(blockMeshText);
  if (cleanBm.trim()) {
    const hexRe = /hex\s*\(\s*\d+\s+\d+\s+\d+\s+\d+\s+\d+\s+\d+\s+\d+\s+\d+\s*\)\s*\(\s*(\d+)\s+(\d+)\s+(\d+)\s*\)/g;
    const dims = [...cleanBm.matchAll(hexRe)].map(m => [Number(m[1]), Number(m[2]), Number(m[3])]);
    if (dims.length) {
      const collapsed2D = dims.every(([nx, ny, nz]) => nx === 1 || ny === 1 || nz === 1) || /\btype\s+empty\s*;/.test(cleanBm);
      facts.meshDimensionality = collapsed2D ? '2D' : '3D';
      if (collapsed2D) {
        warnings.push('气液鼓泡塔网格检测到单层/empty 2D 降维（如 OpenFOAM 默认教程 nz=1）：真实 3D 方形/圆形鼓泡塔的三维螺旋羽流摆动将被破坏，若用于 3D 基准（如 Deen 2001）请恢复全三维网格。');
      }
    }
  }

  return { issues, warnings, facts };
}

export function checkTwoFluidGasSolid({ phasePropertiesText = '', fvSolutionText = '', controlDictText = '', gText = '' } = {}) {
  const issues = [];
  const warnings = [];
  const facts = {};

  const cleanPhase = stripFoamComments(phasePropertiesText);
  if (cleanPhase.trim()) {
    const alphaMax = readScalar(cleanPhase, 'alphaMax');
    const diam = readScalar(cleanPhase, 'd');
    const hasDrag = /\bdrag\s*[\(\{]/.test(cleanPhase);
    if (alphaMax != null) {
      facts.alphaMax = alphaMax;
      if (alphaMax < 0.45 || alphaMax > 0.74) {
        issues.push(`欧拉双流体颗粒最大堆积固含率 alphaMax=${alphaMax} 超出物理合理区间 [0.45, 0.74]，请核对 phaseProperties。`);
      }
    }
    if (diam != null) {
      facts.particleDiameterM = diam;
      if (diam <= 0 || diam > 0.1) {
        issues.push(`相粒径 d=${diam} m 异常（应为正值且单位为米，如 0.3 mm 应写 3e-4）。`);
      }
    }
    if (!hasDrag) {
      warnings.push('phaseProperties 中未检测到显式 drag { ... } 相间曳力闭合块，请确认曳力模型配置。');
    }
  }

  const cleanSol = stripFoamComments(fvSolutionText);
  if (cleanSol.trim()) {
    const nOuter = readScalar(cleanSol, 'nOuterCorrectors');
    if (nOuter != null) {
      facts.nOuterCorrectors = nOuter;
      if (nOuter < 2) {
        warnings.push(`多相欧拉求解器 PIMPLE nOuterCorrectors=${nOuter} < 2：经流化床标定，将 nOuterCorrectors 降至 1 虽可提速但会导致压降显著偏离理论值（如偏差 >8%），建议 ≥ 3。`);
      }
    }
  }

  const cleanG = stripFoamComments(gText);
  if (cleanG.trim()) {
    const gm = /value\s*\(\s*([-+]?[\d.eE+]+)\s+([-+]?[\d.eE+]+)\s+([-+]?[\d.eE+]+)\s*\)/.exec(cleanG);
    if (gm) {
      const gMag = Math.hypot(Number(gm[1]), Number(gm[2]), Number(gm[3]));
      facts.gravityMagnitude = Number(gMag.toPrecision(4));
      if (gMag < 1e-6) {
        warnings.push('constant/g 重力加速度模长为 0，重力驱动流化床/鼓泡塔将无法形成静压降与流化态。');
      }
    }
  }

  const app = readWord(controlDictText, 'application');
  const solverMod = readWord(controlDictText, 'solver');
  if (app || solverMod) facts.multiphaseSolver = solverMod ? `${app}:${solverMod}` : app;
  return { issues, warnings, facts };
}

async function readIfExists(filePath) {
  try { return await fs.readFile(filePath, 'utf8'); } catch { return ''; }
}

async function readVofPropertiesBundle(casePath) {
  const tp = await readIfExists(path.join(casePath, 'constant', 'transportProperties'));
  if (tp.trim()) return tp;
  // OpenFOAM Foundation v11/v12 layout: constant/phaseProperties (sigma) + constant/physicalProperties.<phase> (rho)
  const parts = [];
  const pp = await readIfExists(path.join(casePath, 'constant', 'phaseProperties'));
  if (pp.trim()) parts.push(pp);
  try {
    const entries = (await fs.readdir(path.join(casePath, 'constant'))).sort();
    for (const name of entries) {
      if (/^physicalProperties\.[A-Za-z0-9_.-]+$/.test(name)) {
        parts.push(await readIfExists(path.join(casePath, 'constant', name)));
      }
    }
  } catch {}
  return parts.join('\n');
}

/**
 * Case-level multiphase physics pre-launch check.
 * Auto-detects VOF (interFoam/interIsoFoam/compressibleInterFoam/foamRun+incompressibleVoF)
 * and Euler-Euler (twoPhaseEulerFoam/reactingTwoPhaseEulerFoam/multiphaseEulerFoam/foamRun+multiphaseEuler).
 */
export async function checkMultiphaseCase(casePath, options = {}) {
  const out = { issues: [], warnings: [], facts: {} };
  if (!casePath) return out;

  const ctrl = await readIfExists(path.join(casePath, 'system', 'controlDict'));
  const solver = String(options.program || readWord(ctrl, 'application') || '');
  const solverModule = String(options.solverModule || readWord(ctrl, 'solver') || '');
  const tag = `${solver} ${solverModule}`;

  const isVof = /\b(?:compressible)?inter[A-Za-z0-9]*Foam\b/i.test(tag) || /\b(?:incompressible|compressible)VoF\b/i.test(tag);
  const isEuler = /\b(?:twoPhase|multiphase|reactingTwoPhase)EulerFoam\b/i.test(tag) || /\bmultiphaseEuler\b/i.test(tag);

  if (isVof) {
    const transport = await readVofPropertiesBundle(casePath);
    const blockMesh = await readIfExists(path.join(casePath, 'system', 'blockMeshDict'));
    const r = checkVofCapillary({
      controlDictText: ctrl,
      transportText: transport,
      blockMeshText: blockMesh,
      dx: options.dx ?? null,
      strict: options.strict !== false,
    });
    out.issues.push(...r.issues);
    out.warnings.push(...r.warnings);
    Object.assign(out.facts, r.facts);
  }

  if (isEuler) {
    const phaseProps = await readIfExists(path.join(casePath, 'constant', 'phaseProperties'));
    const fvSol = await readIfExists(path.join(casePath, 'system', 'fvSolution'));
    const gText = await readIfExists(path.join(casePath, 'constant', 'g'));
    const blockMesh = await readIfExists(path.join(casePath, 'system', 'blockMeshDict'));
    const r = checkTwoFluidGasSolid({
      phasePropertiesText: phaseProps,
      fvSolutionText: fvSol,
      controlDictText: ctrl,
      gText,
    });
    out.issues.push(...r.issues);
    out.warnings.push(...r.warnings);
    Object.assign(out.facts, r.facts);
    const rGL = checkTwoFluidGasLiquid({
      phasePropertiesText: phaseProps,
      blockMeshText: blockMesh,
    });
    out.issues.push(...rGL.issues);
    out.warnings.push(...rGL.warnings);
    Object.assign(out.facts, rGL.facts);
    // Optional Geldart & Wen-Yu u_mf regime telemetry from constant/thermophysicalProperties.*
    if (r.facts.particleDiameterM) {
      let rhoS = null, rhoG = 1.18, muG = 1.7894e-5;
      try {
        const cEntries = (await fs.readdir(path.join(casePath, 'constant'))).sort();
        for (const name of cEntries) {
          if (!/^thermophysicalProperties\./.test(name)) continue;
          const t = await readIfExists(path.join(casePath, 'constant', name));
          const rhoVal = readScalar(t, 'rho');
          const muVal = readScalar(t, 'mu');
          if (/(?:particle|solid|sand|glass|catalyst)/i.test(name) && rhoVal != null && rhoVal > 100) rhoS = rhoVal;
          else if (/(?:air|gas|vap)/i.test(name)) {
            if (rhoVal != null && rhoVal > 0 && rhoVal < 50) rhoG = rhoVal;
            if (muVal != null && muVal > 1e-7 && muVal < 1e-2) muG = muVal;
          }
        }
      } catch {}
      if (rhoS != null) {
        const reg = classifyFluidizationRegime({
          dp: r.facts.particleDiameterM,
          rhoS,
          rhoG,
          muG,
          g: r.facts.gravityMagnitude || 9.81,
        });
        if (reg) Object.assign(out.facts, reg);
      }
    }
  }

  return out;
}
