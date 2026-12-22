// src/exec_backend.js
// Portable Cross-Platform OpenFOAM Execution Backend for CFDriver 2.0.
// Supports 3 zero-lock-in execution modes out of the box:
//   1) `local` : Native Linux / macOS container with OpenFOAM on PATH or standard `/opt/openfoam*`
//   2) `wsl`   : Windows Subsystem for Linux (`wsl.exe -e bash -lc ...`)
//   3) `ssh`   : Remote Linux compute node/cluster (`CFDRIVER_SSH_HOST`, `CFDRIVER_REMOTE_WORK`)
//
// Configurable via environment variables:
//   - `CFDRIVER_EXEC_BACKEND` : "auto" (default) | "local" | "wsl" | "ssh"
//   - `CFDRIVER_OF_BASHRC`    : Path to OpenFOAM `etc/bashrc` (auto-detected if omitted)
//   - `CFDRIVER_OF_TUTORIALS` : Path to OpenFOAM `tutorials` directory (auto-detected if omitted)
//   - `CFDRIVER_SSH_HOST`     : SSH host alias or `user@host` when using `ssh` backend
//   - `CFDRIVER_REMOTE_WORK`  : Remote scratch root (default: `/tmp/cfdriver_sandboxes`)

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';

const CANDIDATE_BASHRCS = [
  '/opt/openfoam13/etc/bashrc',
  '/opt/openfoam12/etc/bashrc',
  '/opt/openfoam11/etc/bashrc',
  '/opt/openfoam10/etc/bashrc',
  '/usr/lib/openfoam/openfoam2406/etc/bashrc',
  '/usr/lib/openfoam/openfoam2312/etc/bashrc',
  '/usr/lib/openfoam/openfoam2306/etc/bashrc',
];

function shellQuote(s) {
  return `'${String(s).replace(/'/g, `'\\''`)}'`;
}

function toWslPath(winPath) {
  const abs = path.resolve(winPath);
  const m = /^([A-Za-z]):[\\/](.*)$/.exec(abs);
  if (!m) return abs.replace(/\\/g, '/');
  return `/mnt/${m[1].toLowerCase()}/${m[2].replace(/\\/g, '/')}`;
}

function buildSourceSnippet(explicitBashrc = '') {
  if (explicitBashrc) {
    return `set +eu; [ -f ${shellQuote(explicitBashrc)} ] && source ${shellQuote(explicitBashrc)}; set -e`;
  }
  const probes = CANDIDATE_BASHRCS.map(p => `[ -f "${p}" ] && source "${p}"`).join(' || ');
  return `set +eu; if ! command -v foamRun >/dev/null 2>&1 && ! command -v simpleFoam >/dev/null 2>&1; then ${probes} || true; fi; set -e`;
}

export function resolveBackendMode() {
  const req = (process.env.CFDRIVER_EXEC_BACKEND || 'auto').toLowerCase();
  if (req !== 'auto') return req;
  if (process.env.CFDRIVER_SSH_HOST) return 'ssh';
  if (process.platform === 'win32') return 'wsl';
  return 'local';
}

function decodeProcText(buf) {
  if (!buf) return '';
  if (typeof buf === 'string') {
    return buf.includes('\u0000') ? buf.replace(/\u0000/g, '') : buf;
  }
  if (Buffer.isBuffer(buf)) {
    // Detect UTF-16LE output from Windows `wsl.exe` error messages
    let zeros = 0;
    const n = Math.min(buf.length, 256);
    for (let i = 1; i < n; i += 2) if (buf[i] === 0) zeros++;
    if (n >= 8 && zeros >= n / 4) return buf.toString('utf16le').replace(/\u0000/g, '');
    return buf.toString('utf8');
  }
  return String(buf);
}

export function probeEnvironment() {
  const mode = resolveBackendMode();
  const bashrc = process.env.CFDRIVER_OF_BASHRC || '';
  const probeScript = [
    buildSourceSnippet(bashrc),
    'printf "WM_PROJECT_VERSION=%s\\n" "${WM_PROJECT_VERSION:-unknown}"',
    'printf "FOAM_TUTORIALS=%s\\n" "${FOAM_TUTORIALS:-}"',
    'printf "FOAMRUN=%s\\n" "$(command -v foamRun 2>/dev/null || true)"',
    'printf "SIMPLEFOAM=%s\\n" "$(command -v simpleFoam 2>/dev/null || true)"',
    'printf "BLOCKMESH=%s\\n" "$(command -v blockMesh 2>/dev/null || true)"',
    'printf "MPIRUN=%s\\n" "$(command -v mpirun 2>/dev/null || true)"',
  ].join('; ');

  let r;
  if (mode === 'local') {
    r = spawnSync('bash', ['-lc', probeScript], { timeout: 15_000 });
  } else if (mode === 'wsl') {
    r = spawnSync('wsl.exe', ['-e', 'bash', '-lc', probeScript], { timeout: 20_000 });
  } else if (mode === 'ssh') {
    const host = process.env.CFDRIVER_SSH_HOST;
    if (!host) return { available: false, mode, reason: 'CFDRIVER_SSH_HOST is not set' };
    r = spawnSync('ssh', ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10', host, `bash -lc ${shellQuote(probeScript)}`], {
      timeout: 25_000,
    });
  } else {
    return { available: false, mode, reason: `Unsupported CFDRIVER_EXEC_BACKEND=${mode}` };
  }

  const stdoutTxt = decodeProcText(r.stdout);
  const stderrTxt = decodeProcText(r.stderr);
  if ((r.status ?? 1) !== 0) {
    return { available: false, mode, reason: (stderrTxt || stdoutTxt || 'probe failed').trim().slice(0, 400) };
  }
  const kv = {};
  for (const ln of stdoutTxt.split(/\r?\n/)) {
    const idx = ln.indexOf('=');
    if (idx > 0) kv[ln.slice(0, idx).trim()] = ln.slice(idx + 1).trim();
  }
  const hasOf = Boolean(kv.FOAMRUN || kv.SIMPLEFOAM || kv.BLOCKMESH);
  const dialect = kv.FOAMRUN
    ? 'foundation-v13'
    : (kv.WM_PROJECT_VERSION?.startsWith('v2') ? 'esi-v2306' : 'foundation-v10');

  return {
    available: hasOf,
    mode,
    openfoamVersion: kv.WM_PROJECT_VERSION || null,
    inferredDialect: dialect,
    tutorialsDir: process.env.CFDRIVER_OF_TUTORIALS || kv.FOAM_TUTORIALS || null,
    binaries: {
      foamRun: kv.FOAMRUN || null,
      simpleFoam: kv.SIMPLEFOAM || null,
      blockMesh: kv.BLOCKMESH || null,
      mpirun: kv.MPIRUN || null,
    },
  };
}

function normalizeTextLineEndings(dir) {
  const skipDirs = new Set(['.git', 'node_modules', 'processor0']);
  const binaryExts = new Set(['.gz', '.obj', '.stl', '.png', '.pdf', '.zip']);
  function walk(d) {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      if (skipDirs.has(e.name) || /^processor\d+$/.test(e.name)) continue;
      const full = path.join(d, e.name);
      if (e.isDirectory()) walk(full);
      else if (e.isFile() && !binaryExts.has(path.extname(e.name).toLowerCase())) {
        const buf = fs.readFileSync(full);
        if (!buf.subarray(0, 2048).includes(0) && buf.includes(13)) {
          fs.writeFileSync(full, Buffer.from(buf.toString('utf8').replace(/\r\n/g, '\n'), 'utf8'));
        }
      }
    }
  }
  walk(dir);
}

export function executeOpenFoamBash(caseDir, bashCmd, timeoutSec = 600) {
  const absCase = path.resolve(caseDir);
  normalizeTextLineEndings(absCase);
  const mode = resolveBackendMode();
  const bashrc = process.env.CFDRIVER_OF_BASHRC || '';
  const srcSnippet = buildSourceSnippet(bashrc);

  if (mode === 'local') {
    const script = `${srcSnippet}; cd ${shellQuote(absCase)}; ${bashCmd}`;
    const r = spawnSync('timeout', ['--kill-after=5s', `${Math.ceil(timeoutSec)}s`, 'bash', '-c', script], {
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
      timeout: (timeoutSec + 15) * 1000,
    });
    // Fallback if macOS doesn't have GNU `timeout`
    if (r.error && r.error.code === 'ENOENT') {
      const r2 = spawnSync('bash', ['-c', script], {
        encoding: 'utf8',
        maxBuffer: 64 * 1024 * 1024,
        timeout: timeoutSec * 1000,
      });
      return { rc: r2.status ?? 124, stdout: r2.stdout || '', stderr: r2.stderr || '' };
    }
    return { rc: r.status ?? 124, stdout: r.stdout || '', stderr: r.stderr || '' };
  }

  if (mode === 'wsl') {
    const wslCase = toWslPath(absCase);
    const script = `${srcSnippet}; cd ${shellQuote(wslCase)}; timeout --kill-after=5s ${Math.ceil(timeoutSec)}s bash -c ${shellQuote(bashCmd)}`;
    const r = spawnSync('wsl.exe', ['-e', 'bash', '-c', script], {
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
      timeout: (timeoutSec + 20) * 1000,
    });
    return { rc: r.status ?? 124, stdout: r.stdout || '', stderr: r.stderr || '' };
  }

  if (mode === 'ssh') {
    const host = process.env.CFDRIVER_SSH_HOST;
    if (!host) return { rc: 1, stdout: '', stderr: 'CFDRIVER_SSH_HOST is required when CFDRIVER_EXEC_BACKEND=ssh' };
    const remoteRoot = process.env.CFDRIVER_REMOTE_WORK || '/tmp/cfdriver_sandboxes';
    const sbId = crypto.createHash('sha256').update(absCase).digest('hex').slice(0, 16);
    const remoteDir = `${remoteRoot}/sb_${sbId}`;
    const tmpTarUp = path.join(os.tmpdir(), `cfd_up_${sbId}_${process.pid}.tar.gz`);
    const tmpTarDn = path.join(os.tmpdir(), `cfd_dn_${sbId}_${process.pid}.tar.gz`);

    try {
      const pack = spawnSync('tar', ['--exclude=.git', '--exclude=node_modules', '--exclude=processor*', '--exclude=dynamicCode', '-czf', tmpTarUp, '-C', absCase, '.'], {
        encoding: 'utf8',
        timeout: 60_000,
      });
      if ((pack.status ?? 1) !== 0) return { rc: 1, stdout: '', stderr: `Local tar failed: ${pack.stderr}` };

      const upData = fs.readFileSync(tmpTarUp);
      const up = spawnSync('ssh', ['-o', 'BatchMode=yes', host, `mkdir -p ${shellQuote(remoteDir)} && rm -rf ${shellQuote(remoteDir)}/* && tar -xzf - -C ${shellQuote(remoteDir)}`], {
        input: upData,
        timeout: 120_000,
      });
      if ((up.status ?? 1) !== 0) return { rc: 1, stdout: '', stderr: `SSH upload failed: ${(up.stderr || '').toString()}` };

      const runInner = `${srcSnippet}; cd ${shellQuote(remoteDir)}; ${bashCmd}`;
      const execProc = spawnSync('ssh', ['-o', 'BatchMode=yes', host, `timeout --kill-after=5s ${Math.ceil(timeoutSec)}s bash -c ${shellQuote(runInner)}`], {
        encoding: 'utf8',
        maxBuffer: 64 * 1024 * 1024,
        timeout: (timeoutSec + 25) * 1000,
      });

      const dl = spawnSync('ssh', ['-o', 'BatchMode=yes', host, `cd ${shellQuote(remoteDir)} && tar --exclude='./processor*' --exclude='./dynamicCode' -czf - .`], {
        maxBuffer: 256 * 1024 * 1024,
        timeout: 180_000,
      });
      if ((dl.status ?? 1) === 0 && dl.stdout?.length) {
        fs.writeFileSync(tmpTarDn, dl.stdout);
        spawnSync('tar', ['-xzf', tmpTarDn, '-C', absCase], { timeout: 60_000 });
      }
      return { rc: execProc.status ?? 124, stdout: execProc.stdout || '', stderr: execProc.stderr || '' };
    } finally {
      try { fs.rmSync(tmpTarUp, { force: true }); } catch {}
      try { fs.rmSync(tmpTarDn, { force: true }); } catch {}
    }
  }

  return { rc: 1, stdout: '', stderr: `Unknown backend mode: ${mode}` };
}
