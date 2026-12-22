// Continuous physical-time statistics, multi-port alignment and autocorrelation-based
// statistical sufficiency for unsteady multiphase CFD signals.
// All moments and regressions integrate the exact piecewise-linear trajectory on a
// fully covered physical-time interval, making results invariant to output cadence.

const finite = Number.isFinite;

function validateSeries(times, values) {
  if (!Array.isArray(times) || !Array.isArray(values) || values.length !== times.length || times.length < 2) {
    throw new RangeError('Time and signal arrays must have identical length >= 2');
  }
  for (let i = 0; i < times.length; i++) {
    if (!finite(times[i]) || !finite(values[i]) || (i > 0 && times[i] <= times[i - 1])) {
      throw new RangeError('Time and signal values must be finite, with strictly increasing time');
    }
  }
}

function slackFor(start, end) {
  return 32 * Number.EPSILON * Math.max(1, Math.abs(start), Math.abs(end));
}

function interpolateAt(times, values, idx, t) {
  const t0 = times[idx - 1], t1 = times[idx];
  return values[idx - 1] + (values[idx] - values[idx - 1]) * ((t - t0) / (t1 - t0));
}

// Integrals of a piecewise linear signal on a covered physical-time interval.
// The second, centred pass avoids cancellation when a large offset carries a small fluctuation.
export function timeMoments(times, values, start = times[0], end = times.at(-1)) {
  if (!Array.isArray(times) || !Array.isArray(values) || values.length !== times.length || times.length < 2 ||
      !finite(start) || !finite(end) || end <= start) {
    throw new RangeError('Time samples do not cover the requested interval');
  }
  const eps = slackFor(start, end);
  if (start < times[0] - eps || end > times.at(-1) + eps) {
    throw new RangeError('Time samples do not cover the requested interval');
  }
  const sClamped = Math.max(start, times[0]);
  const eClamped = Math.min(end, times.at(-1));
  if (!(eClamped > sClamped)) throw new RangeError('Time samples do not cover the requested interval');

  const segments = [];
  let integral = 0;
  for (let i = 0; i < times.length; i++) {
    if (!finite(times[i]) || !finite(values[i]) || (i > 0 && times[i] <= times[i - 1])) {
      throw new RangeError('Time and signal values must be finite, with strictly increasing time');
    }
    if (!i) continue;
    const previous = times[i - 1];
    const left = Math.max(sClamped, previous), right = Math.min(eClamped, times[i]);
    if (right <= left) continue;
    const a = interpolateAt(times, values, i, left);
    const b = interpolateAt(times, values, i, right);
    const duration = right - left;
    integral += duration * (a + b) / 2;
    segments.push([duration, a, b]);
  }
  const duration = eClamped - sClamped;
  const mean = integral / duration;
  let squaredIntegral = 0;
  for (const [dt, left, right] of segments) {
    const a = left - mean, b = right - mean;
    squaredIntegral += dt * (a * a + a * b + b * b) / 3;
  }
  const variance = Math.max(0, squaredIntegral / duration);
  const standardDeviation = Math.sqrt(variance);
  if (!finite(mean) || !finite(standardDeviation)) throw new RangeError('Non-finite time integral');
  return { start: sClamped, end: eClamped, duration, mean, variance, standardDeviation, cv: mean === 0 ? null : standardDeviation / Math.abs(mean) };
}

// Exact continuous-time OLS linear regression of a piecewise-linear signal on [start, end].
export function timeRegression(times, values, start = times[0], end = times.at(-1)) {
  const m = timeMoments(times, values, start, end);
  const tBar = 0.5 * (m.start + m.end);
  let covInt = 0;
  for (let i = 1; i < times.length; i++) {
    const left = Math.max(m.start, times[i - 1]);
    const right = Math.min(m.end, times[i]);
    if (right <= left) continue;
    const dt = right - left;
    const u0 = left - tBar, u1 = right - tBar;
    const v0 = interpolateAt(times, values, i, left) - m.mean;
    const v1 = interpolateAt(times, values, i, right) - m.mean;
    covInt += (dt / 6) * (2 * u0 * v0 + u0 * v1 + u1 * v0 + 2 * u1 * v1);
  }
  const varT = (m.duration * m.duration) / 12;
  const slope = varT > 0 ? (covInt / m.duration) / varT : 0;
  const totalChange = slope * m.duration;
  const relativeTrend = m.mean === 0 ? null : Math.abs(totalChange) / Math.abs(m.mean);
  return { start: m.start, end: m.end, duration: m.duration, mean: m.mean, slope, totalChange, relativeTrend };
}

// Enforce full physical-time coverage and maximum sampling gap on a single series.
export function checkWindowCoverage(times, { start, end, maxGap = Infinity } = {}) {
  if (!Array.isArray(times) || times.length < 2) return { ok: false, reason: '少于 2 个时间样本' };
  if (!finite(start) || !finite(end) || !(end > start)) return { ok: false, reason: '时间窗参数无效' };
  const eps = slackFor(start, end);
  for (let i = 0; i < times.length; i++) {
    if (!finite(times[i])) return { ok: false, reason: '存在非有限时间戳' };
    if (i > 0 && times[i] <= times[i - 1]) return { ok: false, reason: '时间戳非严格单调递增' };
  }
  if (times[0] > start + eps || times.at(-1) < end - eps) {
    return { ok: false, reason: `序列 [${times[0]}, ${times.at(-1)}] 未完整覆盖窗口 [${start}, ${end}]` };
  }
  let maxObservedGap = 0;
  let insideCount = 0;
  for (let i = 0; i < times.length; i++) {
    if (times[i] >= start - eps && times[i] <= end + eps) insideCount++;
    if (i > 0 && times[i] > start + eps && times[i - 1] < end - eps) {
      const gap = times[i] - times[i - 1];
      if (gap > maxObservedGap) maxObservedGap = gap;
      if (finite(maxGap) && maxGap > 0 && gap > maxGap + eps) {
        return { ok: false, reason: `窗口内采样间隔 ${gap} 超过允许上限 ${maxGap}`, maxObservedGap, insideCount };
      }
    }
  }
  return { ok: true, maxObservedGap, insideCount };
}

function normalizePort(entry) {
  if (Array.isArray(entry)) {
    return { times: entry.map(r => r[0]), values: entry.map(r => r[1]) };
  }
  if (entry && Array.isArray(entry.times) && Array.isArray(entry.values)) {
    return entry;
  }
  throw new RangeError('Invalid port series format');
}

function evalPiecewise(times, values, queryTimes) {
  const out = new Array(queryTimes.length);
  let idx = 1;
  for (let q = 0; q < queryTimes.length; q++) {
    const t = queryTimes[q];
    while (idx < times.length - 1 && times[idx] < t) idx++;
    if (t <= times[0]) out[q] = values[0];
    else if (t >= times.at(-1)) out[q] = values.at(-1);
    else out[q] = interpolateAt(times, values, idx, t);
  }
  return out;
}

// Combine independently sampled pressure ports on the exact union of knots in [start, end].
export function alignMultiPortSeries(ports, weights, { start, end, maxGap = Infinity } = {}) {
  if (!ports || !weights || typeof ports !== 'object' || typeof weights !== 'object') {
    throw new RangeError('Ports and weights must be objects');
  }
  const names = Object.keys(weights);
  if (!names.length || names.length !== Object.keys(ports).length || names.some(k => !(k in ports))) {
    throw new RangeError('Missing pressure port or mismatched weight keys');
  }
  let posSum = 0, negSum = 0;
  for (const name of names) {
    const w = weights[name];
    if (!finite(w)) throw new RangeError(`Non-finite weight for ${name}`);
    if (w > 0) posSum += w;
    else if (w < 0) negSum += w;
  }
  if (Math.abs(posSum - 1) > 1e-10 || Math.abs(negSum + 1) > 1e-10) {
    throw new RangeError('Inlet and outlet weights must each normalise to unity (+1 and -1)');
  }
  if (!finite(start) || !finite(end) || !(end > start)) {
    throw new RangeError('Invalid physical-time window');
  }

  const normalized = {};
  const knotSet = [start, end];
  let minSamples = Infinity;
  let maxObservedGap = 0;
  const eps = slackFor(start, end);

  for (const name of names) {
    const s = normalizePort(ports[name]);
    validateSeries(s.times, s.values);
    const cov = checkWindowCoverage(s.times, { start, end, maxGap });
    if (!cov.ok) throw new RangeError(`${name}: ${cov.reason}`);
    if (cov.insideCount < minSamples) minSamples = cov.insideCount;
    if (cov.maxObservedGap > maxObservedGap) maxObservedGap = cov.maxObservedGap;
    normalized[name] = s;
    for (let i = 0; i < s.times.length; i++) {
      if (s.times[i] > start + eps && s.times[i] < end - eps) knotSet.push(s.times[i]);
    }
  }

  knotSet.sort((a, b) => a - b);
  const knots = [knotSet[0]];
  for (let i = 1; i < knotSet.length; i++) {
    if (knotSet[i] - knots.at(-1) > eps) knots.push(knotSet[i]);
  }
  if (knots.at(-1) < end) knots[knots.length - 1] = end;

  const combined = new Array(knots.length).fill(0);
  for (const name of names) {
    const w = weights[name];
    const interp = evalPiecewise(normalized[name].times, normalized[name].values, knots);
    for (let i = 0; i < knots.length; i++) combined[i] += w * interp[i];
  }
  return { times: knots, values: combined, start, end, minSamples, maxObservedGap };
}

// Uniform physical-time resampling of a piecewise-linear trajectory on [start, end].
export function resampleUniform(times, values, start, end, dtUniform = null) {
  validateSeries(times, values);
  const duration = end - start;
  if (!(duration > 0)) throw new RangeError('Invalid resampling interval');
  let nSteps;
  if (finite(dtUniform) && dtUniform > 0) {
    nSteps = Math.max(16, Math.min(8000, Math.round(duration / dtUniform)));
  } else {
    nSteps = Math.max(64, Math.min(2000, Math.round(duration / 0.005)));
  }
  const dt = duration / nSteps;
  const grid = new Array(nSteps + 1);
  for (let i = 0; i <= nSteps; i++) grid[i] = i === nSteps ? end : start + i * dt;
  return { times: grid, values: evalPiecewise(times, values, grid), dt, n: grid.length };
}

// Geyer (1992) Initial Positive Sequence (IPS) integrated autocorrelation time estimator.
// Returns tauIntS = 0.5 * dt * max(1, 1 + 2 * sum_{k=1}^{K*} rho(k)),
// so that N_eff = T / (2 * tauIntS) = N / max(1, 1 + 2 * sum rho(k)).
export function integratedAutocorrelationTime(xs, dt) {
  const n = xs.length;
  if (n < 8 || !finite(dt) || !(dt > 0)) {
    return { tauIntS: dt / 2, nEff: Math.max(1, n), cutoffLag: 0, gamma0: 0 };
  }
  let mean = 0;
  for (let i = 0; i < n; i++) mean += xs[i];
  mean /= n;
  const centered = new Float64Array(n);
  let c0 = 0;
  for (let i = 0; i < n; i++) {
    const d = xs[i] - mean;
    centered[i] = d;
    c0 += d * d;
  }
  c0 /= n;
  if (!(c0 > 1e-30)) {
    return { tauIntS: dt / 2, nEff: n, cutoffLag: 0, gamma0: 0 };
  }

  const maxLag = Math.min(Math.floor(n / 2) - 1, Math.floor(n / 3));
  const rhoAt = lag => {
    let s = 0;
    const limit = n - lag;
    for (let i = 0; i < limit; i++) s += centered[i] * centered[i + lag];
    return (s / n) / c0; // biased ACF guarantees positive semi-definite spectrum
  };

  let sumPairs = 0;
  let prevPair = Infinity;
  let cutoffLag = 0;
  const maxPairs = Math.floor(maxLag / 2);
  for (let m = 0; m < maxPairs; m++) {
    const k0 = 2 * m;
    const r0 = k0 === 0 ? 1.0 : rhoAt(k0);
    const r1 = rhoAt(k0 + 1);
    const pair = r0 + r1;
    if (!(pair > 0)) break;
    // Initial monotone positive sequence (IMPS) prevents noisy positive bumps in tail
    const mono = Math.min(pair, prevPair);
    prevPair = mono;
    sumPairs += mono;
    cutoffLag = k0 + 1;
  }

  const factor = Math.max(1.0, -1.0 + 2.0 * sumPairs);
  const tauIntS = 0.5 * dt * factor;
  const duration = (n - 1) * dt;
  const nEff = Math.max(1.0, Math.min(n, duration / (2 * tauIntS)));
  return { tauIntS, nEff, cutoffLag, factor, gamma0: c0 };
}

export const SUFFICIENCY_PRESETS = Object.freeze({
  screening: Object.freeze({ minNeff: 25, maxRelMeanSem: 0.025, enforceCvSeWithLimit: false }),
  precision: Object.freeze({ minNeff: 25, maxRelMeanSem: 0.025, maxAbsCvSe: 0.010, enforceCvSeWithLimit: true }),
  strict: Object.freeze({ minNeff: 25, maxRelMeanSem: 0.010, enforceCvSeWithLimit: false }),
});

// Physical-time autocorrelation & margin-aware statistical-sufficiency gate.
export function statisticalSufficiency(times, values, options = {}) {
  validateSeries(times, values);
  const preset = options.mode && SUFFICIENCY_PRESETS[options.mode] ? SUFFICIENCY_PRESETS[options.mode] : {};
  const opts = { ...preset, ...options };
  const start = opts.start ?? times[0];
  const end = opts.end ?? times.at(-1);
  const moments = timeMoments(times, values, start, end);
  const regression = timeRegression(times, values, moments.start, moments.end);
  const duration = moments.duration;
  const mid = 0.5 * (moments.start + moments.end);

  const early = timeMoments(times, values, moments.start, mid);
  const late = timeMoments(times, values, mid, moments.end);
  const halfMeanRelChange = early.mean === 0 ? null : Math.abs(late.mean - early.mean) / Math.abs(early.mean);
  const halfCvAbsChange = early.cv === null || late.cv === null ? null : Math.abs(late.cv - early.cv);

  const uni = resampleUniform(times, values, moments.start, moments.end, opts.dtUniform ?? null);
  const acf = integratedAutocorrelationTime(uni.values, uni.dt);

  const minBlocks = opts.minBlocks ?? 4;
  const maxBlocks = opts.maxBlocks ?? 10;
  const approxIndepBlocks = Math.floor(duration / Math.max(2 * acf.tauIntS, duration / maxBlocks));
  const nBlocks = Math.max(minBlocks, Math.min(maxBlocks, approxIndepBlocks));

  // Exact continuous-time block moments + delete-1 block jackknife for Cv standard error
  const blocks = [];
  const blockLen = duration / nBlocks;
  let fullEx2 = moments.variance + moments.mean * moments.mean;
  for (let b = 0; b < nBlocks; b++) {
    const bStart = moments.start + b * blockLen;
    const bEnd = b === nBlocks - 1 ? moments.end : moments.start + (b + 1) * blockLen;
    blocks.push(timeMoments(times, values, bStart, bEnd));
  }

  const blockMeans = blocks.map(b => b.mean);
  const bmAvg = blockMeans.reduce((a, b) => a + b, 0) / nBlocks;
  const blockMeanSem = Math.sqrt(
    blockMeans.reduce((s, m) => s + (m - bmAvg) ** 2, 0) / (nBlocks * (nBlocks - 1))
  );
  const acfMeanSem = moments.standardDeviation / Math.sqrt(acf.nEff);
  const meanSem = Math.max(acfMeanSem, blockMeanSem);
  const relMeanSem = moments.mean === 0 ? null : meanSem / Math.abs(moments.mean);

  const jackCvs = [];
  for (let b = 0; b < nBlocks; b++) {
    const bm = blocks[b];
    const bEx2 = bm.variance + bm.mean * bm.mean;
    const mMinus = (nBlocks * moments.mean - bm.mean) / (nBlocks - 1);
    const ex2Minus = (nBlocks * fullEx2 - bEx2) / (nBlocks - 1);
    const varMinus = Math.max(0, ex2Minus - mMinus * mMinus);
    const cvMinus = mMinus === 0 ? NaN : Math.sqrt(varMinus) / Math.abs(mMinus);
    if (finite(cvMinus)) jackCvs.push(cvMinus);
  }
  let cvSe = null;
  if (jackCvs.length === nBlocks) {
    const jMean = jackCvs.reduce((a, b) => a + b, 0) / nBlocks;
    cvSe = Math.sqrt(((nBlocks - 1) / nBlocks) * jackCvs.reduce((s, v) => s + (v - jMean) ** 2, 0));
  }

  const z = opts.zScore ?? 1.96;
  const minNeff = opts.minNeff ?? 10;
  const maxRelMeanSem = opts.maxRelMeanSem ?? 0.01;
  const maxAbsCvSe = opts.maxAbsCvSe ?? 0.015;
  const enforceCvSeWithLimit = Boolean(opts.enforceCvSeWithLimit);
  const minResolvableCvSe = opts.minResolvableCvSe ?? 0.004;
  const maxHalfMeanRel = opts.maxHalfMeanRel ?? null;
  const maxHalfCvAbs = opts.maxHalfCvAbs ?? null;
  const maxRelTrend = opts.maxRelTrend ?? null;
  const cvLimit = finite(opts.cvLimit) ? opts.cvLimit : null;
  const maxExtensionFactor = opts.maxExtensionFactor ?? 4.0;

  const meanCi = [moments.mean - z * meanSem, moments.mean + z * meanSem];
  const cvCi = moments.cv !== null && cvSe !== null ? [Math.max(0, moments.cv - z * cvSe), moments.cv + z * cvSe] : null;

  const reasons = [];
  if (acf.nEff < minNeff) reasons.push(`有效独立样本数 N_eff=${acf.nEff.toFixed(2)} < ${minNeff}`);
  if (relMeanSem !== null && relMeanSem > maxRelMeanSem) {
    reasons.push(`均值相对标准误 ${(relMeanSem * 100).toFixed(2)}% > ${(maxRelMeanSem * 100).toFixed(2)}%`);
  }
  if (maxHalfMeanRel !== null && halfMeanRelChange !== null && halfMeanRelChange > maxHalfMeanRel) {
    reasons.push(`前后半窗均值漂移 ${(halfMeanRelChange * 100).toFixed(2)}% > ${(maxHalfMeanRel * 100).toFixed(2)}%`);
  }
  if (maxRelTrend !== null && regression.relativeTrend !== null && regression.relativeTrend > maxRelTrend) {
    reasons.push(`连续时间线性趋势 ${(regression.relativeTrend * 100).toFixed(2)}% > ${(maxRelTrend * 100).toFixed(2)}%`);
  }

  let limitDecision = null;
  let decisionClear = false;
  if (cvLimit !== null && moments.cv !== null && cvSe !== null) {
    const halfWidth = z * cvSe;
    if (moments.cv + halfWidth <= cvLimit) {
      limitDecision = 'clear_pass';
      decisionClear = true;
    } else if (moments.cv - halfWidth > cvLimit) {
      limitDecision = 'clear_fail';
      decisionClear = true;
    } else {
      limitDecision = 'borderline';
      decisionClear = false;
      if (cvSe > minResolvableCvSe) {
        reasons.push(
          `波动系数 95% 置信区间 [${cvCi[0].toFixed(4)}, ${cvCi[1].toFixed(4)}] 跨越限值 ${cvLimit.toFixed(4)}（SE=${cvSe.toFixed(4)}）`
        );
      }
    }
    if (enforceCvSeWithLimit && cvSe > maxAbsCvSe) {
      reasons.push(`波动系数标准误 SE(Cv)=${cvSe.toFixed(4)} > ${maxAbsCvSe.toFixed(4)}`);
    }
  } else {
    if (cvSe !== null && cvSe > maxAbsCvSe) {
      reasons.push(`波动系数标准误 SE(Cv)=${cvSe.toFixed(4)} > ${maxAbsCvSe.toFixed(4)}`);
    }
    if (maxHalfCvAbs !== null && halfCvAbsChange !== null && halfCvAbsChange > maxHalfCvAbs) {
      reasons.push(`前后半窗 Cv 变化 ${halfCvAbsChange.toFixed(4)} > ${maxHalfCvAbs.toFixed(4)}`);
    }
  }

  const sufficient = reasons.length === 0;

  // Deterministic physical-time horizon extension recommendation based on sqrt(T) error decay.
  let recommendedTotalWindowS = duration;
  if (!sufficient) {
    if (acf.nEff < minNeff) {
      recommendedTotalWindowS = Math.max(recommendedTotalWindowS, 2 * acf.tauIntS * minNeff);
    }
    if (relMeanSem !== null && relMeanSem > maxRelMeanSem) {
      recommendedTotalWindowS = Math.max(recommendedTotalWindowS, duration * (relMeanSem / maxRelMeanSem) ** 2);
    }
    if (cvLimit !== null && limitDecision === 'borderline' && cvSe !== null && cvSe > minResolvableCvSe) {
      const margin = Math.abs(moments.cv - cvLimit);
      const targetSe = Math.max(minResolvableCvSe, Math.min(maxAbsCvSe, 0.8 * margin / z));
      recommendedTotalWindowS = Math.max(recommendedTotalWindowS, duration * (cvSe / targetSe) ** 2);
    }
    if ((cvLimit === null || enforceCvSeWithLimit) && cvSe !== null && cvSe > maxAbsCvSe) {
      recommendedTotalWindowS = Math.max(recommendedTotalWindowS, duration * (cvSe / maxAbsCvSe) ** 2);
    }
    recommendedTotalWindowS = Math.min(duration * maxExtensionFactor, Math.max(duration + 1.0, recommendedTotalWindowS));
  }
  const recommendedAdditionalS = sufficient ? 0 : Math.max(0, recommendedTotalWindowS - duration);
  const recommendedEndTimeS = moments.end + recommendedAdditionalS;

  let coreSecondsPerSimS = null;
  if (finite(opts.coreSecondsPerSimS) && opts.coreSecondsPerSimS > 0) {
    coreSecondsPerSimS = opts.coreSecondsPerSimS;
  } else if (finite(opts.elapsedSolveSeconds) && opts.elapsedSolveSeconds > 0 && finite(opts.solvedDuration) && opts.solvedDuration > 0) {
    const cores = finite(opts.cores) && opts.cores > 0 ? opts.cores : 1;
    coreSecondsPerSimS = (opts.elapsedSolveSeconds * cores) / opts.solvedDuration;
  }
  const estimatedAdditionalCoreHours = coreSecondsPerSimS !== null
    ? (recommendedAdditionalS * coreSecondsPerSimS) / 3600
    : null;

  return {
    start: moments.start,
    end: moments.end,
    duration,
    mean: moments.mean,
    standardDeviation: moments.standardDeviation,
    cv: moments.cv,
    slope: regression.slope,
    relativeTrend: regression.relativeTrend,
    halfWindow: {
      midpoint: mid,
      early: { mean: early.mean, standardDeviation: early.standardDeviation, cv: early.cv },
      late: { mean: late.mean, standardDeviation: late.standardDeviation, cv: late.cv },
      relativeMeanChange: halfMeanRelChange,
      absoluteCvChange: halfCvAbsChange,
    },
    autocorrelation: {
      estimator: 'geyer_imps',
      dtUniform: uni.dt,
      gridSamples: uni.n,
      cutoffLag: acf.cutoffLag,
      tauIntS: acf.tauIntS,
      nEff: acf.nEff,
    },
    uncertainty: {
      zScore: z,
      blocksUsed: nBlocks,
      blockDurationS: blockLen,
      acfMeanSem,
      blockMeanSem,
      meanSem,
      relMeanSem,
      cvSe,
      meanCi,
      cvCi,
    },
    limitDecision,
    decisionClear,
    sufficient,
    status: sufficient ? 'sufficient' : 'extend_required',
    reasons,
    recommendation: {
      recommendedTotalWindowS,
      recommendedAdditionalS,
      recommendedEndTimeS,
      estimatedAdditionalCoreHours,
    },
  };
}
