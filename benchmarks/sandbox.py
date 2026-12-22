"""Site adapter for isolated clean35 execution with disjoint 2-core EPYC L3 CCD slot pinning."""
import os
from pathlib import Path
import platform
import re
import sys

import sandbox_stock as stock

BASE = Path(os.environ.get('CFDRIVER_ROOT', Path(__file__).resolve().parents[1]))
PYTHON = 'cpython-3.11.18-linux-x86_64-gnu'


def parse_cpu_pair() -> str:
    raw = os.environ.get('CFDRIVER_CPU_PAIR', '').strip()
    if raw:
        parts = [p.strip() for p in raw.split(',') if p.strip()]
        if len(parts) != 2 or any(not p.isdigit() or not (0 <= int(p) < 64) for p in parts) or parts[0] == parts[1]:
            raise ValueError(f'Invalid 2-core CPU pair: {raw}')
        return f'{int(parts[0])},{int(parts[1])}'
    allowed = sorted(os.sched_getaffinity(0))
    if len(allowed) < 2:
        raise RuntimeError('Insufficient CPU allocation')
    return f'{allowed[0]},{allowed[1]}'


def command(directory, role, ver, limit, job):
    if os.environ.get('CFDRIVER_EXPECTED_HOST') and platform.node() != os.environ['CFDRIVER_EXPECTED_HOST']:
        raise RuntimeError('Wrong compute node')
    stock_role = 'cfdriver' if role == 'direct' else role
    args = stock.command(directory, stock_role, str(ver), int(limit), job)

    py = BASE / 'python' / PYTHON
    target = Path('/home/ubuntu/.local/share/uv/python') / PYTHON
    old = str(stock.BASE) + '/'
    for i, arg in enumerate(args):
        if arg == '--ro-bind' and args[i + 1].startswith(old):
            rel = args[i + 1][len(old):]
            # Map clean34 shared read-only deps/bin/tokenizer cleanly
            args[i + 1] = str(BASE / rel)
    markers = [i for i in range(len(args) - 2) if args[i] == '--ro-bind' and args[i + 2] == str(stock.PY)]
    if len(markers) != 2:
        raise RuntimeError('Unexpected stock Python mounts')
    args[markers[0] + 1 : markers[0] + 3] = [str(py), str(target)]

    if role == 'direct':
        for dest in ('/opt/driver', '/opt/tools/cfdriver', '/opt/tutorial-library/cfdriver_of13_tutorial_index_v25.json'):
            if dest in args:
                idx = args.index(dest)
                assert args[idx - 2] == '--ro-bind'
                del args[idx - 2 : idx + 1]
        if '/opt/tutorial-library' in args:
            s_idx = args.index('--symlink', args.index('/opt/tutorial-library'))
            assert args[s_idx + 2] == '/opt/tutorial-library/tutorials'
            del args[s_idx - 2 : s_idx + 3]

    pair = parse_cpu_pair()
    pos = args.index('nice')
    args[pos:pos] = ['taskset', '--cpu-list', pair]
    pos = args.index('--bind')
    args[pos:pos] = ['--setenv', 'OMPI_MCA_hwloc_base_binding_policy', 'none']
    return args


if __name__ == '__main__':
    job, role, ver, limit = sys.argv[1:5]
    if not re.fullmatch('[0-9a-f]{24}', job):
        raise ValueError('Invalid job ID')
    directory = BASE / 'clean35' / 'work' / job
    if directory.resolve() != directory or not directory.is_dir():
        raise ValueError('Missing workspace')
    cmd = command(directory, role, ver, int(limit), job) + sys.argv[5:]
    os.execvp(cmd[0], cmd)
