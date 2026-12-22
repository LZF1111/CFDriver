import json
import sys

from .cli import main

try:
    raise SystemExit(main())
except (OSError, ValueError, RuntimeError, json.JSONDecodeError) as exc:
    print(f"foambench-evaluate: error: {exc}", file=sys.stderr)
    raise SystemExit(2)
