#!/bin/bash

# Whether the prices the tutor's spending is counted at (backend/llms/prices.py)
# are still what OpenRouter's and LiteLLM's public lists say.
#
#   ./backend/cli/check-prices.sh                    every model with a price
#   ./backend/cli/check-prices.sh claude-opus-5-6    and one that has none yet
#
# It changes nothing: check what it prints on the provider's own page, and
# write it in prices.py. No key is needed, and nothing is sent but the models'
# names. Exits 1 when something differs or has no price, 2 when neither list
# could be read. See backend/scripts/check_prices.py.

set -euo pipefail

case "${1:-}" in
    -h|--help) sed -n '3,12p' "$0" | sed 's/^# \?//'; exit 0 ;;
esac

cd "$(git -C "$(dirname "${BASH_SOURCE[0]}")" rev-parse --show-toplevel)/backend"
exec poetry run python -m scripts.check_prices "$@"
