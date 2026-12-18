#!/bin/bash

BACKEND_DIR="$(git rev-parse --show-toplevel)/backend"

source "$BACKEND_DIR/.venv/bin/activate"

SCRIPTS_PATH="$BACKEND_DIR/scripts"

export PYTHONPATH="${BACKEND_DIR}:${PYTHONPATH}"

python -m scripts.generate_openapi --output "$BACKEND_DIR/generated/openapi.json"

deactivate