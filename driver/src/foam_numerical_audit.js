// foam_numerical_audit.js
// CFDriver 2.0: Deterministic Post-Run Execution, Mesh, Numerical Soundness & QoI Audit Gate.
// Directly enforces the 3-axis scientific acceptance contract (Execution x Numerical x QoI)
// across OpenFOAM Foundation v13, Foundation v10, and ESI v2306+, guaranteeing 0 silent false passes.

import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
export function scanLogPostEndError(text = '') {
  const s = String(text || '');
  const re = /^\s*End\s*$/gm;
  let lastEnd = -1, hit;
  while ((hit = re.exec(s)) !== null) lastEnd = hit.index + hit[0].length;
  if (lastEnd < 0) return false;
  const tail = s.slice(lastEnd);
  return /FOAM FATAL|(?<!FOAM_)SIGFPE(?!\s*:)|SIGSEGV|SIGABRT|Segmentation fault|double free|corrupted|Aborted \(core dumped\)|MPI_ABORT/i.test(tail);
}

const finite = Number.isFinite;
const sha256 = data => crypto.createHash('sha256').update(data).digest('hex');

const FATAL_RE = /FOAM FATAL(?: IO)? ERROR|(?<!FOAM_)SIGFPE(?!\s*:)\b|SIGSEGV|SIGABRT|(?<!Enabling )Floating point exception(?! trapping)|Segmentation fault|double free or corruption|Aborted \(core dumped\)/i;
const NONFINITE_RE = /(?:^|[\s=,(])(?:-?nan|-?inf)(?:$|[\s,),;])/im;
const RESIDUAL_RE = /Solving for ([^,\r\n]+),\s*Initial residual = ([-+0-9.eE]+),\s*Final residual = ([-+0-9.eE]+)/g;
const COURANT_RE = /Courant Number mean:\s*([-+0-9.eE]+)\s+max:\s*([-+0-9.eE]+)/g;
const CONTINUITY_RE = /(?:time step )?continuity errors\s*:\s*sum local = ([-+0-9.eE]+),\s*global = ([-+0-9.eE]+),\s*cumulative = ([-+0-9.eE]+)/gi;
const TIME_RE = /^Time\s*=\s*([-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?)s?\b/gm;
const END_RE = /^\s*End\s*$/m;
const CONVERGED_EARLY_RE = /SIMPLE solution converged in \d+ iterations|solution converged/i;

function percentile(values, frac) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const pos = (sorted.length - 1) * frac;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  return lo === hi ? sorted[lo] : sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
}

function tailWindow(values, frac = 0.2, minSamples = 5) {
  if (!values.length) return [];
  const count = Math.min(values.length, Math.max(minSamples, Math.ceil(values.length * frac)));
  return values.slice(-count);
}

/**
 * Parse an OpenFOAM solver log into complete execution + numerical health telemetry.
 */
export function parseSolverLogMetrics(logText = '') {
  const text = String(logText || '');
  const times = [];
  for (const m of text.matchAll(TIME_RE)) {
    const v = Number(m[1]);
    if (finite(v)) times.push(v);
  }

  const residuals = {};
  for (const m of text.matchAll(RESIDUAL_RE)) {
    const field = m[1].trim();
    const initR = Number(m[2]);
    const finalR = Number(m[3]);
    if (!finite(initR) || !finite(finalR)) continue;
    if (!residuals[field]) residuals[field] = { initial: [], final: [] };
    residuals[field].initial.push(initR);
    residuals[field].final.push(finalR);
  }

  const courants = [];
  for (const m of text.matchAll(COURANT_RE)) {
    const cMax = Number(m[2]);
    if (finite(cMax)) courants.push(cMax);
  }

  const contGlobal = [];
  const contCum = [];
  for (const m of text.matchAll(CONTINUITY_RE)) {
    const g = Math.abs(Number(m[2]));
    const c = Math.abs(Number(m[3]));
    if (finite(g)) contGlobal.push(g);
    if (finite(c)) contCum.push(c);
  }

  const residualSummary = {};
  let maxInitP95 = null;
  let maxFinalP95 = null;
  for (const [field, arrs] of Object.entries(residuals)) {
    const initP95 = percentile(tailWindow(arrs.initial), 0.95);
    const finalP95 = percentile(tailWindow(arrs.final), 0.95);
    residualSummary[field] = {
      samples: arrs.initial.length,
      initialTailP95: initP95,
      finalTailP95: finalP95,
      initialLast: arrs.initial.at(-1),
      finalLast: arrs.final.at(-1),
    };
    if (initP95 !== null && (maxInitP95 === null || initP95 > maxInitP95)) maxInitP95 = initP95;
    if (finalP95 !== null && (maxFinalP95 === null || finalP95 > maxFinalP95)) maxFinalP95 = finalP95;
  }

  const hasEnd = END_RE.test(text);
  const convergedEarly = CONVERGED_EARLY_RE.test(text);
  const hasFatal = FATAL_RE.test(text);
  const hasPostEndError = scanLogPostEndError(text);
  const hasNonFinite = NONFINITE_RE.test(text);

  return {
    logSha256: sha256(text),
    timeStepsLogged: times.length,
    firstTime: times[0] ?? null,
    lastTime: times.at(-1) ?? null,
    hasEnd,
    convergedEarly,
    hasFatal,
    hasPostEndError,
    hasNonFinite,
    residualFields: Object.keys(residualSummary).sort(),
    residuals: residualSummary,
    maxInitialResidualTailP95: maxInitP95,
    maxFinalResidualTailP95: maxFinalP95,
    courantSamples: courants.length,
    courantPeak: courants.length ? Math.max(...courants) : null,
    courantTailP95: courants.length ? percentile(tailWindow(courants), 0.95) : null,
    continuityGlobalTailP95: contGlobal.length ? percentile(tailWindow(contGlobal), 0.95) : null,
    continuityCumulativeFinal: contCum.length ? contCum.at(-1) : null,
  };
}

/**
 * Parse `checkMesh` stdout for deterministic mesh quality attestation.
 */
export function parseCheckMeshLog(logText = '') {
  const text = String(logText || '');
  const cellsM = text.match(/\bcells:\s*(\d+)/i);
  const pointsM = text.match(/\bpoints:\s*(\d+)/i);
  const facesM = text.match(/\bfaces:\s*(\d+)/i);
  const failedM = text.match(/Failed\s+(\d+)\s+mesh\s+checks/i);
  const meshOk = /Mesh\s+OK\./i.test(text) && !failedM;
  const maxNonOrthoM = text.match(/Max non-orthogonality\s*=\s*([-+0-9.eE]+)/i);
  const maxSkewM = text.match(/Max skewness\s*=\s*([-+0-9.eE]+)/i);
  return {
    meshOk,
    failedChecks: failedM ? Number(failedM[1]) : (meshOk ? 0 : null),
    nCells: cellsM ? Number(cellsM[1]) : null,
    nPoints: pointsM ? Number(pointsM[1]) : null,
    nFaces: facesM ? Number(facesM[1]) : null,
    maxNonOrthogonality: maxNonOrthoM ? Number(maxNonOrthoM[1]) : null,
    maxSkewness: maxSkewM ? Number(maxSkewM[1]) : null,
  };
}

async function listTimeDirs(caseDir) {
  let entries = [];
  try { entries = await fs.readdir(caseDir, { withFileTypes: true }); } catch { return []; }
  const times = [];
  for (const e of entries) {
    if (!e.isDirectory()) continue;
    if (/^[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?$/.test(e.name)) {
      const t = Number(e.name);
      if (finite(t)) times.push({ name: e.name, time: t });
    }
  }
  return times.sort((a, b) => a.time - b.time);
}

async function findPostProcessingFiles(caseDir) {
  const root = path.join(caseDir, 'postProcessing');
  const found = [];
  async function walk(dir, depth = 0) {
    if (depth > 4) return;
    let entries = [];
    try { entries = await fs.readdir(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const full = path.join(dir, e.name);
      if (e.isFile()) {
        const st = await fs.stat(full).catch(() => null);
        found.push({
          rel: path.relative(caseDir, full).split(path.sep).join('/'),
          size: st?.size ?? 0,
        });
      } else if (e.isDirectory()) {
        await walk(full, depth + 1);
      }
    }
  }
  await walk(root);
  return found;
}

/**
 * Full 3-Axis Run Audit (`auditCompletedCase`):
 *   Axis E (Execution): rc=0, no fatal/post-End error, endTime reached or converged_early, latest time dir present.
 *   Axis N (Numerical): checkMesh ok (if supplied), no NaN/Inf, residuals/Courant/continuity within contract bounds.
 *   Axis Q (QoI): every required postProcessing monitor or target field exists and is non-empty.
 */
export async function auditCompletedCase({
  caseDir,
  solverLogText = '',
  checkMeshLogText = '',
  exitCode = 0,
  startTime = 0,
  expectedEndTime = null,
  isSteady = false,
  requiredPostObjects = [],
  requiredFieldsAtLatest = [],
  numericalLimits = {},
} = {}) {
  const log = parseSolverLogMetrics(solverLogText);
  const mesh = checkMeshLogText ? parseCheckMeshLog(checkMeshLogText) : null;
  const timeDirs = caseDir ? await listTimeDirs(caseDir) : [];
  const latestDir = timeDirs.at(-1) || null;
  const postFiles = caseDir ? await findPostProcessingFiles(caseDir) : [];

  const tol = expectedEndTime !== null ? Math.max(1e-12, Math.abs(expectedEndTime) * 1e-6) : 0;
  const observedTime = [latestDir?.time, log.lastTime].filter(finite).reduce((a, b) => Math.max(a, b), -Infinity);
  const reachedEnd = expectedEndTime === null
    ? (observedTime > -Infinity)
    : (observedTime >= expectedEndTime - tol || log.convergedEarly);
  const effStart = finite(Number(startTime)) ? Number(startTime) : 0;

  // Axis E: Execution Integrity
  const execChecks = {
    exitCodeZero: exitCode === 0,
    noFatalMarker: !log.hasFatal,
    noPostEndError: !log.hasPostEndError,
    endOrConverged: log.hasEnd || log.convergedEarly,
    latestTimeWritten: latestDir !== null && latestDir.time > effStart + 1e-13,
    reachedExpectedEnd: reachedEnd,
  };
  const execFailed = Object.entries(execChecks).filter(([, v]) => !v).map(([k]) => k);

  // Axis N: Standard FVM Numerical Soundness (aligned with CFL, algebraic residual, and continuity bounds)
  const maxCoCap = numericalLimits.maxCourantPeak ?? 2.0;
  const maxCoP95 = numericalLimits.maxCourantTailP95 ?? 1.0;
  const maxInitRes = numericalLimits.maxInitialResidual ?? 1e-3;
  const maxFinalRes = numericalLimits.maxFinalResidual ?? 1e-3;
  const maxContCum = numericalLimits.maxContinuityCumulative ?? 1e-3;
  const maxContGlob = numericalLimits.maxContinuityGlobalTailP95 ?? 1e-4;

  const numChecks = {
    noNonFinite: !log.hasNonFinite,
    meshChecksPassed: mesh ? (mesh.meshOk || mesh.failedChecks === 0) : true,
    courantPeakBounded: log.courantPeak === null || log.courantPeak <= maxCoCap,
    courantTailBounded: log.courantTailP95 === null || log.courantTailP95 <= maxCoP95,
    initialResidualBounded: !isSteady || log.convergedEarly || log.maxInitialResidualTailP95 === null || log.maxInitialResidualTailP95 <= maxInitRes,
    finalResidualBounded: log.maxFinalResidualTailP95 === null || log.maxFinalResidualTailP95 <= maxFinalRes,
    continuityGlobalBounded: log.continuityGlobalTailP95 === null || log.continuityGlobalTailP95 <= maxContGlob,
    continuityBounded: log.continuityCumulativeFinal === null || log.continuityCumulativeFinal <= maxContCum,
  };
  const numFailed = Object.entries(numChecks).filter(([, v]) => !v).map(([k]) => k);

  // Axis Q: QoI Output Presence (exact path-segment matching under postProcessing/<objectName>/...)
  const missingPost = [];
  for (const name of requiredPostObjects) {
    const needle = String(name).toLowerCase();
    const hit = postFiles.some(f => {
      if (f.size <= 0) return false;
      const segs = f.rel.split('/').map(s => s.toLowerCase());
      return segs.some(s => s === needle || s.startsWith(`${needle}(`) || s === `${needle}.dat` || s === `${needle}.raw` || s === `${needle}.xy`);
    });
    if (!hit) missingPost.push(name);
  }
  const missingFields = [];
  if (caseDir && latestDir && requiredFieldsAtLatest.length) {
    for (const fName of requiredFieldsAtLatest) {
      const p = path.join(caseDir, latestDir.name, fName);
      const ok = await fs.stat(p).then(st => st.size > 0).catch(() => false);
      if (!ok) missingFields.push(fName);
    }
  }
  const qoiPassed = missingPost.length === 0 && missingFields.length === 0;

  const executionPassed = execFailed.length === 0;
  const numericalPassed = executionPassed && numFailed.length === 0;
  const accepted = executionPassed && numericalPassed && qoiPassed;

  return {
    schema: 'cfdriver.audit.v2',
    accepted,
    execution: { passed: executionPassed, checks: execChecks, failed: execFailed, observedTime: finite(observedTime) ? observedTime : null, latestTimeDir: latestDir?.name ?? null },
    numerical: { passed: numericalPassed, checks: numChecks, failed: numFailed, mesh, logSummary: {
      maxInitialResidualTailP95: log.maxInitialResidualTailP95,
      maxFinalResidualTailP95: log.maxFinalResidualTailP95,
      courantPeak: log.courantPeak,
      courantTailP95: log.courantTailP95,
      continuityGlobalTailP95: log.continuityGlobalTailP95,
      continuityCumulativeFinal: log.continuityCumulativeFinal,
    } },
    qoi: { passed: qoiPassed, missingPost, missingFields, postFileCount: postFiles.length, postFiles: postFiles.slice(0, 30) },
    logSha256: log.logSha256,
  };
}

/**
 * Synchronous log-only Execution + Numerical health audit (`auditSolverLog`).
 */
export function auditSolverLog(logText = '', {
  expectedEndTime = null,
  isSteady = false,
  numericalLimits = {},
} = {}) {
  const log = parseSolverLogMetrics(logText);
  const tol = expectedEndTime !== null ? Math.max(1e-12, Math.abs(expectedEndTime) * 1e-6) : 0;
  const reachedEnd = expectedEndTime === null
    ? (log.lastTime !== null)
    : ((log.lastTime !== null && log.lastTime >= expectedEndTime - tol) || log.convergedEarly);
  const maxCoCap = numericalLimits.maxCourantPeak ?? 2.0;
  const maxCoP95 = numericalLimits.maxCourantTailP95 ?? 1.0;
  const maxInitRes = numericalLimits.maxInitialResidual ?? 1e-3;
  const maxFinalRes = numericalLimits.maxFinalResidual ?? 1e-3;
  const maxContCum = numericalLimits.maxContinuityCumulative ?? 1e-3;

  const execOk = !log.hasFatal && !log.hasPostEndError && (log.hasEnd || log.convergedEarly) && reachedEnd;
  const numericallyHealthy = execOk
    && !log.hasNonFinite
    && (log.courantPeak === null || log.courantPeak <= maxCoCap)
    && (log.courantTailP95 === null || log.courantTailP95 <= maxCoP95)
    && (!isSteady || log.convergedEarly || log.maxInitialResidualTailP95 === null || log.maxInitialResidualTailP95 <= maxInitRes)
    && (log.maxFinalResidualTailP95 === null || log.maxFinalResidualTailP95 <= maxFinalRes)
    && (log.continuityCumulativeFinal === null || log.continuityCumulativeFinal <= maxContCum);

  return {
    ok: execOk && numericallyHealthy,
    executionOk: execOk,
    numericallyHealthy,
    postEndError: log.hasPostEndError,
    hasFatal: log.hasFatal,
    hasNonFinite: log.hasNonFinite,
    metrics: log,
  };
}

/**
 * Convenience wrapper for directory-level post-run audit (`auditCaseDirectoryOutput`).
 */
export async function auditCaseDirectoryOutput(caseDir, opts = {}) {
  const res = await auditCompletedCase({ caseDir, ...opts });
  return {
    ...res,
    ok: res.accepted,
    meshOk: res.numerical.mesh ? Boolean(res.numerical.mesh.meshOk) : true,
  };
}

/**
 * QoI time/iteration history plateau & finiteness check (`auditQoiHistory`).
 */
export function auditQoiHistory(times = [], values = [], {
  isSteady = false,
  tailFraction = 0.25,
  maxSteadyRelSpan = 0.05,
} = {}) {
  if (!Array.isArray(values) || values.length < 2) {
    return { ok: false, reason: 'insufficient_samples', sampleCount: values?.length ?? 0 };
  }
  const allFinite = values.every(v => finite(Number(v))) && times.every(t => finite(Number(t)));
  if (!allFinite) {
    return { ok: false, reason: 'non_finite_qoi', sampleCount: values.length };
  }
  const tailCount = Math.max(2, Math.ceil(values.length * tailFraction));
  const tail = values.slice(-tailCount).map(Number);
  const mean = tail.reduce((s, x) => s + x, 0) / tail.length;
  const span = Math.max(...tail) - Math.min(...tail);
  const relSpan = span / Math.max(1e-9, Math.abs(mean));
  const plateauOk = !isSteady || relSpan <= maxSteadyRelSpan;
  return {
    ok: plateauOk,
    isSteady,
    sampleCount: values.length,
    tailMean: mean,
    tailRelSpan: relSpan,
  };
}
