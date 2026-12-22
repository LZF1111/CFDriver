import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { loadCaseFilesMap, verifyCaseGraph } from '../driver/src/foam_physir_compiler.js';
import { repairCaseSymbolic } from '../driver/src/foam_symbolic_repair.js';
import { computeBlockSeriesStats } from '../driver/src/seqstop.js';
import { planMeasuredAllocation } from '../driver/src/voi-scheduler.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const caseDir = process.argv[2] || path.join(__dirname, 'sample_cases', '02_sa_wall_fault_case');

// Subsystem I & II: Verify & repair OpenFOAM case graph (0 LLM tokens)
const files = await loadCaseFilesMap(caseDir);
const vBefore = verifyCaseGraph(files, { strictPhysics: true });
let curFiles = files;
const allActions = [];
for (let pass = 0; pass < 3; pass++) {
  const rep = repairCaseSymbolic({ files: curFiles });
  if (!rep.actions?.length) break;
  allActions.push(...rep.actions);
  curFiles = rep.files;
}
const vAfter = verifyCaseGraph(curFiles, { strictPhysics: true });

// Subsystem III: Autocorrelation-aware sequential stopping statistics
const ts = Array.from({ length: 141 }, (_, i) => 5.0 + i * 0.05);
const uniformSig = ts.map(t => 1.0 + 0.008 * Math.sin(2.5 * t));
const pulseSig = ts.map(t => 1.0 + 0.36 * Math.sin(1.4 * t));
const stUniform = computeBlockSeriesStats(ts, uniformSig);
const stPulse = computeBlockSeriesStats(ts, pulseSig);

// Subsystem IV: Measured-Amdahl parallel core allocation across 3 concurrent meshes
const plan = planMeasuredAllocation([
  { id: 'mesh_3k', totalSteps: 500, probes: [{ cores: 1, secPerStep: 0.052 }, { cores: 4, secPerStep: 0.038 }, { cores: 8, secPerStep: 0.039 }] },
  { id: 'mesh_12k', totalSteps: 500, probes: [{ cores: 1, secPerStep: 0.165 }, { cores: 4, secPerStep: 0.068 }, { cores: 8, secPerStep: 0.061 }] },
  { id: 'mesh_48k', totalSteps: 500, probes: [{ cores: 1, secPerStep: 0.652 }, { cores: 4, secPerStep: 0.204 }, { cores: 8, secPerStep: 0.130 }, { cores: 16, secPerStep: 0.144 }] },
], { maxCores: 24, minEfficiency: 0.45 });

console.log(JSON.stringify({
  issuesBefore: vBefore.errors.length,
  repairsApplied: allActions.length,
  repairCodes: allActions.map(a => a.code),
  issuesAfter: vAfter.errors.length,
  uniformCv: Number((stUniform.cv ?? stUniform.moments?.cv).toFixed(4)),
  pulseCv: Number((stPulse.cv ?? stPulse.moments?.cv).toFixed(4)),
  pulseNeff: Number((stPulse.nEff ?? stPulse.acf?.nEff).toFixed(1)),
  allocation: plan.allocations.map(a => ({ id: a.id, cores: a.cores })),
  makespanS: plan.predictedMakespanS,
}));
