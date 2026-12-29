# shellcheck shell=bash
# Sourced, not run. What the scripts that look after the production host
# share: reading backend/.env, and telling somebody when something is wrong.
# The script that sources it has set BACKEND_DIR.

# The value backend/.env gives NAME (the last line that sets it, quotes
# removed): what the backend itself is started with. Read, never printed.
setting() {
    [ ! -f "$BACKEND_DIR/.env" ] || sed -n "s/^[[:space:]]*$1[[:space:]]*=[[:space:]]*//p" "$BACKEND_DIR/.env" | tail -n 1 \
        | sed -E 's/[[:space:]]+#.*$//; s/^"(.*)"$/\1/; s/^'"'"'(.*)'"'"'$/\1/'
}

# The same for what only these scripts read, which the shell running one may
# set for itself: BACKUP_DIR=/mnt/other ./backend/cli/backup.sh
option() {
    if [ -n "${!1:-}" ]; then printf '%s\n' "${!1}"; else setting "$1"; fi
}

# The database's name and its user, as common.compose.yml gives them to it.
db_name() { local name; name="$(option DB_NAME)"; printf '%s\n' "${name:-postgres}"; }
db_user() { local name; name="$(option DB_USER)"; printf '%s\n' "${name:-postgres}"; }

# One or more statements (-c ...) on the database named first, as bare rows.
query() {
    local db="$1"; shift
    docker exec "$AI_TUTOR_DB_CONTAINER" psql -U "$(db_user)" -d "$db" -v ON_ERROR_STOP=1 -qAt "$@"
}

# Tell whoever looks after this host. ALERT_COMMAND gets the message on its
# standard input; ALERT_WEBHOOK_URL gets it as JSON, {"text": "..."}, which
# Slack and its likes take. With neither, it is only printed. Fails when one is
# set and nobody was told, for a caller that can say it again.
notify() {
    local message command url told=1
    # Whole characters, and none that JSON or a terminal minds: what is quoted
    # may have been cut in the middle of one, and a webhook refuses such a text.
    message="$(printf '%s' "$1" | iconv -c -f UTF-8 -t UTF-8 2>/dev/null | tr '\t' ' ' | tr -d '\000-\010\013-\037\177')" || true
    message="$(hostname): ${message:-$1}"
    echo "$message" >&2
    command="$(option ALERT_COMMAND)"
    url="$(option ALERT_WEBHOOK_URL)"
    if [ -z "$command$url" ]; then return 0; fi
    if [ -n "$command" ]; then
        if printf '%s\n' "$message" | bash -c "$command" >&2; then told=0; else
            echo "(ALERT_COMMAND failed: the message above went nowhere)" >&2
        fi
    fi
    if [ -n "$url" ]; then
        if printf '{"text": "%s"}' "$(printf '%s' "$message" | sed 's/\\/\\\\/g; s/"/\\"/g' | sed ':a;N;$!ba;s/\n/\\n/g')" \
            | curl -fsS -m 20 -H 'Content-Type: application/json' --data-binary @- "$url" >/dev/null; then told=0; else
            echo "(ALERT_WEBHOOK_URL failed: the message above went nowhere)" >&2
        fi
    fi
    return "$told"
}

# Where backups go: outside the checkout on purpose. A dump holds every
# student's work, and nothing in it may be committed or built into an image.
backup_dir() {
    local dir
    dir="$(option BACKUP_DIR)"
    printf '%s\n' "${dir:-$HOME/wsfs-aitutor-backups}"
}

# The newest finished dump, or nothing. By the time in its name, which a copy
# keeps and a file's own time may not. `newest_dump Z`: of those with no label,
# which is what cron makes, and not prod.sh.
newest_dump() {
    find "$(backup_dir)" -maxdepth 1 -name "wsfs-aitutor-*${1:-}.dump" -printf '%f\n' 2>/dev/null | sort | tail -n 1
}

# How many hours ago the newest dump was made (`Z`: as above), or nothing when
# there is none.
backup_age_hours() {
    local stamp
    stamp="$(newest_dump "${1:-}" | sed -nE 's/^wsfs-aitutor-([0-9]{4})([0-9]{2})([0-9]{2})T([0-9]{2})([0-9]{2})([0-9]{2})Z.*/\1-\2-\3 \4:\5:\6/p')"
    [ -z "$stamp" ] || echo $((($(date -u +%s) - $(date -u -d "$stamp" +%s)) / 3600))
}

# Whether the backend is ready, asked from inside its container.
answers() {
    docker exec "$AI_TUTOR_BACKEND_CONTAINER" python -c \
        "import urllib.request; urllib.request.urlopen('http://localhost:80/readyz', timeout=5)" >/dev/null 2>&1
}

# What the documents' host (hocuspocus/) says of itself, on one line. Four
# numbers: documents open, connections to them, documents it has not given the
# backend all of, and for how many seconds the oldest of those. Then what is
# wrong with it, in its own word (`why` in hocuspocus/src/documents.ts), or
# "well". Then how many files have a write from outside that it has not merged,
# and for how many seconds; how many wait for it at the backend, and how long;
# for how many seconds the backend has not answered it; and how many hold
# something typed after characters that it never got, and how long. Fails when it
# doesn't answer. It answers 503 when something is wrong, and says all this then too.
documents_say() {
    docker exec "$AI_TUTOR_HOCUSPOCUS_CONTAINER" node -e \
        "fetch('http://localhost:1234/health', { signal: AbortSignal.timeout(5000) }).then((answer) => answer.json()).then((said) => console.log(said.documents, said.connections, said.unstored ?? 0, said.oldestUnstoredSeconds ?? 0, said.why ?? 'well', said.unmerged ?? 0, said.oldestUnmergedSeconds ?? 0, said.waiting ?? 0, said.oldestWaitingSeconds ?? 0, said.backendSilentSeconds ?? 0, said.incomplete ?? 0, said.oldestIncompleteSeconds ?? 0), () => process.exit(1))" 2>/dev/null
}

# Whether it is up, and the backend that runs now answers it. It says that it is
# well for a minute and a half after its last answer, which may be from the
# backend before this one: so it must have had one since this one started, to the
# whole second. It asks every half minute. One that is only late with some file
# ("owed") counts: a file that can't be stored is no reason to go back to the
# version before. alert.sh tells of it.
documents_answer() {
    local started age said why silent
    # First: what is asked after it can only make the silence longer.
    started="$(docker inspect -f '{{.State.StartedAt}}' "$AI_TUTOR_BACKEND_CONTAINER" 2>/dev/null)" || return 1
    age=$(($(date +%s%3N) - $(date -d "$started" +%s%3N))) || return 1
    said="$(documents_say)" || return 1
    read -r _ _ _ _ why _ _ _ _ silent _ <<<"$said"
    [[ "$why" == well || "$why" == owed ]] && [ $(((${silent:-0} + 1) * 1000)) -le "$age" ]
}

# Python for the backend's container: print what /readyz answers, whether it
# is ready or not.
# shellcheck disable=SC2034
SAY_READY='
import urllib.error, urllib.request
try:
    print(urllib.request.urlopen("http://localhost:80/readyz", timeout=5).read().decode())
except urllib.error.HTTPError as refused:
    print(refused.read().decode())
'

# How many stored files the database named first names that backend/blobs
# lacks: files' own bytes, the loose ones (plots, pictures on a board, the
# tutor's figures), the pictures sent with a question, and what refused writes
# held. A write refused because its bytes never came names nothing stored.
blobs_missing() {
    local digest missing=0 named
    named="$(query "$1" -c "
        select hash from wsfs_blob_content
        union select hash from wsfs_loose_blobs
        union select picture from wsfs_chat_attachments where picture is not null
        union select hash from wsfs_refused_blob_content where reason <> 'content bytes were never stored'")" || return 1
    while IFS= read -r digest; do
        [ -z "$digest" ] || [ -e "$BACKEND_DIR/blobs/$digest" ] || missing=$((missing + 1))
    done <<<"$named"
    echo "$missing"
}

# Wait until the database's container answers. Asked over TCP: a new one first
# runs for a second or so to be set up, listening on its own socket only, and
# then restarts.
wait_for_db() {
    local _
    for _ in $(seq 1 60); do
        if docker exec "$AI_TUTOR_DB_CONTAINER" pg_isready -q -h 127.0.0.1 >/dev/null 2>&1; then return 0; fi
        sleep 1
    done
    echo "The database did not answer within a minute." >&2
    return 1
}

# What the backend logged in the last MINUTES (utils/logs.py), tracebacks
# included. From its file, which outlives a deploy, rolled ones first.
backend_log() {
    local since folder="$BACKEND_DIR/backend_logs"
    since="$(date -u -d "$1 minutes ago" +%Y-%m-%dT%H:%M:%SZ)"
    find "$folder" -maxdepth 1 -name 'backend.log*' -newermt "$since" -printf '%T@ %p\n' 2>/dev/null | sort -n | cut -d' ' -f2- \
        | while IFS= read -r file; do cat -- "$file"; done \
        | awk -v since="$since" '/^[0-9-]+T[0-9:]+Z /{ on = $1 >= since } on'
}
