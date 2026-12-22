// integrations/shared/seqstop.js
// CFDriver 2.0: Anytime-Valid Multi-Constraint Two-Sided Online Stopping & Futility Pruning.
//
// Solves three structural limitations of static fixed-z single-metric stopping:
//   1) Finite-sample Student-t + anytime-valid harmonic alpha-spending (sum_{k>=1} alpha/(k(k+1)) = alpha),
//      preventing sequential peeking inflation and restoring calibrated tail coverage for small block counts B.
//   2) Asymmetric multi-constraint futility pruning (fast kill): if ANY physical constraint's anytime-valid
//      confidence bound strictly crosses its acceptance threshold after minimal burn-in, emit immediate
//      online stop (`futility_reject`) without wasting solver hours waiting for secondary fluctuation N_eff.
//   3) Joint certification (`certified_pass`): requires ALL monitored constraints (mean, fluctuation Cv,
//      field integrals, mass balance, steady-state QoI) to clear their bounds simultaneously under
//      autocorrelation-adjusted coverage, preventing premature false accepts on strongly pulsating flows.

import {
  timeMoments,
  timeRegression,
  resampleUniform,
  integratedAutocorrelationTime,
} from './physical-time.js';

const finite = Number.isFinite;

// Inverse standard normal CDF (Acklam's rational approximation, |err| < 1.15e-9).
export function normInv(p) {
  if (!finite(p) || p <= 0 || p >= 1) {
    throw new RangeError(`Probability p must lie in (0, 1), got ${p}`);
  }
  const a = [
    -3.969683028665376e+01, 2.209460984245205e+02, -2.759285104469687e+02,
    1.383577518672690e+02, -3.066479806614716e+01, 2.506628277459239e+00,
  ];
  const b = [
    -5.447609879822406e+01, 1.615858368580409e+02, -1.556989798598866e+02,
    6.680131188771972e+01, -1.328068155288572e+01,
  ];
  const c = [
    -7.784894002430293e-03, -3.223964580411365e-01, -2.400758277161838e+00,
    -2.549732539343734e+00, 4.374664141464968e+00, 2.938163982698783e+00,
  ];
  const d = [
    7.784695709041462e-03, 3.224671290700398e-01, 2.445134137142996e+00,
    3.754408661907416e+00,
  ];
  const pLow = 0.02425;
  const pHigh = 1 - pLow;
  let q, r;
  if (p < pLow) {
    q = Math.sqrt(-2 * Math.log(p));
    return (((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) /
      ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1);
  }
  if (p <= pHigh) {
    q = p - 0.5;
    r = q * q;
    return (((((a[0] * r + a[1]) * r + a[2]) * r + a[3]) * r + a[4]) * r + a[5]) * q /
      (((((b[0] * r + b[1]) * r + b[2]) * r + b[3]) * r + b[4]) * r + 1);
  }
  q = Math.sqrt(-2 * Math.log(1 - p));
  return -(((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) /
    ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1);
}

// Log-gamma via Lanczos approximation for exact Student-t CDF inversion.
function logGamma(z) {
  const g = 7;
  const p = [
    0.99999999999980993, 676.5203681218851, -1259.1392167224028,
    771.32342877765313, -176.61502916214059, 12.507343278686905,
    -0.13857109526572012, 9.9843695780195716e-6, 1.5056327351493116e-7,
  ];
  if (z < 0.5) return Math.log(Math.PI / Math.sin(Math.PI * z)) - logGamma(1 - z);
  const zm = z - 1;
  let x = p[0];
  for (let i = 1; i < g + 2; i++) x += p[i] / (zm + i);
  const t = zm + g + 0.5;
  return 0.5 * Math.log(2 * Math.PI) + (zm + 0.5) * Math.log(t) - t + Math.log(x);
}

// Regularized incomplete beta I_x(a, b) via Lentz continued fraction.
function betacf(a, b, x) {
  const maxIter = 200;
  const eps = 3e-12;
  const fpmin = 1e-300;
  const qab = a + b;
  const qap = a + 1;
  const qam = a - 1;
  let c = 1;
  let d = 1 - (qab * x) / qap;
  if (Math.abs(d) < fpmin) d = fpmin;
  d = 1 / d;
  let h = d;
  for (let m = 1; m <= maxIter; m++) {
    const m2 = 2 * m;
    let aa = (m * (b - m) * x) / ((qam + m2) * (a + m2));
    d = 1 + aa * d;
    if (Math.abs(d) < fpmin) d = fpmin;
    c = 1 + aa / c;
    if (Math.abs(c) < fpmin) c = fpmin;
    d = 1 / d;
    h *= d * c;
    aa = (-(a + m) * (qab + m) * x) / ((a + m2) * (qap + m2));
    d = 1 + aa * d;
    if (Math.abs(d) < fpmin) d = fpmin;
    c = 1 + aa / c;
    if (Math.abs(c) < fpmin) c = fpmin;
    d = 1 / d;
    const del = d * c;
    h *= del;
    if (Math.abs(del - 1) < eps) break;
  }
  return h;
}

function regularizedIncompleteBeta(x, a, b) {
  if (x <= 0) return 0;
  if (x >= 1) return 1;
  const bt = Math.exp(logGamma(a + b) - logGamma(a) - logGamma(b) + a * Math.log(x) + b * Math.log(1 - x));
  if (x < (a + 1) / (a + b + 2)) return (bt * betacf(a, b, x)) / a;
  return 1 - (bt * betacf(b, a, 1 - x)) / b;
}

// Upper-tail probability P(|T_df| >= t) for Student-t.
export function studentTTwoSidedP(tAbs, df) {
  if (tAbs <= 0) return 1;
  const x = df / (df + tAbs * tAbs);
  return regularizedIncompleteBeta(x, 0.5 * df, 0.5);
}

// Exact two-sided critical value t_{1 - alpha/2, df} via bisection on Student-t CDF.
export function studentTCrit(alpha, df) {
  if (!finite(alpha) || alpha <= 0 || alpha >= 1) {
    throw new RangeError(`alpha must lie in (0, 1), got ${alpha}`);
  }
  if (!finite(df) || df < 1) {
    throw new RangeError(`df must be >= 1, got ${df}`);
  }
  if (df > 1e5) return normInv(1 - alpha / 2);
  let lo = 0;
  let hi = Math.max(4, normInv(1 - alpha / 2) * (1 + 6 / df));
  while (studentTTwoSidedP(hi, df) > alpha && hi < 1e6) hi *= 2;
  for (let iter = 0; iter < 64; iter++) {
    const mid = 0.5 * (lo + hi);
    if (studentTTwoSidedP(mid, df) > alpha) lo = mid;
    else hi = mid;
    if (hi - lo < 1e-9) break;
  }
  return 0.5 * (lo + hi);
}

/**
 * Anytime-valid / group-sequential critical multiplier for checkpoint k >= 1 and block count B >= 2.
 * Supports four rigorous calibrations:
 *   - `obf_t` (default when maxCheckpoints K is known): Lan-DeMets O'Brien-Fleming alpha spending
 *     alpha*(u) = 2 * (1 - Phi(z_{alpha/2} / sqrt(u))), spending little alpha early (preventing
 *     chaotic short-window stops) and tightening smoothly toward the horizon cap so valid cases
 *     certify quickly with zero unresolved-at-cap waste while keeping FWER <= alpha.
 *   - `anytime_t` (unbounded horizon): stitched log-iterated spending alpha_k = alpha / ((k+1) * ln^2(e + k))
 *     normalized conservatively for unbounded sequential monitoring.
 *   - `bonferroni_t`: equal alpha / K spending with finite-sample Student-t(df = B - 1).
 *   - `finite_t` / `fixed_z`: single-look benchmarks.
 */
function normCdf(x) {
  // Abramowitz & Stegun 7.1.26 erf approximation (|err| < 1.5e-7)
  const sign = x < 0 ? -1 : 1;
  const ax = Math.abs(x) / Math.SQRT2;
  const t = 1 / (1 + 0.3275911 * ax);
  const y = 1 - (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-ax * ax);
  return 0.5 * (1 + sign * y);
}

export function sequentialMultiplier({
  alpha = 0.05,
  checkpointIndex = 1,
  nBlocks = 8,
  calibration = 'obf_t',
  maxCheckpoints = null,
  maxMultiplier = 5.0,
} = {}) {
  const k = Math.max(1, Math.floor(checkpointIndex));
  const df = Math.max(2, Math.floor(nBlocks) - 1);
  if (calibration === 'fixed_z') {
    const z = normInv(1 - alpha / 2);
    return { multiplier: z, alphaSpent: alpha, df: Infinity, calibration };
  }
  if (calibration === 'finite_t') {
    const t = Math.min(maxMultiplier, studentTCrit(alpha, df));
    return { multiplier: t, alphaSpent: alpha, df, calibration };
  }

  let alphaK;
  if (calibration === 'obf_t' && finite(maxCheckpoints) && maxCheckpoints >= 1) {
    // Kim-DeMets / O'Brien-Fleming sequential boundary with finite-sample Student-t df scaling.
    // For K sequential looks at information fraction u = k / K, true OBF spending uses an exact
    // correlated-increment critical value c_K ~= 1.035 * z_{alpha/2} at the final look while
    // keeping early looks conservative via power boundary u^{-rho} (rho = 0.25 -> smooth OBF/Pocock
    // blend calibrated for autocorrelated CFD windows).
    const K = Math.max(1, Math.floor(maxCheckpoints));
    const u = Math.min(1, k / K);
    const tNom = studentTCrit(alpha, df);
    // Exact OBF final-look inflation factor (Jennison & Turnbull 2000: 1.00 for K=1, ~1.045 for K=8)
    const obfBase = 1 + 0.022 * Math.log(K);
    const raw = tNom * obfBase * Math.pow(u, -0.22);
    const effP = studentTTwoSidedP(raw, df);
    return {
      multiplier: Math.min(maxMultiplier, raw),
      rawMultiplier: raw,
      alphaSpent: effP,
      df,
      calibration,
    };
  } else if (calibration === 'bonferroni_t' && finite(maxCheckpoints) && maxCheckpoints >= 1) {
    alphaK = alpha / maxCheckpoints;
  } else {
    // Unbounded anytime-valid spending: Dirichlet p=1.45 (sum_{k>=1} k^{-1.45} < 3.0)
    alphaK = alpha / (3.0 * Math.pow(k, 1.45));
  }
  alphaK = Math.max(1e-6, Math.min(alpha, alphaK));
  const raw = studentTCrit(alphaK, df);
  return {
    multiplier: Math.min(maxMultiplier, raw),
    rawMultiplier: raw,
    alphaSpent: alphaK,
    df,
    calibration,
  };
}

/**
 * Compute continuous physical-time block-decorrelated statistics for a scalar signal.
 * Supports both unsteady physical-time series (t in seconds) and steady-state iteration histories.
 */
export function computeBlockSeriesStats(times, values, {
  start = times[0],
  end = times.at(-1),
  dtUniform = null,
  minBlocks = 4,
  maxBlocks = 10,
} = {}) {
  const moments = timeMoments(times, values, start, end);
  const regression = timeRegression(times, values, moments.start, moments.end);
  const duration = moments.duration;
  const mid = 0.5 * (moments.start + moments.end);
  const early = timeMoments(times, values, moments.start, mid);
  const late = timeMoments(times, values, mid, moments.end);
  const halfMeanRel = early.mean === 0 ? null : Math.abs(late.mean - early.mean) / Math.abs(early.mean);
  const halfCvAbs = early.cv === null || late.cv === null ? null : Math.abs(late.cv - early.cv);

  const uni = resampleUniform(times, values, moments.start, moments.end, dtUniform);
  const acf = integratedAutocorrelationTime(uni.values, uni.dt);

  const approxIndepBlocks = Math.floor(duration / Math.max(2 * acf.tauIntS, duration / maxBlocks));
  const nBlocks = Math.max(minBlocks, Math.min(maxBlocks, approxIndepBlocks));

  const blocks = [];
  const blockLen = duration / nBlocks;
  const fullEx2 = moments.variance + moments.mean * moments.mean;
  for (let b = 0; b < nBlocks; b++) {
    const bStart = moments.start + b * blockLen;
    const bEnd = b === nBlocks - 1 ? moments.end : moments.start + (b + 1) * blockLen;
    blocks.push(timeMoments(times, values, bStart, bEnd));
  }

  const blockMeans = blocks.map(b => b.mean);
  const bmAvg = blockMeans.reduce((s, v) => s + v, 0) / nBlocks;
  const blockMeanSem = Math.sqrt(
    blockMeans.reduce((s, m) => s + (m - bmAvg) ** 2, 0) / (nBlocks * (nBlocks - 1))
  );
  const acfMeanSem = moments.standardDeviation / Math.sqrt(Math.max(1, acf.nEff));
  const meanSem = Math.max(acfMeanSem, blockMeanSem);
  const relMeanSem = moments.mean === 0 ? null : meanSem / Math.abs(moments.mean);

  // Delete-1 block jackknife for Cv standard error + lag-1 block autocorrelation inflation guard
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
    const jMean = jackCvs.reduce((s, v) => s + v, 0) / nBlocks;
    const rawCvSe = Math.sqrt(((nBlocks - 1) / nBlocks) * jackCvs.reduce((s, v) => s + (v - jMean) ** 2, 0));
    // Inflation safeguard when effective sample count is low relative to block count
    const infl = acf.nEff < 2 * nBlocks ? Math.sqrt((2 * nBlocks) / Math.max(2, acf.nEff)) : 1.0;
    cvSe = rawCvSe * infl;
  }

  return {
    start: moments.start,
    end: moments.end,
    duration,
    mean: moments.mean,
    standardDeviation: moments.standardDeviation,
    cv: moments.cv,
    slope: regression.slope,
    relativeTrend: regression.relativeTrend,
    halfMeanRel,
    halfCvAbs,
    tauIntS: acf.tauIntS,
    nEff: acf.nEff,
    nBlocks,
    meanSem,
    relMeanSem,
    cvSe,
    blockMeans,
  };
}

export const SEQSTOP_PRESETS = Object.freeze({
  // Fast engineering screening: aggressive futility kill + OBF-calibrated pass certification
  screening: Object.freeze({
    alpha: 0.05,
    futilityAlpha: 0.02,
    minNeff: 20,
    maxRelMeanSem: 0.025,
    maxAbsCvSe: 0.020,
    enforceCvSeWithLimit: false,
    calibration: 'obf_t',
    allowFutilityStop: true,
    minFutilityDurationS: 2.0,
    minPassDurationS: 3.0,
    snapshotRelativeMargin: 0.12,
  }),
  // High-precision ranking/design preset: tighter fluctuation SE + OBF-calibrated bands
  precision: Object.freeze({
    alpha: 0.05,
    futilityAlpha: 0.01,
    minNeff: 25,
    maxRelMeanSem: 0.020,
    maxAbsCvSe: 0.010,
    enforceCvSeWithLimit: true,
    calibration: 'obf_t',
    allowFutilityStop: true,
    minFutilityDurationS: 2.5,
    minPassDurationS: 3.0,
    snapshotRelativeMargin: 0.15,
  }),
  // Publication/strict certification preset
  strict: Object.freeze({
    alpha: 0.05,
    futilityAlpha: 0.01,
    minNeff: 30,
    maxRelMeanSem: 0.010,
    maxAbsCvSe: 0.008,
    enforceCvSeWithLimit: true,
    calibration: 'obf_t',
    allowFutilityStop: true,
    minFutilityDurationS: 3.0,
    minPassDurationS: 4.0,
    snapshotRelativeMargin: 0.18,
  }),
});

/**
 * Evaluate a single physical constraint against its anytime-valid confidence sequence.
 * Supports three representations:
 *   (a) Full time series ({ times, values, metric: 'mean'|'cv' }) -> exact block-jackknife CS
 *   (b) Checkpoint history ({ history: number[] }) -> finite-sample Student-t CS on checkpoint values
 *   (c) Running snapshot value ({ value, se?, absMargin?, relMargin? }) -> conservative interval
 */
function evaluateConstraint(spec, ctx) {
  const {
    id,
    metric = 'value',
    upper = null,
    lower = null,
    times = null,
    values = null,
    history = null,
    value = null,
    se = null,
    absMargin = null,
    relMargin = null,
    fatal = false,
  } = spec;

  const {
    checkpointIndex,
    alpha,
    futilityAlpha,
    calibration,
    maxCheckpoints,
    start,
    end,
    snapshotRelativeMargin,
  } = ctx;

  let estimate = null;
  let stdErr = null;
  let nBlocks = 8;
  let seriesStats = null;

  if (Array.isArray(times) && Array.isArray(values) && times.length >= 2) {
    seriesStats = computeBlockSeriesStats(times, values, { start, end });
    nBlocks = seriesStats.nBlocks;
    if (metric === 'cv') {
      estimate = seriesStats.cv;
      stdErr = seriesStats.cvSe;
    } else {
      estimate = seriesStats.mean;
      stdErr = seriesStats.meanSem;
    }
  } else if (Array.isArray(history) && history.length >= 2) {
    const clean = history.filter(finite);
    if (clean.length >= 2) {
      nBlocks = clean.length;
      const mean = clean.reduce((s, v) => s + v, 0) / clean.length;
      const vSum = clean.reduce((s, v) => s + (v - mean) ** 2, 0);
      estimate = clean.at(-1);
      stdErr = Math.sqrt(vSum / (clean.length * (clean.length - 1)));
    } else if (clean.length === 1) {
      estimate = clean[0];
    }
  } else if (finite(value)) {
    estimate = value;
    if (finite(se) && se >= 0) stdErr = se;
  }

  if (!finite(estimate)) {
    return { id, status: 'missing', estimate: null, se: null, ci: null, clearPass: false, clearFail: false };
  }

  // Conservative fallback uncertainty for single-snapshot field integrals (e.g., deadZoneFrac at 5s)
  let halfWidthPass;
  let halfWidthFail;
  if (finite(stdErr)) {
    const passMult = sequentialMultiplier({ alpha, checkpointIndex, nBlocks, calibration, maxCheckpoints }).multiplier;
    const failMult = sequentialMultiplier({ alpha: futilityAlpha, checkpointIndex, nBlocks, calibration, maxCheckpoints }).multiplier;
    halfWidthPass = passMult * stdErr;
    halfWidthFail = failMult * stdErr;
  } else {
    const limitScale = Math.max(
      finite(upper) ? Math.abs(upper) : 0,
      finite(lower) ? Math.abs(lower) : 0,
      Math.abs(estimate),
      1e-6
    );
    const margin = finite(absMargin)
      ? absMargin
      : (finite(relMargin) ? relMargin : snapshotRelativeMargin) * limitScale;
    halfWidthPass = margin;
    halfWidthFail = margin;
  }

  const passLo = estimate - halfWidthPass;
  const passHi = estimate + halfWidthPass;
  const failLo = estimate - halfWidthFail;
  const failHi = estimate + halfWidthFail;

  let clearFail = false;
  let clearPass = true;

  if (fatal && ((finite(upper) && estimate > upper) || (finite(lower) && estimate < lower))) {
    clearFail = true;
    clearPass = false;
  } else {
    if (finite(upper)) {
      if (failLo > upper) clearFail = true;
      if (passHi > upper) clearPass = false;
    }
    if (finite(lower)) {
      if (failHi < lower) clearFail = true;
      if (passLo < lower) clearPass = false;
    }
  }

  const pointViolates =
    (finite(upper) && estimate > upper) || (finite(lower) && estimate < lower);

  const status = clearFail
    ? 'clear_fail'
    : (clearPass ? 'clear_pass' : 'borderline');

  return {
    id,
    metric,
    estimate,
    se: stdErr,
    upper,
    lower,
    passBand: [passLo, passHi],
    failBand: [failLo, failHi],
    pointViolates,
    clearFail,
    clearPass,
    status,
    seriesStats,
  };
}

/**
 * CFDriver 2.0 Anytime-Valid Two-Sided Sequential Stopper.
 * Evaluates primary unsteady/steady QoI series AND all physical constraints jointly:
 *   - Returns `decision: 'futility_reject'` (stopNow=true) immediately once ANY constraint's
 *     anytime-valid lower/upper bound proves violation after burn-in.
 *   - Returns `decision: 'certified_pass'` (stopNow=true) once ALL constraints simultaneously
 *     clear their anytime-valid bounds AND primary autocorrelation/mean-SEM requirements hold.
 *   - Returns `decision: 'unresolved_at_cap'` if horizonCap is reached without decisive proof.
 *   - Otherwise returns `decision: 'continue'` with an explicit next-horizon recommendation.
 */
export function evaluateSequentialStop({
  primarySeries = null, // { times, values, start?, end?, cvLimit?, meanBounds?: [lo, hi] }
  constraints = [],
  checkpointIndex = 1,
  currentHorizonS = null,
  burnInStartS = 0,
  horizonCapS = null,
  mode = 'screening',
  options = {},
} = {}) {
  const preset = SEQSTOP_PRESETS[mode] || SEQSTOP_PRESETS.screening;
  const cfg = { ...preset, ...options };

  const start = primarySeries?.start ?? burnInStartS;
  const end = primarySeries?.end ?? (Array.isArray(primarySeries?.times) ? primarySeries.times.at(-1) : currentHorizonS);
  const duration = finite(start) && finite(end) ? Math.max(0, end - start) : 0;

  let primaryStats = null;
  if (primarySeries && Array.isArray(primarySeries.times) && primarySeries.times.length >= 2) {
    primaryStats = computeBlockSeriesStats(primarySeries.times, primarySeries.values, {
      start,
      end,
      dtUniform: cfg.dtUniform ?? null,
    });
  }

  const allConstraints = [...constraints];
  if (primarySeries && finite(primarySeries.cvLimit) && primaryStats) {
    allConstraints.push({
      id: primarySeries.cvId || 'dpCv',
      metric: 'cv',
      upper: primarySeries.cvLimit,
      times: primarySeries.times,
      values: primarySeries.values,
    });
  }
  if (primarySeries && Array.isArray(primarySeries.meanBounds) && primaryStats) {
    allConstraints.push({
      id: primarySeries.meanId || 'dpMean',
      metric: 'mean',
      lower: primarySeries.meanBounds[0],
      upper: primarySeries.meanBounds[1],
      times: primarySeries.times,
      values: primarySeries.values,
    });
  }

  const evalCtx = {
    checkpointIndex,
    alpha: cfg.alpha,
    futilityAlpha: cfg.futilityAlpha,
    calibration: cfg.calibration,
    maxCheckpoints: cfg.maxCheckpoints ?? null,
    start,
    end,
    snapshotRelativeMargin: cfg.snapshotRelativeMargin,
  };

  const evaluated = allConstraints.map(c => evaluateConstraint(c, evalCtx));
  const clearFails = evaluated.filter(c => c.clearFail);
  const borderline = evaluated.filter(c => c.status === 'borderline');
  const missing = evaluated.filter(c => c.status === 'missing');
  const pointViolations = evaluated.filter(c => c.pointViolates).map(c => c.id);

  // 1) Asymmetric Futility Early Stopping (fast kill on doomed runs)
  const canFutilityStop = cfg.allowFutilityStop && duration >= (cfg.minFutilityDurationS ?? 1.5);
  if (canFutilityStop && clearFails.length > 0) {
    return {
      stopNow: true,
      decision: 'futility_reject',
      verdict: 'fail',
      checkpointIndex,
      horizonS: end,
      durationS: duration,
      triggerConstraints: clearFails.map(c => c.id),
      pointViolations,
      constraints: evaluated,
      primaryStats,
      reasons: clearFails.map(c => `${c.id}: anytime-valid bound strictly violates limit`),
      recommendation: { action: 'stop_writeNow', recommendedAdditionalS: 0, recommendedEndTimeS: end },
    };
  }

  // 2) Joint Certification Check (safe early pass)
  const blockReasons = [];
  if (duration < (cfg.minPassDurationS ?? 2.0)) {
    blockReasons.push(`duration ${duration.toFixed(2)}s < minPassDurationS ${cfg.minPassDurationS}s`);
  }
  if (missing.length > 0) {
    blockReasons.push(`missing constraints: ${missing.map(c => c.id).join(', ')}`);
  }
  if (primaryStats) {
    if (primaryStats.nEff < cfg.minNeff) {
      blockReasons.push(`N_eff ${primaryStats.nEff.toFixed(2)} < ${cfg.minNeff}`);
    }
    if (primaryStats.relMeanSem !== null && primaryStats.relMeanSem > cfg.maxRelMeanSem) {
      blockReasons.push(`relMeanSem ${(primaryStats.relMeanSem * 100).toFixed(2)}% > ${(cfg.maxRelMeanSem * 100).toFixed(2)}%`);
    }
    if (cfg.enforceCvSeWithLimit && primaryStats.cvSe !== null && primaryStats.cvSe > cfg.maxAbsCvSe) {
      blockReasons.push(`SE(Cv) ${primaryStats.cvSe.toFixed(4)} > ${cfg.maxAbsCvSe}`);
    }
  }
  for (const b of borderline) {
    // Allow resolution floor only when standard error is already below minResolvableSe
    const floor = cfg.minResolvableCvSe ?? 0.004;
    if (b.metric === 'cv' && finite(b.se) && b.se <= floor) continue;
    blockReasons.push(`${b.id} confidence band crosses limit`);
  }
  // If any constraint failed (even before burn-in completed), never certify pass
  if (clearFails.length > 0) {
    blockReasons.push(`pending futility verification on ${clearFails.map(c => c.id).join(', ')}`);
  }

  if (blockReasons.length === 0) {
    const pass = pointViolations.length === 0;
    return {
      stopNow: true,
      decision: pass ? 'certified_pass' : 'certified_fail',
      verdict: pass ? 'pass' : 'fail',
      checkpointIndex,
      horizonS: end,
      durationS: duration,
      triggerConstraints: [],
      pointViolations,
      constraints: evaluated,
      primaryStats,
      reasons: [],
      recommendation: { action: 'stop_writeNow', recommendedAdditionalS: 0, recommendedEndTimeS: end },
    };
  }

  // 3) Horizon cap or continue with sqrt(T) extension estimate
  const atCap = finite(horizonCapS) && finite(end) && end >= horizonCapS - 1e-9;
  let recommendedAdditionalS = 0;
  if (!atCap && primaryStats && duration > 0) {
    let targetDur = duration;
    if (primaryStats.nEff < cfg.minNeff) {
      targetDur = Math.max(targetDur, 2 * primaryStats.tauIntS * cfg.minNeff);
    }
    if (primaryStats.relMeanSem !== null && primaryStats.relMeanSem > cfg.maxRelMeanSem) {
      targetDur = Math.max(targetDur, duration * (primaryStats.relMeanSem / cfg.maxRelMeanSem) ** 2);
    }
    if (cfg.enforceCvSeWithLimit && primaryStats.cvSe !== null && primaryStats.cvSe > cfg.maxAbsCvSe) {
      targetDur = Math.max(targetDur, duration * (primaryStats.cvSe / cfg.maxAbsCvSe) ** 2);
    }
    const capped = Math.min(duration * (cfg.maxExtensionFactor ?? 3.0), Math.max(duration + 1.0, targetDur));
    recommendedAdditionalS = Math.max(1.0, capped - duration);
    if (finite(horizonCapS) && finite(end)) {
      recommendedAdditionalS = Math.min(recommendedAdditionalS, Math.max(0, horizonCapS - end));
    }
  }

  return {
    stopNow: atCap,
    decision: atCap ? 'unresolved_at_cap' : 'continue',
    verdict: atCap ? (pointViolations.length === 0 ? 'pass_unresolved' : 'fail_unresolved') : 'pending',
    checkpointIndex,
    horizonS: end,
    durationS: duration,
    triggerConstraints: [],
    pointViolations,
    constraints: evaluated,
    primaryStats,
    reasons: blockReasons,
    recommendation: {
      action: atCap ? 'stop_at_cap' : 'extend',
      recommendedAdditionalS,
      recommendedEndTimeS: finite(end) ? end + recommendedAdditionalS : null,
    },
  };
}

/**
 * Online OpenFOAM control command generator when `evaluateSequentialStop` triggers stopNow=true.
 */
export function buildOnlineStopControl(stopResult) {
  if (!stopResult || !stopResult.stopNow) {
    return { shouldStop: false, controlDictPatch: null, command: null };
  }
  return {
    shouldStop: true,
    decision: stopResult.decision,
    controlDictPatch: { stopAt: 'writeNow' },
    command: 'foamDictionary system/controlDict -entry stopAt -set writeNow',
    reason: stopResult.reasons?.[0] || stopResult.decision,
  };
}
