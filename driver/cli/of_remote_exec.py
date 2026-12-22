"""Portable local bash execution wrapper with wall-clock timeout for OpenFOAM runs."""
import argparse
import os
import sys
from pathlib import Path

p = argparse.ArgumentParser()
p.add_argument('mode', choices=['exec-bash'])
p.add_argument('--cwd', required=True, type=Path)
p.add_argument('--timeout', type=int, default=3600)
pos = sys.argv.index('--')
a = p.parse_args(sys.argv[1:pos])
allowed = os.environ.get('CFDRIVER_ALLOWED_ROOT', '')
cwd_res = a.cwd.resolve()
if not cwd_res.is_dir() or a.timeout <= 0:
    raise ValueError('Invalid execution directory or timeout limit')
if allowed and not cwd_res.is_relative_to(Path(allowed).resolve()):
    raise ValueError('Working directory outside CFDRIVER_ALLOWED_ROOT')
os.chdir(cwd_res)
os.execvp('timeout', ['timeout', '-k', '8', str(min(3600, a.timeout)), 'bash', '-c', sys.argv[pos + 1]])
