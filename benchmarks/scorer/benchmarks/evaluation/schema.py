from __future__ import annotations

from pathlib import Path
from typing import Any

from jsonschema import Draft202012Validator, FormatChecker

from .io import read_object


SCHEMA_ROOT = Path(__file__).resolve().parents[2] / "schemas"


def validate(value: Any, schema_name: str) -> None:
    schema = read_object(SCHEMA_ROOT / schema_name)
    validator = Draft202012Validator(schema, format_checker=FormatChecker())
    errors = sorted(validator.iter_errors(value), key=lambda error: list(error.absolute_path))
    if errors:
        error = errors[0]
        location = ".".join(str(item) for item in error.absolute_path) or "<root>"
        raise ValueError(f"{schema_name} validation failed at {location}: {error.message}")
