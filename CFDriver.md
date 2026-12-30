# CFDriver

**Zero-Reference Verification and Adaptive Computational Decision Runtime for Autonomous OpenFOAM CFD**

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![Python 3.10+](https://img.shields.io/badge/Python-3.10%2B-3776AB.svg)](./pyproject.toml)
[![Node.js 18+](https://img.shields.io/badge/Node.js-18%2B-339933.svg)](./package.json)
[![OpenFOAM v10 / v13](https://img.shields.io/badge/OpenFOAM-v10%20%7C%20v13-00599C.svg)](#prerequisites)

**CFDriver** is a neuro-symbolic runtime for autonomous Computational Fluid Dynamics (CFD) without relying on a ground-truth reference solution. Rather than treating CFD automation as prompt-only text editing or trusting `exit 0` solver return codes, CFDriver pairs language-model reasoning (*CFD Architect* and *CFD Diagnostician*) with four deterministic finite-volume subsystems that compile coupled OpenFOAM dictionaries, enforce physical and closure invariants, recover signed boundary fluxes, govern unsteady sequential stopping, and allocate parallel MPI cores.

<p align="center">
  <img src="assets/figures/architecture.png" alt="CFDriver Multi-Timescale CFD Systems Blueprint and Parametric 3D Reactor Topologies" width="100%" />
</p>
<p align="center">
  <em>Closed-loop neuro-symbolic CFD architecture combining semantic formulation and diagnosis with four deterministic finite-volume subsystems and parametric 3D reactor topologies.</em>
</p>

---

## Core Architecture: Four Deterministic Subsystems

1. **Subsystem I — Specify & Verify (`PhysIR` Compilation)**  
   Compiles target quantities of interest (QoIs), dimensionless regime scales, closure dependencies, boundary patches, discretization schemes, and output schedules into coupled OpenFOAM dictionaries, checking cross-dictionary consistency before solver launch (`driver/src/foam_physir_compiler.js`).
2. **Subsystem II — Repair & Acceptance (Zero-Token Symbolic Repair + Evidence Gate)**  
   Performs deterministic local repair of closure, wall-function, dimension, and dialect faults with snapshot rollback protection (`driver/src/foam_symbolic_repair.js`). During and after execution, queries realized mesh patches for positive boundary surface measure ($\sum_{f \in \Gamma} A_f > 0$), checks Courant/residual stability (`driver/src/foam_numerical_audit.js`), verifies multiphase closures (`driver/src/foam_multiphase_gate.js`), recovers step-accumulated signed boundary fluxes from `phi` (`driver/v34/flux_evidence.py`), and enforces parallel reconstruction plus multi-invariant closeout (`driver/v35/driver.py`).
3. **Subsystem III — Statistical Sequential Stopping**  
   Governs unsteady simulation horizon using time-weighted moments, integral autocorrelation effective sample size $n_{\mathrm{eff}} \simeq T / (2\tau_{\mathrm{int}})$, and block-jackknife confidence bounds so fluctuating regimes (e.g., pulsating beds or plumes) are neither stopped prematurely nor over-simulated (`driver/src/seqstop.js`, `driver/src/physical-time.js`).
4. **Subsystem IV — Cost-Aware Screening & MPI Allocation**  
   Orders multi-load design screening by failure probability per unit cost ($p_k / C_k$) and fits measured Amdahl-communication timing probes across concurrent meshes to avoid MPI scaling saturation (`driver/src/voi-scheduler.js`).

---

## Visual Validation & Benchmark Highlights

### 1. Realized OpenFOAM Flow Fields Across Single-Phase, VOF, and Multiphase Reactors

<p align="center">
  <img src="assets/figures/cfd_contours.png" alt="Realized OpenFOAM CFD contours comparing CFDriver against baseline workflows across lid-driven cavity, dam break, 3D bubble column, and 5-chamber fluidised bed" width="100%" />
</p>
<p align="center">
  <em>Direct field comparisons across four canonical and industrial cases: (a–b) turbulent lid-driven cavity, (c–d) VOF dam break water column integrity, (e–f) 3D bubble column axial liquid velocity with/without lift closure, and (g–h) 5-chamber fluidised bed solids holdup eliminating stagnant dead zones.</em>
</p>

### 2. Multi-Suite Benchmark Evaluation (Basic-22, Basic-110, Adv-16, ExtFoamBench)

<p align="center">
  <img src="assets/figures/benchmark_results.png" alt="CFDriver benchmark pass rates across Basic-22, Basic-110, Adv-16, and Registered ExtFoamBench variants" width="96%" />
</p>
<p align="center">
  <em>Evaluation across Basic-22 (17/22 Strict TAR, 20/22 PhysGrade), full Basic-110 (100.0% execution, 91.8% PhysGrade, 69.1% Strict TAR), Adv-16 (+37.5 pp numerical soundness over EasyFoam, p = 0.002), and registered ExtFoamBench variants (19/20 execution, 15/20 numerical soundness).</em>
</p>

### 3. 3D Multiphase & Rotating Chemical Reactor Verification

<p align="center">
  <img src="assets/figures/reactors_vv.png" alt="3D bubble column PIV validation, 5-chamber fluidised bed multi-load verification, and reactor token efficiency" width="96%" />
</p>
<p align="center">
  <em>3D reactor verification: (a) bubble column mid-height axial liquid velocity against Deen et al. PIV data (RMSE 0.056 m/s), (b–c) 5-chamber fluidised bed eliminating dead zones (0.0% vs. 23.1%) across turndown/nominal/overload operating points, and (d) head-to-head completion and token efficiency on 3D bubble column and Rushton stirred tank (N<sub>p</sub> = 3.91).</em>
</p>

### 4. Unsteady Sequential Stopping & Cost-Aware Parallel Scheduling

<p align="center">
  <img src="assets/figures/sequential_stopping.png" alt="Autocorrelation-aware sequential stopping across 190 pulsating-bed decisions and 12 live OpenFOAM-13 runs" width="96%" />
</p>
<p align="center">
  <em>Subsystem III: 0 wrong verdicts across 190 sequential stopping decisions on pulsating fluidised beds, and 4/4 verdict agreement across 12 live OpenFOAM-13 runs while cutting unnecessary wall time.</em>
</p>

<p align="center">
  <img src="assets/figures/cost_aware_scheduling.png" alt="Adaptive multi-load screening cost and 24-core concurrent OpenFOAM scheduling benchmark" width="96%" />
</p>
<p align="center">
  <em>Subsystem IV: adaptive p<sub>k</sub>/C<sub>k</sub> load ordering reduces 18-design multi-load screening cost from 45.9 to 24.9 core-h, and timing-probed 24-core allocation cuts both makespan (30.3 s speed mode) and compute cost (0.096 core-h economy mode).</em>
</p>

---

## Repository Structure

```text
CFDriver/
├── assets/
│   └── figures/                # Architecture, CFD field contour, benchmark & reactor figures
├── bin/
│   ├── cfdriver                # Portable POSIX CLI launcher (Linux / macOS / WSL2)
│   └── cfdriver.cmd            # Portable Windows CLI launcher
├── driver/
│   ├── cli/
│   │   ├── cfdriver_cli.mjs    # Unified CLI: search, clone, verify (--fix), run
│   │   └── of_remote_exec.py   # Wall-clock bounded local OpenFOAM command runner
│   ├── src/
│   │   ├── foam_physir_compiler.js      # Subsystem I: Coupled PhysIR compiler & graph verifier
│   │   ├── foam_symbolic_repair.js      # Subsystem II: Tier-1 zero-token symbolic repair engine
│   │   ├── foam_numerical_audit.js      # Post-solve Courant, residual & stability audit
│   │   ├── foam_physical_diagnostics.js # Dimensional, thermodynamic & conservation checks
│   │   ├── foam_multiphase_gate.js      # Two-phase VOF / Euler phase-balance & backflow gate
│   │   ├── foam_postproc_compiler.js    # FunctionObject & sensitivity branch compiler
│   │   ├── physical-time.js             # Continuous-time windowing & autocorrelation moments
│   │   ├── seqstop.js                   # Subsystem III: Autocorrelation-aware sequential stopping
│   │   └── voi-scheduler.js             # Subsystem IV: VoI load ordering & Amdahl MPI allocator
│   ├── v33/                    # OpenFOAM ASCII/binary field parser & initialization audit
│   ├── v34/                    # Step-signed boundary flux recovery & provenance exporter
│   └── v35/                    # Multi-invariant closeout gate & structured receipt generator
├── integrations/
│   └── opencode/               # Coding-agent (OpenCode / CLI agent) instrumentation hooks
├── logtools/                   # OpenFOAM 10 & OpenFOAM 13 solver log extractors
├── benchmarks/
│   ├── sandbox.py              # Hardware-isolated two-core namespace runner
│   ├── SHA256SUMS_PREREGISTERED# Integrity manifest for preregistered driver & scorer modules
│   └── scorer/                 # Independent post-run Basic, Advanced & Extended QoI evaluator
└── examples/
    ├── run_quickstart_demo.py  # 5-second end-to-end verification suite (zero API key required)
    ├── run_js_operators.mjs    # Direct Node.js ESM operator demonstration
    └── sample_cases/           # Ready-to-test OpenFOAM cases (empty inlet & SA wall fault)
```

---

## Prerequisites

- **Python** `>= 3.10` with `numpy` (`pip install numpy`)
- **Node.js** `>= 18.0` (standard ES Modules; zero third-party `npm` dependencies required)
- **OpenFOAM** *(optional for static verification & quickstart / required for live FVM solving)*: OpenFOAM Foundation `v13` or `v10` on Linux / WSL2 (`source /opt/openfoam13/etc/bashrc`)

---

## Quickstart (30 Seconds, Zero API Key, Windows / Linux / macOS)

Run the self-contained 5-subsystem verification suite directly from the repository root:

```bash
python examples/run_quickstart_demo.py
```

Or via `npm`:

```bash
npm test
```

Expected output:

```text
======================================================================
 CFDriver End-to-End 5-Subsystem Reproducibility Quickstart Suite
======================================================================
[PASS 1/5] Zero-face patch audit caught EMPTY_OPENING on normally terminated case: ['EMPTY_OPENING inlet']
[PASS 2/5] Signed boundary flux recovered from phi: inlet=-0.500 m3/s, outlet=+0.500 m3/s
[PASS 3/5] PhysIR graph audit & zero-token symbolic repair: issues_before=1 -> repairs=2 -> issues_after=0
[PASS 4/5] Autocorrelation-aware sequential stats: uniform Cv=0.0056, pulsating Cv=0.2409 (n_eff=5.4)
[PASS 5/5] Amdahl-probed 24-core allocation: [{'id': 'mesh_3k', 'cores': 2}, {'id': 'mesh_12k', 'cores': 4}, {'id': 'mesh_48k', 'cores': 6}] (predicted batch makespan=108.14 s)
======================================================================
 ALL 5 CFDRIVER SUBSYSTEM CHECKS PASSED SUCCESSFULLY.
======================================================================
```

---

## CLI Usage on Any OpenFOAM Case

Use `./bin/cfdriver` on Linux / macOS / WSL2, or `.\bin\cfdriver.cmd` on Windows.

### 1. Audit & Symbolically Repair a Case Graph (`< 5 ms`, `0` LLM tokens)

```bash
# Inspect cross-dictionary closure, patch, field-dimension, and dialect invariants
./bin/cfdriver verify ./examples/sample_cases/02_sa_wall_fault_case

# Apply deterministic Tier-1 symbolic repair in-place on a working copy
./bin/cfdriver verify /path/to/your_case --fix
```

### 2. Search & Clone Official OpenFOAM-13 Tutorial Skeletons

```bash
export CFDRIVER_OF13_TUTORIALS="${FOAM_TUTORIALS:-/opt/openfoam13/tutorials}"
./bin/cfdriver search "incompressible turbulent backward step pitzDaily"
./bin/cfdriver clone incompressibleFluid/pitzDaily ./work_pitzDaily
```

### 3. Execute with Snapshot-Guarded Repair, Parallel Reconstruction & Closeout Gate

```bash
source /opt/openfoam13/etc/bashrc
./bin/cfdriver run ./work_pitzDaily --cores 2 --prep "blockMesh" --solver "foamRun" --timeout 1800
```

This workflow automatically:
1. Runs pre-solve mesh and initialization checks (`initialized`);
2. Runs the solver with MPI decomposition and guaranteed `reconstructPar` when `--cores > 1`;
3. Runs `checkMesh`, Courant/residual stability checks, thermodynamic positivity checks, output schedule verification, and signed `phi` boundary flux recovery;
4. Emits `cfdriver_closeout_receipt.json` and `cfdriver_delivery.json` (`status: "locally_checked"` or `"review"` with structured `findings`).

### 4. Standalone Closeout Audit on an Existing Solved Case

```bash
./bin/cfdriver initialized ./examples/sample_cases/01_empty_inlet_case
./bin/cfdriver delivery ./examples/sample_cases/01_empty_inlet_case
```

---

## Integrating with Coding Agents (OpenCode / Claude Code / Custom Agents)

To couple CFDriver with any LLM or terminal coding agent, expose `./bin/cfdriver` on `PATH` (see `integrations/opencode/instrument.sh`) and enforce a three-stage loop:

1. **Before solving**: run `cfdriver verify <case_dir> --fix` and `cfdriver initialized <case_dir>` to catch zero-face patches (`EMPTY_OPENING`), missing turbulence fields, and wall-boundary inconsistencies before committing solver compute.
2. **During solving**: invoke `cfdriver run <case_dir> --cores <N>` alongside `driver/src/seqstop.js` and `driver/src/voi-scheduler.js` for unsteady stopping and multi-job core allocation.
3. **Before concluding**: mark a case complete **only** when `cfdriver delivery <case_dir>` returns `"status": "locally_checked"` (exit code `0`); otherwise feed the structured `findings` packet back to the *CFD Diagnostician*.

---

## Independent Post-Run Benchmark Evaluator

All benchmark specifications and post-run reference QoI evaluators (Basic, Advanced, and Extended tracks) reside in `benchmarks/scorer/` and execute strictly offline after case completion with zero runtime leakage:

```bash
python benchmarks/scorer/score_calculation.py --help
```

---

## License

Released under the [MIT License](./LICENSE).
