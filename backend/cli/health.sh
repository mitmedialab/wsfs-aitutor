#!/bin/bash

# How production is doing, read off what it already keeps: is it up, is it
# failing requests, and are students still saving, running and asking at the
# rate they did a week ago.
#
#   ./backend/cli/health.sh              the last 24 hours
#   ./backend/cli/health.sh 3            the last 3 hours
#   ./backend/cli/health.sh 24 --hourly  ... broken down by hour
#   ./backend/cli/health.sh --sample     append one line (memory, CPU,
#                                        restarts, of the backend and of the
#                                        documents' host) to ~/wsfs-aitutor-health-
#                                        samples.log; meant for cron
#
# Run it on the production host, from the checkout. It reads only: the
# backend's log (backend/backend_logs), Caddy's access log, `docker stats`, and a handful
# of counting queries against Postgres (each on an indexed timestamp).
#
# Times are in HEALTH_TZ (an IANA zone such as America/Chicago; UTC when
# unset): set it to the course's. Every count is compared with the same hours one week
# earlier, because a course's load follows its weekly timetable: a Tuesday
# evening is only "quiet" next to last Tuesday evening.
#
# To keep a memory trend, sample every 15 minutes from cron (crontab -e):
#
#   */15 * * * * cd ~/wsfs-aitutor && ./backend/cli/health.sh --sample
#
# (cron cannot answer a sudo prompt: if `docker` needs sudo for you, put the
# line in root's crontab instead, `sudo crontab -e`.)

set -euo pipefail

# The checkout this sits in -- or, for a copy kept outside it (so that it
# survives checking out a commit from before it existed), the one it is run
# from.
REPO_DIR="$(git -C "$(dirname "${BASH_SOURCE[0]}")" rev-parse --show-toplevel 2>/dev/null \
    || git rev-parse --show-toplevel)"
BACKEND_DIR="$REPO_DIR/backend"
# Production is the checkout with no stack id: `wsfs-aitutor-backend` and
# `wsfs-aitutor-db`. instance.sh says so, and says otherwise in a worktree.
if [ -f "$BACKEND_DIR/cli/instance.sh" ]; then
    # shellcheck source=instance.sh
    source "$BACKEND_DIR/cli/instance.sh"
fi
# shellcheck source=host.sh
source "$BACKEND_DIR/cli/host.sh"
APP="${AI_TUTOR_BACKEND_CONTAINER:-wsfs-aitutor-backend}"
DB="${AI_TUTOR_DB_CONTAINER:-wsfs-aitutor-db}"
TOGETHER="${AI_TUTOR_HOCUSPOCUS_CONTAINER:-wsfs-aitutor-hocuspocus}"
CADDY_LOG="${CADDY_LOG:-$BACKEND_DIR/caddy_logs/access.log}"
STATIC_DIR="${HOST_STATIC_DIR:-$BACKEND_DIR/static}"
# In the home directory, out of the checkout.
SAMPLES="${HEALTH_SAMPLES:-$HOME/wsfs-aitutor-health-samples.log}"
HEALTH_TZ="${HEALTH_TZ:-UTC}"

DOCKER=docker
if ! docker info >/dev/null 2>&1; then DOCKER="sudo docker"; fi

HOURS=24
HOURLY=0
SAMPLE=0
for arg in "$@"; do
    case "$arg" in
        --hourly) HOURLY=1 ;;
        --sample) SAMPLE=1 ;;
        -h|--help) sed -n '3,30p' "$0" | sed 's/^# \?//'; exit 0 ;;
        ''|*[!0-9]*) echo "Unknown option: $arg" >&2; exit 1 ;;
        *) HOURS="$arg" ;;
    esac
done

state() {
    local s
    s="$($DOCKER inspect -f '{{.State.Status}} since {{.State.StartedAt}}, restarted {{.RestartCount}}x' "$1" 2>/dev/null)" || true
    echo "${s:-MISSING}"
}

if [ "$SAMPLE" -eq 1 ]; then
    mkdir -p "$(dirname "$SAMPLES")"
    # One line for both: what prints them below shows a line a day.
    line="$(date -u '+%Y-%m-%dT%H:%M:%SZ')"
    for c in "$APP" "$TOGETHER"; do
        # Each asked alone: of two, one that is gone would leave both unanswered.
        stats="$($DOCKER stats --no-stream --format '{{.MemUsage}} cpu {{.CPUPerc}}' "$c" 2>/dev/null || echo "down")"
        line+=" $c $stats | $(state "$c");"
    done
    echo "${line%;}" >> "$SAMPLES"
    exit 0
fi

section() { printf '\n== %s\n' "$1"; }

section "Serving"
if [ -f "$STATIC_DIR/BUILD_INFO" ]; then
    sed 's/^/  frontend /' "$STATIC_DIR/BUILD_INFO" | grep -E "commit:|built:" || true
else
    echo "  frontend: no BUILD_INFO in $STATIC_DIR"
fi
echo "  checkout: $(git -C "$REPO_DIR" log -1 --format='%h %s (%cr)') on $(git -C "$REPO_DIR" rev-parse --abbrev-ref HEAD)"
for c in "$APP" "$TOGETHER" "$DB" "${AI_TUTOR_CADDY_CONTAINER:-wsfs-aitutor-caddy-server}"; do
    printf '  %-24s %s\n' "$c" "$(state "$c")"
done
echo "  memory now: $($DOCKER stats --no-stream --format '{{.Name}} {{.MemUsage}} (cpu {{.CPUPerc}})' "$APP" "$TOGETHER" 2>/dev/null | paste -sd, - | sed 's/,/, /g; s/^$/down/')"
if said="$(AI_TUTOR_HOCUSPOCUS_CONTAINER="$TOGETHER" documents_say)"; then
    read -r open joined unstored oldest why unmerged unmerged_for waiting waiting_for _ incomplete incomplete_for <<<"$said"
    # More than a few seconds: the backend doesn't take what it stores (its log says why).
    echo "  typing together: $open files open, $joined connections, $unstored not yet stored (the oldest for $oldest s)"
    echo "    $unmerged with a write from outside not yet merged ($unmerged_for s), $waiting waiting at the backend ($waiting_for s), $incomplete missing earlier characters ($incomplete_for s)"
    [ "$why" = well ] || echo "    IT IS NOT WELL: $why (DEPLOY.md, \"When something is wrong\")"
else
    echo "  typing together: the documents' host doesn't answer"
fi
if [ -f "$SAMPLES" ]; then
    # Rising across days with no fall is what the old leak looked like.
    echo "  memory samples (oldest, then one a day, then newest):"
    awk '{ d = substr($1, 1, 10); if (!(d in seen)) { seen[d] = 1; print "    " $0 } last = $0 } END { print "    " last }' "$SAMPLES" | uniq | tail -n 9
fi

section "Backend log, last ${HOURS}h"
LOG="$(mktemp)"
trap 'rm -f "$LOG"' EXIT
# Its file, which outlives a deploy (utils/logs.py). A backend that stops as
# it starts says why only in Docker's log.
backend_log $((HOURS * 60)) >"$LOG"
[ -s "$LOG" ] || echo "  (nothing in $BACKEND_DIR/backend_logs for these hours; see also: ./backend/cli/prod-compose.sh logs app)"
count() { grep -cE "$1" "$LOG" || true; }
echo "  errors:      $(count '^[^ ]+ (ERROR|CRITICAL) ') ERROR lines, $(count '^Traceback') tracebacks"
# Logged by `utils.admission` (too many requests at once) and by `main`'s
# `WorkspaceBusy` handler (a workspace held too long).
echo "  turned away: $(count ' WARNING [^ ]+ (main|utils\.admission): 503 ') (\"503 ... already in flight\": too many at once; \"503 ... workspace ...\": one workspace held too long)"
echo "  responses:   $(count " utils\.logs: .*' 5[0-9][0-9] [0-9]+ ms$") answered 500 or above"
if grep -qE '^[^ ]+ ERROR ' "$LOG"; then
    echo "  most frequent error lines (emails, ids and numbers blanked):"
    grep -E '^[^ ]+ ERROR |^[A-Za-z_.]+(Error|Exception)\b' "$LOG" \
        | sed -E 's/^[^ ]+Z ERROR [^ ]+ //; s/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/<email>/g; s/[0-9a-f]{8}-[0-9a-f-]{27}/<id>/g; s/[0-9]+(\.[0-9]+)?/N/g' \
        | cut -c1-160 | sort | uniq -c | sort -rn | head -8 | sed 's/^/    /'
    echo "  (backend/backend_logs/backend.log has them whole; the third word of a line is its request's id)"
fi

section "HTTP, last ${HOURS}h (Caddy)"
if [ -r "$CADDY_LOG" ]; then
    # Caddy rolls the log at 100 MB into gzipped `access-<time>.log.gz`
    # beside it, so a day may span several: the three newest of those, then
    # the live one, decompressed in order. Parsed by the backend container's
    # Python, so nothing is needed on the host.
    # `|| true`: on a host whose log has not rolled yet there are none of
    # those, and under `pipefail` the failed `ls` would end the group before
    # it named the live log.
    { ls -1tr "${CADDY_LOG%.log}"-*.log* 2>/dev/null | tail -n 3 || true; echo "$CADDY_LOG"; } \
        | while read -r f; do zcat -f "$f"; done | tail -c 400M | $DOCKER exec -i "$APP" python3 -c '
import sys, json, re, collections, datetime as dt
hours, hourly = float(sys.argv[1]), sys.argv[2] == "1"
utc = dt.timezone.utc
try:
    from zoneinfo import ZoneInfo
    TZ = ZoneInfo(sys.argv[3])
except Exception:
    TZ = utc
since = dt.datetime.now(utc) - dt.timedelta(hours=hours)
ID = re.compile(r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[0-9a-f]{40,64}")

def when(line, rec):
    ts = rec.get("ts")
    if isinstance(ts, (int, float)):
        return dt.datetime.fromtimestamp(ts, utc)
    head = line.split("\t", 1)[0].strip()
    for f in ("%Y/%m/%d %H:%M:%S.%f", "%Y-%m-%dT%H:%M:%S.%f%z", "%Y/%m/%d %H:%M:%S"):
        try:
            t = dt.datetime.strptime(head, f)
            return t if t.tzinfo else t.replace(tzinfo=utc)
        except ValueError:
            pass

def pct(xs, p):
    xs = sorted(xs)
    return xs[min(len(xs) - 1, int(p * len(xs)))] if xs else 0

ms = lambda s: f"{s * 1000:.0f}ms" if s < 10 else f"{s:.0f}s"
status = collections.Counter()
routes = collections.defaultdict(list)
failed = collections.Counter()
hour = collections.defaultdict(lambda: [0, 0, 0, 0, []])
old_tabs, unparsed, total = 0, 0, 0
for line in sys.stdin:
    brace = line.find("{")
    if brace < 0:
        continue
    try:
        rec = json.loads(line[brace:])
    except ValueError:
        unparsed += 1
        continue
    if "status" not in rec or "request" not in rec:
        continue
    t = when(line, rec)
    if t is None or t < since:
        continue
    total += 1
    code = int(rec["status"])
    req = rec["request"]
    path = req.get("uri", "").split("?", 1)[0]
    route = req.get("method", "?") + " " + ID.sub("{id}", path)
    status[code // 100] += 1
    status[code] += code == 503
    if path.startswith("/raw/"):
        old_tabs += 1
    static = path.startswith(("/_app/", "/raw/")) or re.search(r"\.[a-z0-9]{1,5}$", path)
    long_lived = path.endswith("/stream") or path == "/collaboration"
    if code >= 500 or code == 0:
        failed[route] += 1
    h = hour[t.astimezone(TZ).strftime("%m-%d %H:00")]
    h[0] += 1
    h[1] += code >= 500
    h[2] += code == 503
    if not static and not long_lived:
        routes[route].append(float(rec.get("duration", 0)))
    if route.endswith("/transactions") and route.startswith("POST"):
        h[3] += 1
        h[4].append(float(rec.get("duration", 0)))

print(f"  {total:,} requests: " + "  ".join(f"{k}xx {status[k]:,}" for k in (2, 3, 4, 5)) + f"  (of the 5xx, 503 busy: {status[503]:,})")
saves = [d for r, ds in routes.items() if r.startswith("POST") and r.endswith("/workspaces/{id}/transactions") for d in ds]
api = [d for r, ds in routes.items() for d in ds]
print(f"  saves:   {len(saves):,}, p50 {ms(pct(saves, .5))}  p95 {ms(pct(saves, .95))}  p99 {ms(pct(saves, .99))}")
print(f"  all API: {len(api):,}, p50 {ms(pct(api, .5))}  p95 {ms(pct(api, .95))}  p99 {ms(pct(api, .99))}")
print(f"  tabs still on the old build (requests under /raw/): {old_tabs:,}")
if failed:
    print("  5xx by route:")
    for r, n in failed.most_common(6):
        print(f"    {n:6,}  {r}")
slow = sorted(((pct(ds, .95), r, len(ds)) for r, ds in routes.items() if len(ds) >= 50), reverse=True)[:5]
if slow:
    print("  slowest routes at p95 (50+ requests):")
    for p, r, n in slow:
        print(f"    {ms(p):>7}  {r}  ({n:,})")
if unparsed:
    print(f"  ({unparsed:,} lines were not JSON and were skipped)")
if hourly and hour:
    zone = f"hour ({sys.argv[3]})" if TZ is not utc else "hour (UTC)"
    print()
    print(f"  {zone:<14} " + " ".join(h.rjust(w) for h, w in (("requests", 9), ("5xx", 6), ("503", 6), ("saves", 7), ("save p95", 9))))
    for k in sorted(hour):
        n, e, b, s, d = hour[k]
        print(f"  {k:<14} {n:>9,} {e:>6,} {b:>6,} {s:>7,} {ms(pct(d, .95)):>9}")
' "$HOURS" "$HOURLY" "$HEALTH_TZ"
else
    echo "  no access log at $CADDY_LOG (set CADDY_LOG=...)"
fi

section "Students, last ${HOURS}h against the same hours a week before"
$DOCKER exec -i "$DB" psql -U "$(db_user)" -d "$(db_name)" -q -v ON_ERROR_STOP=1 -v h="$HOURS" -v tz="$HEALTH_TZ" -P footer=off <<'SQL'
set timezone = :'tz';
with w(window_, lo, hi) as (values
    ('last ' || :h || 'h', now() - make_interval(hours => :h), now()),
    ('week before', now() - make_interval(days => 7, hours => :h), now() - interval '7 days'))
-- Saves are people's. A merge is the documents' host's, of what several typed,
-- and what the tutor or the system wrote is no person's either. A version from
-- before versions said where they came from counts as a save.
-- Kept beside the file is what somebody typed while others did, or as a draft
-- (`_standing` in wsfs/history.py): ordinary, and no refusal.
select window_ as "window", saves, merges, students, refused, "kept beside",
    (select count(*) from wsfs_executions e where e.timestamp >= lo and e.timestamp < hi) as runs,
    (select count(*) filter (where not ok) from wsfs_executions e where e.timestamp >= lo and e.timestamp < hi) as "runs w/ error",
    (select count(*) from wsfs_chat_questions a where a.timestamp >= lo and a.timestamp < hi) as asks,
    (select count(*) from wsfs_chat_answers a where a.timestamp >= lo and a.timestamp < hi) as answers,
    (select count(*) filter (where failure is not null or cut_short = 'interrupted') from wsfs_chat_answers a where a.timestamp >= lo and a.timestamp < hi) as "tutor failed"
from w,
    lateral (select count(*) filter (where is_a_persons) as saves, count(*) filter (where origin = 'merge') as merges,
            count(distinct user_id) filter (where is_a_persons) as students
        from (select origin, user_id, coalesce(origin, '') not in ('merge', 'tutor', 'program') as is_a_persons
            from wsfs_text_content t where t.timestamp >= lo and t.timestamp < hi) t) versions,
    lateral (select count(*) filter (where not is_kept) as refused, count(*) filter (where is_kept) as "kept beside"
        from (select reason in ('somebody else had changed the file', 'the client had not shared this') as is_kept
            from wsfs_refused_text_content r where r.timestamp >= lo and r.timestamp < hi) r) unapplied;

\echo
\echo 'Files where one write after another has been refused since the last version that was stored: by a program, the tutor or a restore, since typing is never too late. Should be none; the refused texts are in the History of whoever they were written for.'
select r.entry_id as file, w.user_id as owner, h.content_accepted_at as "last stored", max(r.timestamp) as "last refused", count(*) as refused
from wsfs_refused_text_content r
join wsfs_heads h on h.entry_id = r.entry_id
join workspaces w on w.id = h.workspace_id
where r.timestamp >= now() - make_interval(hours => :h) and r.timestamp > h.content_accepted_at
    and r.reason = 'content was already updated' and not h.deleted
group by r.entry_id, w.user_id, h.content_accepted_at
having count(*) >= 5
order by "last refused" desc limit 10;

\echo
\echo 'Why writes were refused, in the last' :h 'hours. "content was already updated" is a program, the tutor or a restored version writing a file that had changed meanwhile, never typing; anything new here is worth a look.'
select reason, count(*) as n from (
    select left(reason, 100) as reason from wsfs_refused_text_content where timestamp >= now() - make_interval(hours => :h)
        and reason not in ('somebody else had changed the file', 'the client had not shared this')
    union all select left(reason, 100) from wsfs_refused_names     where timestamp >= now() - make_interval(hours => :h)
    union all select left(reason, 100) from wsfs_refused_parentage where timestamp >= now() - make_interval(hours => :h)
    union all select left(reason, 100) from wsfs_refused_deletions where timestamp >= now() - make_interval(hours => :h)
    union all select left(reason, 100) from wsfs_refused_blob_content where timestamp >= now() - make_interval(hours => :h)
    union all select left(reason, 100) from wsfs_unknown_entries   where timestamp >= now() - make_interval(hours => :h)
    union all select left(reason, 100) from wsfs_taken_ids         where timestamp >= now() - make_interval(hours => :h)
) refused group by reason order by n desc limit 8;
SQL
