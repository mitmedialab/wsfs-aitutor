#!/bin/bash

# Is anything wrong that somebody should be told about? Nothing said, and 0,
# when all is well.
#
#   ./backend/cli/alert.sh             the quick checks
#   ./backend/cli/alert.sh --nightly   ... and those that read the whole database
#
# From cron (crontab -e):
#
#   */5 * * * * cd ~/wsfs-aitutor && ./backend/cli/alert.sh >/dev/null 2>&1
#   41 4 * * *  cd ~/wsfs-aitutor && ./backend/cli/alert.sh --nightly >/dev/null 2>&1
#
# It tells ALERT_WEBHOOK_URL or ALERT_COMMAND (backend/.env): when something
# goes wrong, again every ALERT_AGAIN_HOURS while it stays wrong, and once when
# all is well again; and at the next run what could not be told at this one.
# This host can't tell anybody that it is down: have
# something elsewhere ask https://<your host>/readyz as well (DEPLOY.md).
#
# What counts as wrong, from the environment or backend/.env:
#
# ALERT_MIN_FREE_DISK_MB  free space on any disk in use (default 5120). Under
#                         READY_MIN_FREE_DISK_MB (1024) /readyz fails too
# ALERT_BACKUP_HOURS      the newest backup's age (default 3)
# ALERT_FAILED_REQUESTS   requests answered 500 or above, but 503 (busy, and
#                         tried again), in ten minutes (default 10)
# ALERT_FAILED_ANSWERS    tutor answers that failed in ten minutes (default 3)
# ALERT_UNSTORED_SECONDS  how long the documents' host has had something typed
#                         that it could not give the backend, has left
#                         something at the backend unmerged, or has lacked
#                         characters that something was typed after (default
#                         120)

set -uo pipefail

REPO_DIR="$(git -C "$(dirname "${BASH_SOURCE[0]}")" rev-parse --show-toplevel)"
BACKEND_DIR="$REPO_DIR/backend"
# shellcheck source=instance.sh
source "$BACKEND_DIR/cli/instance.sh"
# shellcheck source=host.sh
source "$BACKEND_DIR/cli/host.sh"

limit() { local value; value="$(option "$1")"; printf '%s\n' "${value:-$2}"; }

# Each problem is a kind, which stays the same while it lasts, and what to say.
kinds=()
problems=()
wrong() { kinds+=("$1"); problems+=("$2"); }

# --- Does it answer, the way browsers ask? ----------------------------------------

site="$(setting SITE_ADDRESS)"
port="${AI_TUTOR_HTTPS_PORT:-443}"
if ! said="$(curl -sS -m 15 --noproxy '*' -w ' (HTTP %{http_code})' --resolve "$site:$port:127.0.0.1" "https://$site:$port/healthz" 2>&1)" \
    || [[ "$said" != *'"ok"'* ]]; then
    wrong site "https://$site doesn't answer: $(printf '%s' "$said" | tr '\n' ' ' | cut -c1-200)"
fi
ready="$(docker exec "$AI_TUTOR_BACKEND_CONTAINER" python -c "$SAY_READY" 2>/dev/null)"
if [ -z "$ready" ]; then
    wrong ready "the backend doesn't answer (docker says: $(docker inspect -f '{{.State.Status}}, restarted {{.RestartCount}} times' "$AI_TUTOR_BACKEND_CONTAINER" 2>&1))"
elif [[ "$ready" != *'"status":"ready"'* ]]; then
    wrong ready "the backend is not ready: $ready"
fi

if ! said="$(documents_say)"; then
    wrong together "the documents' host doesn't answer, so people see each other's typing late (docker says: $(docker inspect -f '{{.State.Status}}, restarted {{.RestartCount}} times' "$AI_TUTOR_HOCUSPOCUS_CONTAINER" 2>&1))"
else
    read -r _ _ unstored oldest why unmerged unmerged_for waiting waiting_for silent incomplete incomplete_for <<<"$said"
    late="$(limit ALERT_UNSTORED_SECONDS 120)"
    case "$why" in
        backend-refuses) wrong together "the backend refuses the documents' host, so nobody can join a file, and people see each other's typing late: the two have different values of HOCUSPOCUS_SECRET (./backend/cli/prod.sh starts both with the one in backend/.env)" ;;
        # It says this from its start until the backend's first answer, some seconds.
        backend-silent) [ "$silent" -lt 30 ] || wrong together "the backend has not answered the documents' host for $silent seconds (./backend/cli/prod-compose.sh logs hocuspocus says what it asked)" ;;
    esac
    if [ "$oldest" -ge "$late" ]; then
        wrong unstored "the documents' host has not been able to store $unstored open files for $oldest seconds: what is typed in them is in people's pages and its memory only (./backend/cli/prod-compose.sh logs hocuspocus says why)"
    fi
    if [ "$unmerged_for" -ge "$late" ] || [ "$waiting_for" -ge "$late" ]; then
        wrong unmerged "$((unmerged > waiting ? unmerged : waiting)) files have waited $((unmerged_for > waiting_for ? unmerged_for : waiting_for)) seconds for the documents' host to merge what was typed or written in them: it is stored, and the files or the open pages don't say it yet (./backend/cli/prod-compose.sh logs hocuspocus names each file the backend won't hand over, and for those ./backend/cli/prod-compose.sh logs backend says why, under the file's id)"
    fi
    if [ "$incomplete_for" -ge "$late" ]; then
        wrong incomplete "$incomplete files hold something typed after characters that the documents' host never got, for $incomplete_for seconds: every save is stored, and what several people type there isn't put together until somebody who typed there as that began opens the file again in the same browser (which files, and who: DEPLOY.md, \"When something is wrong\")"
    fi
fi

# --- Disks, and backups -------------------------------------------------------------

mkdir -p "$(backup_dir)"
while read -r free mount; do
    if [ "$free" -lt "$(limit ALERT_MIN_FREE_DISK_MB 5120)" ]; then
        wrong "disk$mount" "$free MB left on the disk at $mount"
    fi
done < <(df -Pm / "$BACKEND_DIR" "$(backup_dir)" "$(docker info -f '{{.DockerRootDir}}' 2>/dev/null || echo /)" 2>/dev/null \
    | awk 'NR > 1 && !seen[$1]++ { print $4, $6 }')

age="$(backup_age_hours)"
if [ -z "$age" ]; then
    wrong backup "there is no backup in $(backup_dir)"
elif [ "$age" -ge "$(limit ALERT_BACKUP_HOURS 3)" ]; then
    wrong backup "the newest backup is $age hours old"
fi

# --- What failed in the last ten minutes ----------------------------------------------

recent="$(backend_log 10)"
failed="$(grep -E "^[^ ]+ INFO [^ ]+ utils\.logs: " <<<"$recent" | grep -E "' 5[0-9][0-9] [0-9]+ ms$" | grep -vc "' 503 ")"
if [ "$failed" -ge "$(limit ALERT_FAILED_REQUESTS 10)" ]; then
    wrong requests "$failed requests failed in ten minutes ($(basename "$BACKEND_DIR")/cli/health.sh 1 shows which)"
fi
answers="$(grep -E "^[^ ]+ ERROR .* The tutor stopped before finishing: " <<<"$recent")"
count="$(grep -c . <<<"$answers")"
if [ "$count" -ge "$(limit ALERT_FAILED_ANSWERS 3)" ]; then
    wrong answers "the tutor failed $count times in ten minutes, last with: $(tail -n 1 <<<"$answers" | sed 's/.*before finishing: //' | cut -c1-200)"
fi

# --- Once a night: what reads the whole database ----------------------------------------
#
# Each is a script the backend's image holds, run beside the serving one. It
# leaves with something other than 0, having said why, when it finds
# something. ADD ANOTHER HERE.

if [ "${1:-}" = "--nightly" ]; then
    if [ -z "$(setting BLOB_S3_BUCKET)" ]; then
        if ! missing="$(blobs_missing "$(db_name)" 2>/dev/null)"; then
            wrong blobs "whether every stored file is in backend/blobs can't be told: the database didn't answer that"
        elif [ "$missing" -ne 0 ]; then
            wrong blobs "$missing stored files that people's work names are not in backend/blobs. A backup may hold them (blobs/ beside the dumps)"
        fi
    fi
    # shellcheck disable=SC2043
    for script in scripts/check_history.py; do
        [ -f "$BACKEND_DIR/$script" ] || continue
        if ! said="$("$BACKEND_DIR/cli/prod-compose.sh" run --rm --no-deps -T app python "$script" 2>&1)"; then
            wrong "nightly $script" "$script found something: $(grep -v '^ Container ' <<<"$said" | tail -n 3 | tr '\n' ' ' | cut -c1-300)"
        fi
    done
fi

# --- Tell --------------------------------------------------------------------------------

STATE="$(backup_dir)/.alerts$([ "${1:-}" != "--nightly" ] || echo -nightly)"
now="$(date +%s)"
{ read -r told_at; read -r told; } 2>/dev/null <"$STATE" || true
wrong_now="$(printf '%s;' ${kinds[@]+"${kinds[@]}"})"
[ ${#kinds[@]} -gt 0 ] || wrong_now=""

if [ -z "$wrong_now" ]; then
    if [ -z "${told:-}" ] || notify "All is well again."; then rm -f "$STATE"; fi
    exit 0
fi
if [ "$wrong_now" = "${told:-}" ] && [ $((now - ${told_at:-0})) -lt $(($(limit ALERT_AGAIN_HOURS 6) * 3600)) ]; then
    printf '%s\n' "${problems[@]}" >&2
    exit 1
fi
if notify "$(printf '%s\n' "${problems[@]}")"; then printf '%s\n%s\n' "$now" "$wrong_now" >"$STATE"; fi
exit 1
