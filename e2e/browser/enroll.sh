#!/bin/bash

# Enroll a user in a course, so their workspace opens instead of saying "Forbidden".
#
#   ./e2e/browser/enroll.sh <email> [course-name-substring] [role]
#
# The role is the user's role in that course: student (the default),
# assistant or instructor. Re-running with another role changes it.
#
# WHY THIS IS A SCRIPT AND NOT A REQUEST. Everything else an agent needs is a
# route -- `/dev/session` even creates the user -- but enrollment is exposed only
# behind an admin session, and an admin session is itself a database flag. One
# INSERT is less machinery than bootstrapping an admin to make the same row.
#
# The user does not have to exist yet: visit `/dev/session?email=...` once (or
# run `drive.mjs`, which does) and come back. Re-running is harmless.
#
# Defaults to "Intro to Programming", the course the development seed makes
# (backend/dev.py). `./e2e/browser/enroll.sh --list` shows what else is there.

set -euo pipefail

source "$(dirname "${BASH_SOURCE[0]}")/../../backend/cli/instance.sh"
DB_CONTAINER="${DB_CONTAINER:-$AI_TUTOR_DB_CONTAINER}"
# The backend as this machine reaches it: by the port docker published, which
# works from the host and from a dev container on the host's network. The
# container's own name resolves only inside docker's network, so it is the
# last resort.
published="$(docker port "$AI_TUTOR_BACKEND_CONTAINER" 80 2>/dev/null | head -1 || true)"
BACKEND="${BACKEND_URL:-${published:+http://localhost:${published##*:}}}"
BACKEND="${BACKEND:-http://$AI_TUTOR_BACKEND_CONTAINER:80}"
psql_() { docker exec "$DB_CONTAINER" psql -U postgres -d postgres "$@"; }

if [ "${1:-}" = "--list" ]; then
    echo "courses:"
    psql_ -t -c "SELECT '  ' || name FROM courses ORDER BY name;"
    echo "activities:"
    psql_ -t -c "SELECT '  ' || s.slug FROM course_event_slugs s
                 JOIN course_events e ON e.id = s.course_event_id
                 JOIN courses c ON c.id = e.course_id
                 ORDER BY c.name, s.slug;"
    exit 0
fi

EMAIL="${1:?usage: enroll.sh <email> [course-name-substring] [role]}"
COURSE="${2:-Intro to Programming}"
ROLE="${3:-student}"
case "$ROLE" in
    student|assistant|instructor) ;;
    *) echo "role must be student, assistant or instructor, not '$ROLE'" >&2; exit 1 ;;
esac

# The user has to exist first, and `/dev/login` is the route that makes one --
# cheaper and less brittle than reproducing whatever the model does on insert.
curl -fsS --max-time 30 "$BACKEND/dev/login?email=$(printf %s "$EMAIL" | sed 's/@/%40/')" \
    >/dev/null || { echo "could not reach the backend at $BACKEND -- is ./dev.sh running?" >&2; exit 1; }

psql_ -v ON_ERROR_STOP=1 -c "
INSERT INTO course_enrollments (id, user_id, course_id, role)
SELECT gen_random_uuid(), u.id, c.id, '$ROLE'
FROM users u, courses c
WHERE u.email = '${EMAIL//\'/\'\'}' AND c.name LIKE '%${COURSE//\'/\'\'}%'
  AND NOT EXISTS (
      SELECT 1 FROM course_enrollments e WHERE e.user_id = u.id AND e.course_id = c.id
  );
UPDATE course_enrollments e SET role = '$ROLE'
FROM users u, courses c
WHERE e.user_id = u.id AND e.course_id = c.id
  AND u.email = '${EMAIL//\'/\'\'}' AND c.name LIKE '%${COURSE//\'/\'\'}%';" >/dev/null

psql_ -t -c "
SELECT '  enrolled: ' || u.email || ' -> ' || c.name || ' (' || e.role || ')'
FROM course_enrollments e
JOIN users u ON u.id = e.user_id
JOIN courses c ON c.id = e.course_id
WHERE u.email = '${EMAIL//\'/\'\'}';"
