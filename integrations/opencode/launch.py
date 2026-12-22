"""Host-side OpenCode v2.2.5 entry point wired to frozen CFDriver v3.5 bundle 4ab6cb9e3584dd56ce9c658e4f3f427f7d661b0f26d6b825de9b8ad19b80aba9."""
from pathlib import Path
import os
import re
import sys

ROOT = Path(os.environ.get('CFDRIVER_ROOT', Path(__file__).resolve().parents[2]))
KEY = '4ab6cb9e3584dd56ce9c658e4f3f427f7d661b0f26d6b825de9b8ad19b80aba9'
DIST = ROOT / 'clean35/dist' / KEY
sys.path.insert(0, str(DIST))
import sandbox


def argv(work, role, limit, job, release):
    if role not in ('direct', 'assisted', 'score') or not re.fullmatch('[0-9a-f]{24}', job):
        raise ValueError('Invalid arm or id')
    if work.resolve() != work or not work.is_dir() or not release.is_relative_to(ROOT / 'ocpair/dist'):
        raise ValueError('Invalid root')
    args = sandbox.command(work, 'score' if role == 'score' else ('direct' if role == 'direct' else 'cfdriver'), '13', limit, job)
    if role == 'score':
        return args + ['python', '-B', '/opt/scorer/measure.py']
    if '/opt/worker.py' in args:
        i = args.index('/opt/worker.py')
        assert args[i - 2] == '--ro-bind'
        del args[i - 2 : i + 1]
    if role == 'assisted':
        i = args.index('/opt/tools/cfdriver')
        args[i - 1] = str(release / 'instrument.sh')
        args[i + 1 : i + 1] = ['--ro-bind', str(DIST / 'cfdriver'), '/opt/tools/driver-original']
    i = args.index('--bind')
    args[i:i] = ['--ro-bind', str(ROOT / 'ocpair/opencode'), '/opt/oc/bin/opencode', '--ro-bind', str(release / 'worker.py'), '/opt/oc/worker.py']
    return args + ['python', '-B', '/opt/oc/worker.py']


if __name__ == '__main__':
    job, arm, seconds = sys.argv[1:]
    args = argv(ROOT / 'ocpair/work' / job, arm, int(seconds), job, Path(__file__).resolve().parent)
    os.execvp(args[0], args)
