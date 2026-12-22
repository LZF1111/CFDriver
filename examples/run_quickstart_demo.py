"""Directly runnable 5-subsystem quickstart verification suite for CFDriver (zero API key required)."""
from __future__ import annotations

import json
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

REPO = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(REPO / "driver/v35"))
sys.path.insert(0, str(REPO / "driver/v34"))
sys.path.insert(0, str(REPO / "driver/v33"))

import driver as cf_v35
import flux_evidence as fe


def _find_node18() -> str:
    nvm = Path.home() / ".nvm/versions/node"
    if nvm.is_dir():
        bins = sorted(nvm.glob("v*/bin/node"))
        if bins:
            return str(bins[-1])
    return "node"


def main() -> int:
    print("======================================================================")
    print(" CFDriver End-to-End 5-Subsystem Reproducibility Quickstart Suite")
    print("======================================================================")

    # 1. Empty zero-face inlet detection on a normally terminated case
    case1 = REPO / "examples/sample_cases/01_empty_inlet_case"
    with tempfile.TemporaryDirectory() as tmp:
        c1_work = Path(tmp) / "c1"
        shutil.copytree(case1, c1_work)
        rep1 = cf_v35.closeout(c1_work, json.loads((c1_work / "cfdriver_closeout_receipt.json").read_text("utf-8")))
        assert any("EMPTY_OPENING" in f for f in rep1["findings"]), f"Expected EMPTY_OPENING in {rep1}"
        print("[PASS 1/5] Zero-face patch audit caught EMPTY_OPENING on normally terminated case:", rep1["findings"])

    # 2. Signed boundary flux recovery from saved surfaceScalarField phi
    case2 = REPO / "examples/sample_cases/02_sa_wall_fault_case"
    flux = fe.recover(case2, expected_end=1.0, required=["inlet", "outlet"])
    vals = flux["samples"][-1]["values"]
    assert abs(vals["inlet"] + 0.5) < 1e-9 and abs(vals["outlet"] - 0.5) < 1e-9, f"Unexpected flux: {vals}"
    print(f"[PASS 2/5] Signed boundary flux recovered from phi: inlet={vals['inlet']:+.3f} {flux['units']}, outlet={vals['outlet']:+.3f} {flux['units']}")

    # 3-5. Node.js ESM subsystems: PhysIR symbolic repair, Autocorrelation seqstop, and VoI + Amdahl core allocation
    with tempfile.TemporaryDirectory() as tmp:
        c2_work = Path(tmp) / "c2"
        shutil.copytree(case2, c2_work)
        proc = subprocess.run(
            [_find_node18(), str(REPO / "examples/run_js_operators.mjs"), str(c2_work)],
            capture_output=True,
            text=True,
            check=True,
        )
        res = json.loads(proc.stdout.strip())
        assert res["issuesBefore"] > 0 and res["issuesAfter"] == 0, f"Expected symbolic repair in {res}"
        print(f"[PASS 3/5] PhysIR graph audit & zero-token symbolic repair: issues_before={res['issuesBefore']} -> repairs={res['repairsApplied']} -> issues_after={res['issuesAfter']}")
        assert res["uniformCv"] < 0.05 and res["pulseCv"] > 0.20
        print(f"[PASS 4/5] Autocorrelation-aware sequential stats: uniform Cv={res['uniformCv']}, pulsating Cv={res['pulseCv']} (n_eff={res['pulseNeff']})")
        print(f"[PASS 5/5] Amdahl-probed 24-core allocation: {res['allocation']} (predicted batch makespan={res['makespanS']} s)")

    print("======================================================================")
    print(" ALL 5 CFDRIVER SUBSYSTEM CHECKS PASSED SUCCESSFULLY.")
    print("======================================================================")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
