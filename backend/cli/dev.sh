#!/bin/bash

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DOCKER_DIR="$SCRIPT_DIR/../docker"
source "$SCRIPT_DIR/instance.sh"

# A setting from the shell, else from backend/.env (the file the backend reads),
# else nothing. Read, not sourced: `.env` is data.
setting() {
    if [ -n "${!1:-}" ]; then printf '%s' "${!1}"; return; fi
    [ -f "$SCRIPT_DIR/../.env" ] || return 0
    sed -n "s/^[[:space:]]*$1[[:space:]]*=[[:space:]]*//p" "$SCRIPT_DIR/../.env" \
        | tail -n 1 | sed -e 's/[[:space:]]*$//' -e 's/^"\(.*\)"$/\1/' -e "s/^'\(.*\)'\$/\1/"
}

# WHICH COLLABORATION SERVICE (see COLLABORATION.md). Under y-sweet, its
# container starts beside the backend, which is pointed at it unless
# Y_SWEET_CONNECTION_STRING names another.
export COLLABORATION="$(setting COLLABORATION)"
export COLLABORATION="${COLLABORATION:-none}"
services=(app db)
if [ "$COLLABORATION" = y-sweet ]; then
    services+=(y-sweet)
    Y_SWEET_CONNECTION_STRING="$(setting Y_SWEET_CONNECTION_STRING)"
    [ -n "$Y_SWEET_CONNECTION_STRING" ] && export Y_SWEET_CONNECTION_STRING
fi

# WHERE A LAUNCH FROM A COURSE LANDS (see LTI.md): the compose file's default
# unless set.
LTI_TOOL_URL="$(setting LTI_TOOL_URL)"
[ -n "$LTI_TOOL_URL" ] && export LTI_TOOL_URL

# ONE MORE COMPOSE FILE, laid over the dev one, when DEV_COMPOSE_OVERRIDE
# names it: how `tour/demo.sh` points this backend at its stand-in model
# (tour/stand-in-model/compose.yml). From the shell only.
files=(-f "$DOCKER_DIR/dev.compose.yml")
[ -n "${DEV_COMPOSE_OVERRIDE:-}" ] && files+=(-f "$DEV_COMPOSE_OVERRIDE")

docker compose "${files[@]}" --profile y-sweet down

docker compose "${files[@]}" up --build "${services[@]}"

