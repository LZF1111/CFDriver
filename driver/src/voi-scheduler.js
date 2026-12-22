// integrations/shared/voi-scheduler.js
// CFDriver 2.0: Domain-General Cost-Aware Value-of-Information (VoI) Multi-Condition / Multi-Fidelity
// Scheduler + Online Measured-Amdahl Strong-Scaling Parallel Core Allocator.
//
// Replaces hardcoded 2-line domain rules (`min(r)*u_turn < 2*u_mf`) and static core constants
// (`3000 cells/core`) with principled, domain-agnostic online decision algorithms:
//   1) Cost-Aware VoI Screening: scores every candidate-condition pair by expected elimination
//      probability per core-hour, combining optional physics priors with online Beta-Binomial
//      condition learning and online cost tracking, plus automatic cost-penalized timeout deferral.
//   2) Online Measured-Amdahl Allocator: fits serial fraction f_s and MPI communication penalty gamma
//      from short timing probes and minimizes batch makespan under a hard core cap and efficiency floor.

const finite = Number.isFinite;

function clamp(v, lo, hi) {
  return Math.max(lo, Math.min(hi, v));
}

function sigmoid(x) {
  if (x >= 0) {
    const z = Math.exp(-x);
    return 1 / (1 + z);
  }
  const z = Math.exp(x);
  return z / (1 + z);
}

/**
 * Generic physics-risk prior mapper: converts arbitrary normalized safety margin (< 1 means risky)
 * into a smooth prior failure probability in (0.05, 0.95). Works for fluidization margin u/(2*u_mf),
 * cavitation/flooding ratio, Mach/stall margin, or coarse-grid constraint ratios.
 */
export function marginToFailPrior(marginRatio, { pivot = 1.0, slope = 4.0, floor = 0.05, ceil = 0.95 } = {}) {
  if (!finite(marginRatio)) return 0.5;
  return clamp(sigmoid(slope * (pivot - marginRatio)), floor, ceil);
}

/**
 * Domain-general Cost-Aware VoI multi-condition screener.
 *
 * @param {Object} params
 * @param {Array<{id: string, priorFailProbs?: Record<string, number>, nominalRankScore?: number}>} params.candidates
 * @param {Array<{id: string, priorFailRate?: number, estimatedCost?: number}>} params.conditions
 * @param {Function} params.observe - `(candidateId, conditionId, attempt) => { status: 'pass'|'fail'|'timeout'|'unresolved', cost: number, score?: number, limits?: string[] }`
 * @param {Object} [params.options]
 */
export function runVoIScreening({
  candidates,
  conditions,
  observe,
  options = {},
} = {}) {
  if (!Array.isArray(candidates) || !candidates.length) {
    throw new RangeError('Non-empty candidates array required');
  }
  if (!Array.isArray(conditions) || !conditions.length) {
    throw new RangeError('Non-empty conditions array required');
  }
  if (typeof observe !== 'function') {
    throw new TypeError('observe callback required');
  }

  const priorStrength = finite(options.priorStrength) ? Math.max(0.1, options.priorStrength) : 2.0;
  const candidatePriorWeight = finite(options.candidatePriorWeight) ? clamp(options.candidatePriorWeight, 0, 1) : 0.65;
  const retryCostPenalty = finite(options.retryCostPenalty) ? Math.max(1.0, options.retryCostPenalty) : 2.2;
  const maxAttemptsPerCell = Number.isInteger(options.maxAttemptsPerCell) ? Math.max(1, options.maxAttemptsPerCell) : 2;
  const costPriorStrength = finite(options.costPriorStrength) ? Math.max(0.1, options.costPriorStrength) : 1.0;

  // Online condition-level empirical statistics (Beta-Binomial failure rate & running cost)
  const condStats = {};
  for (const c of conditions) {
    const initRate = finite(c.priorFailRate) ? clamp(c.priorFailRate, 0.02, 0.98) : 0.35;
    const initCost = finite(c.estimatedCost) && c.estimatedCost > 0 ? c.estimatedCost : 1.0;
    condStats[c.id] = {
      id: c.id,
      initRate,
      initCost,
      obs: 0,
      fails: 0,
      costObs: 0,
      costSum: 0,
    };
  }

  const estimateCondFailRate = cid => {
    const st = condStats[cid];
    return (priorStrength * st.initRate + st.fails) / (priorStrength + st.obs);
  };

  const estimateCondCost = cid => {
    const st = condStats[cid];
    return (costPriorStrength * st.initCost + st.costSum) / (costPriorStrength + st.costObs);
  };

  const estimatePairFailProb = (cand, cid) => {
    const empRate = estimateCondFailRate(cid);
    const pPrior = cand.priorFailProbs && finite(cand.priorFailProbs[cid])
      ? clamp(cand.priorFailProbs[cid], 0.02, 0.98)
      : null;
    if (pPrior === null) return empRate;
    // Log-odds pooling blends candidate-specific physics prior with online empirical condition rate
    const logit = p => Math.log(p / (1 - p));
    const pooledLogit = candidatePriorWeight * logit(pPrior) + (1 - candidatePriorWeight) * logit(empRate);
    return clamp(sigmoid(pooledLogit), 0.01, 0.99);
  };

  const state = {};
  for (const cand of candidates) {
    state[cand.id] = {
      cand,
      status: 'active', // 'active' | 'eligible' | 'rejected' | 'unresolved'
      passed: new Set(),
      attempts: Object.fromEntries(conditions.map(c => [c.id, 0])),
      failedAt: null,
      scores: {},
    };
  }

  const queries = [];
  let totalCost = 0;

  // Evaluate candidates sequentially or interleaved across the active pool by highest VoI
  const interleave = options.interleave !== false;

  const pickBestNextCell = activeIds => {
    let best = null;
    for (const candId of activeIds) {
      const st = state[candId];
      for (const c of conditions) {
        if (st.passed.has(c.id)) continue;
        const att = st.attempts[c.id];
        if (att >= maxAttemptsPerCell) continue;
        const pFail = estimatePairFailProb(st.cand, c.id);
        const baseCost = estimateCondCost(c.id);
        // Penalize retries so remaining untested conditions of the same candidate are checked first
        const expectedCost = att > 0 ? baseCost * retryCostPenalty : baseCost;
        // Expected cost saved if this test rejects = pFail * sum(remaining other untested condition costs)
        let remOtherCost = 0;
        for (const other of conditions) {
          if (other.id !== c.id && !st.passed.has(other.id) && st.attempts[other.id] < maxAttemptsPerCell) {
            remOtherCost += estimateCondCost(other.id);
          }
        }
        // Standard optimal sequential screening index (Smith's rule / Condotta-style VoI): p_fail / cost,
        // tie-broken by expected saved downstream work pFail * remOtherCost.
        const voi = pFail / Math.max(1e-6, expectedCost);
        const score = voi + 1e-4 * (pFail * remOtherCost);
        if (!best || score > best.score) {
          best = { candId, condId: c.id, attempt: att + 1, voi, pFail, expectedCost, score };
        }
      }
    }
    return best;
  };

  const stepCandidatePool = poolIds => {
    while (true) {
      const active = poolIds.filter(id => state[id].status === 'active');
      if (!active.length) break;
      const pick = pickBestNextCell(active);
      if (!pick) {
        for (const id of active) {
          const st = state[id];
          if (st.passed.size === conditions.length) st.status = 'eligible';
          else st.status = 'unresolved';
        }
        break;
      }

      const st = state[pick.candId];
      st.attempts[pick.condId] = pick.attempt;
      const obs = observe(pick.candId, pick.condId, pick.attempt);
      const cost = finite(obs?.cost) && obs.cost >= 0 ? obs.cost : 0;
      totalCost += cost;
      queries.push({
        candidate: pick.candId,
        condition: pick.condId,
        attempt: pick.attempt,
        voi: Number(pick.voi.toFixed(6)),
        pFailEst: Number(pick.pFail.toFixed(4)),
        status: obs?.status || 'unresolved',
        cost,
      });

      const cs = condStats[pick.condId];
      if (cost > 0) {
        cs.costObs += 1;
        cs.costSum += cost;
      }

      if (obs?.status === 'fail') {
        cs.obs += 1;
        cs.fails += 1;
        st.status = 'rejected';
        st.failedAt = { condition: pick.condId, limits: obs.limits || [] };
      } else if (obs?.status === 'pass') {
        cs.obs += 1;
        st.passed.add(pick.condId);
        if (finite(obs.score)) st.scores[pick.condId] = obs.score;
        if (st.passed.size === conditions.length) {
          st.status = 'eligible';
        }
      } else {
        // Timeout or unresolved: do not mark rejected; leave for retry deferral if attempts remain
        const anyRemaining = conditions.some(
          c => !st.passed.has(c.id) && st.attempts[c.id] < maxAttemptsPerCell
        );
        if (!anyRemaining) st.status = 'unresolved';
      }
    }
  };

  if (interleave) {
    stepCandidatePool(candidates.map(c => c.id));
  } else {
    for (const c of candidates) stepCandidatePool([c.id]);
  }

  const eligible = [];
  const rejected = {};
  const unresolved = [];
  for (const cand of candidates) {
    const st = state[cand.id];
    if (st.status === 'eligible') eligible.push(cand.id);
    else if (st.status === 'rejected') rejected[cand.id] = st.failedAt;
    else unresolved.push(cand.id);
  }

  return {
    eligible,
    rejected,
    unresolved,
    queryCount: queries.length,
    totalCost,
    queries,
    learnedConditions: Object.fromEntries(
      conditions.map(c => [
        c.id,
        {
          empiricalFailRate: Number(estimateCondFailRate(c.id).toFixed(4)),
          empiricalCost: Number(estimateCondCost(c.id).toFixed(4)),
          obs: condStats[c.id].obs,
          fails: condStats[c.id].fails,
        },
      ])
    ),
  };
}

/**
 * Fit an online strong-scaling communication model from >= 2 short timing probes:
 *   T(c) = T_1 * ((1 - f_s)/c + f_s + gamma * log2(c))
 * where probes = [{ cores, secPerStep }, ...].
 * Captures both serial overhead f_s and MPI allreduce/halo latency gamma that causes
 * real negative scaling (T(c) rising above T(c_opt)) on small meshes.
 */
export function fitOnlineAmdahl(probes) {
  if (!Array.isArray(probes) || probes.length < 2) {
    throw new RangeError('At least 2 timing probes [{cores, secPerStep}] required');
  }
  const clean = probes
    .filter(p => finite(p?.cores) && p.cores >= 1 && finite(p?.secPerStep) && p.secPerStep > 0)
    .sort((a, b) => a.cores - b.cores);
  if (clean.length < 2) throw new RangeError('Need >= 2 valid positive timing probes');

  // Linear least squares in basis phi(c) = [1/c, 1, log2(c)] for T(c) = a0/c + a1 + a2*log2(c),
  // with non-negative projection so predictions stay physically well-behaved.
  const n = clean.length;
  const rows = clean.map(p => [1 / p.cores, 1, Math.log2(p.cores), p.secPerStep]);

  // If exactly 2 probes (e.g. 1c and 4c), solve two-parameter model T(c) = a0/c + a1 (gamma=0)
  // unless speedup is super-degraded (T(c2) > T(c1)), in which case attribute excess to gamma*log2(c).
  let a0, a1, a2;
  if (n === 2) {
    const [p1, p2] = clean;
    if (p2.secPerStep >= p1.secPerStep) {
      // Observed negative scaling directly between probe 1 and probe 2
      a0 = p1.secPerStep * p1.cores * 0.7;
      a1 = p1.secPerStep * 0.3;
      const base2 = a0 / p2.cores + a1;
      a2 = Math.max(0, (p2.secPerStep - base2) / Math.max(1e-6, Math.log2(p2.cores) - Math.log2(p1.cores)));
    } else {
      const denom = 1 / p1.cores - 1 / p2.cores;
      a0 = Math.max(0, (p1.secPerStep - p2.secPerStep) / denom);
      a1 = Math.max(0, p1.secPerStep - a0 / p1.cores);
      a2 = 0;
    }
  } else {
    // 3x3 normal equations (A^T A) x = A^T y with tiny ridge regularization
    const ata = [[1e-12, 0, 0], [0, 1e-12, 0], [0, 0, 1e-12]];
    const aty = [0, 0, 0];
    for (const [x0, x1, x2, y] of rows) {
      const xs = [x0, x1, x2];
      for (let i = 0; i < 3; i++) {
        aty[i] += xs[i] * y;
        for (let j = 0; j < 3; j++) ata[i][j] += xs[i] * xs[j];
      }
    }
    const sol = solve3x3(ata, aty);
    a0 = Math.max(1e-9, sol[0]);
    a1 = Math.max(0, sol[1]);
    a2 = Math.max(0, sol[2]);
  }

  const T1 = a0 + a1;
  const fSerial = clamp(a1 / T1, 0, 0.99);
  const gammaComm = Math.max(0, a2 / T1);

  const predictSecPerStep = cores => {
    const c = Math.max(1, cores);
    return a0 / c + a1 + a2 * Math.log2(c);
  };
  const predictEfficiency = cores => {
    const c = Math.max(1, cores);
    return T1 / (c * predictSecPerStep(c));
  };

  return {
    T1,
    fSerial: Number(fSerial.toFixed(6)),
    gammaComm: Number(gammaComm.toFixed(6)),
    coeffs: { a0, a1, a2 },
    predictSecPerStep,
    predictEfficiency,
  };
}

function solve3x3(M, b) {
  const A = M.map((r, i) => [...r, b[i]]);
  for (let col = 0; col < 3; col++) {
    let pivot = col;
    for (let r = col + 1; r < 3; r++) {
      if (Math.abs(A[r][col]) > Math.abs(A[pivot][col])) pivot = r;
    }
    [A[col], A[pivot]] = [A[pivot], A[col]];
    const div = A[col][col] || 1e-12;
    for (let j = col; j < 4; j++) A[col][j] /= div;
    for (let r = 0; r < 3; r++) {
      if (r === col) continue;
      const f = A[r][col];
      for (let j = col; j < 4; j++) A[r][j] -= f * A[col][j];
    }
  }
  return [A[0][3], A[1][3], A[2][3]];
}

/**
 * Allocate integer cores across concurrent CFD jobs using online measured scaling models,
 * minimizing batch makespan max_i (steps_i * T_i(c_i)) subject to sum(c_i) <= maxCores and
 * parallel efficiency E_i(c_i) >= minEfficiency (preventing MPI negative scaling).
 */
export function planMeasuredAllocation(jobs, {
  maxCores,
  minEfficiency = 0.50,
  preferEven = true,
} = {}) {
  if (!Number.isInteger(maxCores) || maxCores < 1) {
    throw new RangeError('Positive integer maxCores required');
  }
  if (!Array.isArray(jobs) || !jobs.length) {
    return { allocations: [], totalCores: 0, predictedMakespanS: 0, predictedCoreHours: 0 };
  }

  const items = jobs.map((j, idx) => {
    const model = j.model || (Array.isArray(j.probes) ? fitOnlineAmdahl(j.probes) : null);
    if (!model) throw new RangeError(`Job ${j.id || idx} missing scaling model or timing probes`);
    const totalSteps = finite(j.totalSteps) && j.totalSteps > 0 ? j.totalSteps : 1000;
    const hardCap = Math.min(maxCores, Number.isInteger(j.maxCores) && j.maxCores > 0 ? j.maxCores : maxCores);
    // Compute maximum efficient core count under minEfficiency & non-increasing wall-time
    let effCap = 1;
    let prevTime = model.predictSecPerStep(1);
    for (let c = 2; c <= hardCap; c++) {
      const tc = model.predictSecPerStep(c);
      const eff = model.predictEfficiency(c);
      if (tc >= prevTime || eff < minEfficiency) break;
      effCap = c;
      prevTime = tc;
    }
    return {
      id: j.id || `job-${idx + 1}`,
      model,
      totalSteps,
      effCap,
      cores: 1,
    };
  });

  let remaining = maxCores - items.length;
  if (remaining < 0) {
    throw new RangeError(`maxCores=${maxCores} cannot concurrently fit ${items.length} jobs (need >= 1 core each)`);
  }

  // Min-max greedy steepest descent on bottleneck job wall-time: always give next core(s) to the
  // current slowest job if it reduces wall time and remains within its efficiency cap.
  while (remaining > 0) {
    const sorted = [...items].sort(
      (a, b) => (b.totalSteps * b.model.predictSecPerStep(b.cores)) - (a.totalSteps * a.model.predictSecPerStep(a.cores))
    );
    let moved = false;
    for (const target of sorted) {
      const step = preferEven && target.cores >= 4 && target.cores % 2 === 0 ? 2 : 1;
      const nextC = target.cores + step;
      if (nextC <= target.effCap && step <= remaining) {
        const curT = target.model.predictSecPerStep(target.cores);
        const nextT = target.model.predictSecPerStep(nextC);
        if (nextT < curT * 0.995) {
          target.cores = nextC;
          remaining -= step;
          moved = true;
          break;
        }
      }
    }
    if (!moved) break;
  }

  let makespan = 0;
  let coreSeconds = 0;
  const allocations = items.map(it => {
    const wallS = it.totalSteps * it.model.predictSecPerStep(it.cores);
    const eff = it.model.predictEfficiency(it.cores);
    if (wallS > makespan) makespan = wallS;
    coreSeconds += wallS * it.cores;
    return {
      id: it.id,
      cores: it.cores,
      efficiencyCap: it.effCap,
      predictedEfficiency: Number(eff.toFixed(4)),
      predictedWallSeconds: Number(wallS.toFixed(2)),
      predictedCoreHours: Number(((wallS * it.cores) / 3600).toFixed(5)),
    };
  });

  return {
    allocations,
    totalCores: items.reduce((s, it) => s + it.cores, 0),
    unusedCores: maxCores - items.reduce((s, it) => s + it.cores, 0),
    predictedMakespanS: Number(makespan.toFixed(2)),
    predictedCoreHours: Number((coreSeconds / 3600).toFixed(5)),
  };
}
