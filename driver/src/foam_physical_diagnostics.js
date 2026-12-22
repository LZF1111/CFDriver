// foam_physical_diagnostics.js
// CFDriver 2.5 (Stage II-B): Zero-Token Post-Run Physical Sanity & Convergence Diagnostics Engine.
// Operates strictly on standard OpenFOAM solver logs, field files, and postProcessing outputs
// (<20 ms, 0 LLM tokens, zero benchmark-specific rules) to surface silent physical defects that
// pass raw `rc == 0` / `End` execution checks:
//   1) `FOAM_WARNINGS`: Unique OpenFOAM runtime warnings (e.g., invalid VOF compression schemes, ignored dicts);
//   2) `REACTING_FLAME_EXTINGUISHED`: Reacting/multicomponent solver finishing with flat isothermal field (DeltaT < 50 K);
//   3) `VOF_PHASE_SMEARING_OR_LOSS`: Severe VOF phase disappearance or interface smearing (`Min(alpha) > 0.5`);
//   4) `STEADY_FORCE_UNCONVERGED`: Unstabilized trailing forceCoeffs/forces monitor on steady SIMPLE runs;
//   5) `POSTPROCESSING_MISSING`: Explicitly requested post-processing monitors missing or empty.

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';

const finite = Number.isFinite;

function parseScalarFieldMinMax(raw) {
  const clean = String(raw || '').replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/\/\/[^\n]*/g, ' ');
  const uni = clean.match(/internalField\s+uniform\s+([-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?)\s*;/);
  if (uni) {
    const v = Number(uni[1]);
    return finite(v) ? { min: v, max: v, span: 0, count: 1 } : null;
  }
  const non = clean.match(/internalField\s+nonuniform\s+List<scalar>\s*(\d+)\s*\(([\s\S]*?)\)\s*;/);
  if (!non) return null;
  let min = Infinity, max = -Infinity, count = 0;
  for (const m of non[2].matchAll(/[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?/g)) {
    const v = Number(m[0]);
    if (!finite(v)) continue;
    if (v < min) min = v;
    if (v > max) max = v;
    count++;
  }
  return count > 0 ? { min, max, span: max - min, count } : null;
}

export function extractFoamWarnings(logText = '') {
  const text = String(logText || '');
  const seen = new Set();
  const warnings = [];
  const re = /-->\s*FOAM Warning\s*:([\s\S]{1,420}?)(?=\n\s*\n|Time\s*=|Courant\s+Number|Solving\s+for|$)/g;
  for (const m of text.matchAll(re)) {
    const snippet = m[1].replace(/\s+/g, ' ').trim().slice(0, 260);
    if (snippet && !seen.has(snippet)) {
      seen.add(snippet);
      warnings.push(snippet);
    }
  }
  return warnings;
}

export function analyzeVofLogHealth(logText = '') {
  const text = String(logText || '');
  const samples = [];
  const re = /Phase-1 volume fraction\s*=\s*([-+0-9.eE]+)\s+Min\([^)]+\)\s*=\s*([-+0-9.eE]+)\s+Max\([^)]+\)\s*=\s*([-+0-9.eE]+)/g;
  for (const m of text.matchAll(re)) {
    const mean = Number(m[1]), min = Number(m[2]), max = Number(m[3]);
    if (finite(mean) && finite(min) && finite(max)) samples.push({ mean, min, max });
  }
  if (!samples.length) return null;
  const first = samples[0];
  const last = samples.at(-1);
  const volumeDrift = Math.abs(last.mean - first.mean);
  const smeared = first.min <= 0.05 && last.min >= 0.50;
  const boundednessViolation = last.min < -0.05 || last.max > 1.05;
  return {
    sampleCount: samples.length,
    initialVolumeFraction: first.mean,
    finalVolumeFraction: last.mean,
    volumeDrift: Number(volumeDrift.toPrecision(4)),
    finalMinAlpha: last.min,
    finalMaxAlpha: last.max,
    interfaceSmearedOrExited: smeared,
    boundednessViolation,
  };
}

function analyzeForceCoeffsFile(filePath) {
  try {
    const lines = fs.readFileSync(filePath, 'utf8').split(/\r?\n/);
    const rows = [];
    for (const ln of lines) {
      const s = ln.trim();
      if (!s || s.startsWith('#')) continue;
      const nums = s.match(/[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?/g);
      if (nums && nums.length >= 4) {
        rows.push({ t: Number(nums[0]), Cm: Number(nums[1]), Cd: Number(nums[2]), Cl: Number(nums[3]) });
      }
    }
    if (rows.length < 5) return null;
    const tail = rows.slice(-Math.max(5, Math.floor(rows.length * 0.2)));
    const stats = key => {
      const vals = tail.map(r => r[key]).filter(finite);
      if (!vals.length) return null;
      const mean = vals.reduce((a, b) => a + b, 0) / vals.length;
      const sd = Math.sqrt(vals.reduce((a, v) => a + (v - mean) ** 2, 0) / vals.length);
      return { mean: Number(mean.toPrecision(5)), sd: Number(sd.toPrecision(4)), relOsc: Math.abs(mean) > 1e-6 ? Number((sd / Math.abs(mean)).toPrecision(4)) : Number(sd.toPrecision(4)) };
    };
    const cd = stats('Cd'), cl = stats('Cl'), cm = stats('Cm');
    return {
      samples: rows.length,
      lastTime: rows.at(-1).t,
      Cd: cd,
      Cl: cl,
      Cm: cm,
      stabilized: Boolean(cd && cd.relOsc <= 0.05),
    };
  } catch {
    return null;
  }
}

/**
 * Run complete zero-token post-run physical sanity diagnostics on a finished OpenFOAM case.
 */
export async function runPhysicalDiagnostics({
  caseDir,
  solver = '',
  logText = '',
  latestTimeDir = null,
  requirementText = '',
} = {}) {
  const findings = [];
  const foamWarnings = extractFoamWarnings(logText);
  if (foamWarnings.length) {
    const vofSchemeWarn = foamWarnings.find(w => /is not an interface compression scheme/i.test(w));
    if (vofSchemeWarn) {
      findings.push({
        severity: 'warning',
        code: 'VOF_NON_COMPRESSION_SCHEME_WARNING',
        detail: vofSchemeWarn,
      });
    }
  }

  // 1) VOF phase volume & smearing health
  const vofHealth = analyzeVofLogHealth(logText);
  if (vofHealth) {
    if (vofHealth.boundednessViolation) {
      findings.push({
        severity: 'error',
        code: 'VOF_ALPHA_UNBOUNDED',
        detail: `VOF alpha exceeded physical [0,1] bounds (min=${vofHealth.finalMinAlpha}, max=${vofHealth.finalMaxAlpha}).`,
      });
    }
    if (vofHealth.interfaceSmearedOrExited) {
      findings.push({
        severity: 'warning',
        code: 'VOF_INTERFACE_SMEARED_OR_EXITED',
        detail: `VOF dispersed phase vanished/smeared by final time (initial VOF=${vofHealth.initialVolumeFraction}, final VOF=${vofHealth.finalVolumeFraction}, Min(alpha)=${vofHealth.finalMinAlpha}).`,
      });
    }
  }

  // 2) Reacting-flow ignition / temperature span check
  let thermalSpan = null;
  const isReacting = /multicomponentFluid|reactingFoam|flame|combustion/i.test(`${solver} ${requirementText}`);
  if (isReacting && caseDir && latestTimeDir) {
    const tPath = path.join(caseDir, latestTimeDir, 'T');
    if (fs.existsSync(tPath)) {
      try {
        const rawT = await fsp.readFile(tPath, 'utf8');
        thermalSpan = parseScalarFieldMinMax(rawT);
        if (thermalSpan && thermalSpan.span < 50) {
          findings.push({
            severity: 'error',
            code: 'REACTING_FLAME_EXTINGUISHED',
            detail: `Reacting/combustion case finished nearly isothermal (T min=${thermalSpan.min} K, max=${thermalSpan.max} K, span=${thermalSpan.span.toFixed(2)} K < 50 K); verify ignition patch, reaction mechanism, or turbulence-chemistry coupling.`,
          });
        }
      } catch {}
    }
  }

  // 3) Force coefficients convergence check (aerodynamics / external flows)
  const forceReports = [];
  if (caseDir && fs.existsSync(path.join(caseDir, 'postProcessing'))) {
    const walk = d => {
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        const p = path.join(d, e.name);
        if (e.isDirectory()) walk(p);
        else if (/forceCoeffs|coefficient/i.test(e.name) && e.name.endsWith('.dat')) {
          const rep = analyzeForceCoeffsFile(p);
          if (rep) {
            forceReports.push({ file: path.relative(caseDir, p).split(path.sep).join('/'), ...rep });
            if (!rep.stabilized) {
              findings.push({
                severity: 'warning',
                code: 'FORCE_COEFFS_NOT_YET_STABILIZED',
                detail: `forceCoeffs Cd still oscillating in final 20% window (mean=${rep.Cd?.mean}, relOsc=${rep.Cd?.relOsc}); consider more iterations or tighter relaxation.`,
              });
            }
          }
        }
      }
    };
    walk(path.join(caseDir, 'postProcessing'));
  }

  // 4) Requested postProcessing contract check
  const reqTxt = String(requirementText || '');
  const postDir = caseDir ? path.join(caseDir, 'postProcessing') : '';
  const hasPost = Boolean(postDir && fs.existsSync(postDir));
  if (/\bforceCoeffs\b|force\s+coefficient/i.test(reqTxt) && forceReports.length === 0) {
    findings.push({
      severity: 'error',
      code: 'MISSING_FORCE_COEFFS_OUTPUT',
      detail: 'Prompt requires forceCoeffs output, but no postProcessing forceCoeffs.dat file was written.',
    });
  }
  if (/wall\s+y\+\s+verification/i.test(reqTxt) && latestTimeDir && caseDir) {
    const hasYPlus = fs.existsSync(path.join(caseDir, latestTimeDir, 'yPlus')) || (hasPost && fs.readdirSync(postDir).some(n => /yplus/i.test(n)));
    if (!hasYPlus) {
      findings.push({
        severity: 'warning',
        code: 'MISSING_YPLUS_OUTPUT',
        detail: 'Wall y+ verification requested, but no yPlus field/postProcessing output found.',
      });
    }
  }

  // 5) Stagnant transient wave / shallow-water / shock evolution self-check (catches skipped setFields or frozen BCs)
  if (caseDir && latestTimeDir && /shallowWater|VoF|interFoam|shockFluid|rhoCentral/i.test(solver)) {
    for (const fld of ['h', 'alpha.water']) {
      const f0 = path.join(caseDir, '0', fld);
      const fT = path.join(caseDir, latestTimeDir, fld);
      if (fs.existsSync(f0) && fs.existsSync(fT)) {
        try {
          const s0 = parseScalarFieldMinMax(await fsp.readFile(f0, 'utf8'));
          const sT = parseScalarFieldMinMax(await fsp.readFile(fT, 'utf8'));
          if (s0 && sT && s0.span < 1e-8 && sT.span < 1e-6) {
            findings.push({
              severity: 'error',
              code: 'STAGNANT_UNINITIALIZED_TRANSIENT_FIELD',
              detail: `Field '${fld}' remained completely uniform from t=0 to t=${latestTimeDir} (span=${sT.span.toExponential(2)}); verify that 'setFields' or non-uniform initial condition was executed before running the solver.`,
            });
          }
        } catch {}
      }
    }
    if (/shallowWater/i.test(solver)) {
      const h0Path = path.join(caseDir, '0', 'h0');
      const asksTopo = /\b(?:bump|obstacle|topography|bathymetry|sill|ridge|bed\s+elevation|\bh0\b)\b/i.test(reqTxt) || fs.existsSync(path.join(caseDir, 'system', 'setFieldsDict'));
      if (asksTopo && fs.existsSync(h0Path)) {
        try {
          const sh0 = parseScalarFieldMinMax(await fsp.readFile(h0Path, 'utf8'));
          if (sh0 && sh0.span < 1e-8) {
            findings.push({
              severity: 'error',
              code: 'UNINITIALIZED_BATHYMETRY_FIELD',
              detail: `Shallow-water bathymetry field '0/h0' is completely uniform (min=${sh0.min}, max=${sh0.max}, span=0) despite requested bed topography; configure system/setFieldsDict for h0 (and free-surface h if total depth is constant) and execute setFields before shallowWaterFoam.`,
            });
          }
        } catch {}
      }
    }
  }

  // 6) Quasi-2D extruded mesh spanwise thickness vs. forceCoeffs Aref consistency check
  if (caseDir && forceReports.length > 0) {
    try {
      const bndPath = path.join(caseDir, 'constant', 'polyMesh', 'boundary');
      const ptsPath = path.join(caseDir, 'constant', 'polyMesh', 'points');
      if (fs.existsSync(bndPath) && fs.existsSync(ptsPath)) {
        const bndTxt = await fsp.readFile(bndPath, 'utf8');
        if (/\btype\s+empty\s*;/.test(bndTxt)) {
          const ptsTxt = (await fsp.readFile(ptsPath, 'utf8')).slice(0, 600000);
          let xMin = Infinity, xMax = -Infinity, yMin = Infinity, yMax = -Infinity, zMin = Infinity, zMax = -Infinity;
          for (const pm of ptsTxt.matchAll(/\(\s*([-+0-9.eE]+)\s+([-+0-9.eE]+)\s+([-+0-9.eE]+)\s*\)/g)) {
            const xv = Number(pm[1]), yv = Number(pm[2]), zv = Number(pm[3]);
            if (finite(xv)) { if (xv < xMin) xMin = xv; if (xv > xMax) xMax = xv; }
            if (finite(yv)) { if (yv < yMin) yMin = yv; if (yv > yMax) yMax = yv; }
            if (finite(zv)) { if (zv < zMin) zMin = zv; if (zv > zMax) zMax = zv; }
          }
          // In OpenFOAM, a quasi-2D extruded mesh may have its `empty` thickness along EITHER z OR y (e.g., NACA0012 in x-z plane!)
          const spanThickness = Math.min(xMax - xMin, yMax - yMin, zMax - zMin);
          const asksUnitSpan = /\bunit\s+(?:reference\s+)?span\b/i.test(reqTxt);
          if (!asksUnitSpan && finite(spanThickness) && spanThickness > 1e-6 && Math.abs(spanThickness - 1.0) > 0.05) {
            for (const fnRel of ['system/functions', 'system/controlDict', 'system/forceCoeffs']) {
              const fp = path.join(caseDir, fnRel);
              if (!fs.existsSync(fp)) continue;
              const rawFn = await fsp.readFile(fp, 'utf8');
              const lRefM = rawFn.match(/\blRef\s+([-+0-9.eE]+)\s*;/);
              const aRefM = rawFn.match(/\bAref\s+([-+0-9.eE]+)\s*;/);
              if (lRefM && aRefM) {
                const lRef = Number(lRefM[1]), aRef = Number(aRefM[1]);
                if (lRef > 0 && Math.abs(aRef - lRef) / lRef < 0.02) {
                  findings.push({
                    severity: 'warning',
                    code: 'QUASI2D_FORCECOEFFS_AREF_SPAN_NOTICE',
                    detail: `Quasi-2D mesh minimum span thickness is ${spanThickness.toPrecision(4)} m (!= 1 m), while ${fnRel} sets Aref = ${aRef} equal to lRef = ${lRef}; verify whether Aref should be lRef * span = ${(lRef * spanThickness).toPrecision(6)}.`,
                  });
                }
              }
            }
          }
        }
      }
    } catch {}
  }

  return {
    ok: !findings.some(f => f.severity === 'error'),
    foamWarningCount: foamWarnings.length,
    foamWarnings: foamWarnings.slice(0, 6),
    vofHealth,
    thermalSpan,
    forceReports,
    findings,
  };
}
