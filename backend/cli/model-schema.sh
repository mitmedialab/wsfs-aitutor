#!/usr/bin/env bash
set -euo pipefail

usage() {
    echo "Usage: $(basename "$0") [--dependencies true|false] [--no-dependencies] [--indexes true|false] [--clipboard true|false] [--no-clipboard] <ModelClassName>"
    echo "Examples:"
    echo "  $(basename "$0") User"
    echo "  $(basename "$0") --dependencies false Chunk"
    echo "  $(basename "$0") --no-dependencies Chunk"
    echo "  $(basename "$0") --indexes true --clipboard false User"
}

DEPENDENCIES="true"
SHOW_INDEXES="false"
COPY_TO_CLIPBOARD="true"
POSITIONAL=()

while [[ $# -gt 0 ]]; do
    case "$1" in
        --dependencies)
            if [[ $# -lt 2 ]]; then
                echo "Error: --dependencies requires a value: true or false"
                usage
                exit 1
            fi
            case "${2,,}" in
                true|false)
                    DEPENDENCIES="${2,,}"
                    shift 2
                    ;;
                *)
                    echo "Error: --dependencies must be 'true' or 'false'"
                    usage
                    exit 1
                    ;;
            esac
            ;;
        --no-dependencies)
            DEPENDENCIES="false"
            shift
            ;;
        --indexes)
            if [[ $# -lt 2 ]]; then
                echo "Error: --indexes requires a value: true or false"
                usage
                exit 1
            fi
            case "${2,,}" in
                true|false)
                    SHOW_INDEXES="${2,,}"
                    shift 2
                    ;;
                *)
                    echo "Error: --indexes must be 'true' or 'false'"
                    usage
                    exit 1
                    ;;
            esac
            ;;
        --clipboard)
            if [[ $# -lt 2 ]]; then
                echo "Error: --clipboard requires a value: true or false"
                usage
                exit 1
            fi
            case "${2,,}" in
                true|false)
                    COPY_TO_CLIPBOARD="${2,,}"
                    shift 2
                    ;;
                *)
                    echo "Error: --clipboard must be 'true' or 'false'"
                    usage
                    exit 1
                    ;;
            esac
            ;;
        --no-clipboard)
            COPY_TO_CLIPBOARD="false"
            shift
            ;;
        -h|--help)
            usage
            exit 0
            ;;
        --*)
            echo "Error: unknown option '$1'"
            usage
            exit 1
            ;;
        *)
            POSITIONAL+=("$1")
            shift
            ;;
    esac
done

if [[ ${#POSITIONAL[@]} -ne 1 ]]; then
    usage
    exit 1
fi

MODEL_NAME="${POSITIONAL[0]}"
REPO_ROOT="$(git rev-parse --show-toplevel)"
BACKEND_DIR="$REPO_ROOT/backend"
PYTHON_BIN="$BACKEND_DIR/.venv/bin/python"

if [[ ! -x "$PYTHON_BIN" ]]; then
  echo "Error: Python executable not found at $PYTHON_BIN"
  echo "Activate/create the backend virtualenv first."
  exit 1
fi

cd "$BACKEND_DIR"

SCHEMA_OUTPUT="$({ PYTHONPATH="$BACKEND_DIR${PYTHONPATH:+:$PYTHONPATH}" "$PYTHON_BIN" - "$MODEL_NAME" "$DEPENDENCIES" "$SHOW_INDEXES" <<'PY'
import sys
import inspect
import importlib
import pkgutil
from typing import Optional

from sqlalchemy.schema import CreateTable, CreateIndex
from sqlalchemy.dialects import postgresql
from sqlalchemy.sql.schema import Table

import database.models as models_pkg
import database.models.all  # noqa: F401  # Ensures metadata/classes are registered

model_name = sys.argv[1]
include_dependencies = sys.argv[2].lower() == "true"
show_indexes = sys.argv[3].lower() == "true"


def find_model_class(name: str) -> Optional[type]:
    for module_info in pkgutil.walk_packages(models_pkg.__path__, models_pkg.__name__ + "."):
        module_name = module_info.name
        if ".__tests__" in module_name:
            continue
        module = importlib.import_module(module_name)
        for class_name, cls in inspect.getmembers(module, inspect.isclass):
            if class_name == name:
                return cls
    return None


model_cls = find_model_class(model_name)
if model_cls is None:
    print(f"Error: model class '{model_name}' was not found under database.models.*", file=sys.stderr)
    sys.exit(2)

table = getattr(model_cls, "__table__", None)
if table is None:
    print(
        f"Error: class '{model_name}' does not map to a SQL table (missing __table__).",
        file=sys.stderr,
    )
    sys.exit(3)


def print_table_schema(table_obj: Table):
    print(f"-- Table: {table_obj.name}")
    print(CreateTable(table_obj).compile(dialect=postgresql.dialect()))
    if show_indexes:
        for index in sorted(table_obj.indexes, key=lambda idx: idx.name or ""):
            print()
            print(CreateIndex(index).compile(dialect=postgresql.dialect()))


def print_table_with_dependencies(root: Table):
    visited: set[str] = set()

    def visit(current: Table):
        if current.name in visited:
            return
        visited.add(current.name)

        for fk in current.foreign_keys:
            dependency = fk.column.table
            if dependency.name not in visited:
                visit(dependency)

        print()
        print_table_schema(current)

    visit(root)


print(f"-- Model: {model_cls.__module__}.{model_cls.__name__}")
print(f"-- Include dependencies: {include_dependencies}")
print(f"-- Include indexes: {show_indexes}")

if include_dependencies:
    print_table_with_dependencies(table)
else:
    print()
    print_table_schema(table)
PY
})"

echo "$SCHEMA_OUTPUT"

CLIPBOARD_OUTPUT="$(printf '%s\n' "$SCHEMA_OUTPUT" | awk '
    /^-- Model: / {next}
    /^-- Include dependencies: / {next}
    /^-- Include indexes: / {next}
    {print}
')"

copy_with_osc52() {
    local data="$1"
    if [[ -z "${TERM:-}" ]]; then
        return 1
    fi
    local b64
    b64="$(printf '%s' "$data" | base64 -w 0)"
    printf '\033]52;c;%s\a' "$b64"
    return 0
}

if [[ "$COPY_TO_CLIPBOARD" == "true" ]]; then
    if command -v pbcopy >/dev/null 2>&1; then
        printf '%s' "$CLIPBOARD_OUTPUT" | pbcopy
        echo
        echo "[model-schema] Copied output to clipboard via pbcopy."
    elif command -v wl-copy >/dev/null 2>&1; then
        printf '%s' "$CLIPBOARD_OUTPUT" | wl-copy
        echo
        echo "[model-schema] Copied output to clipboard via wl-copy."
    elif command -v xclip >/dev/null 2>&1; then
        printf '%s' "$CLIPBOARD_OUTPUT" | xclip -selection clipboard
        echo
        echo "[model-schema] Copied output to clipboard via xclip."
    elif command -v xsel >/dev/null 2>&1; then
        printf '%s' "$CLIPBOARD_OUTPUT" | xsel --clipboard --input
        echo
        echo "[model-schema] Copied output to clipboard via xsel."
    elif copy_with_osc52 "$CLIPBOARD_OUTPUT"; then
        echo
        echo "[model-schema] Sent clipboard payload via OSC 52 (works in many dev-container terminals)."
    else
        echo
        echo "[model-schema] Clipboard copy requested, but no supported clipboard method was found."
    fi
fi
