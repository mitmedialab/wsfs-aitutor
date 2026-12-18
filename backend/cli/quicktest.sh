#!/bin/bash
# Runs backend tests on a warm pytest server: one test in about half a second.
# See backend/README.md, and backend/quicktest/client.py for every option.
#
#   ./backend/cli/quicktest.sh backend/routes/__tests__/auth.py::test_a_live_session_is_renewed
#   ./backend/cli/quicktest.sh backend/routes/__tests__/auth.py -x
#   ./backend/cli/quicktest.sh                    # everything
#   ./backend/cli/quicktest.sh --status | --stop | --restart | --log-path
exec python3 "$(dirname "${BASH_SOURCE[0]}")/../quicktest/client.py" "$@"
