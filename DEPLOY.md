# Deploying

How to run wsfs-aitutor for real people, on one Linux host with Docker. It
assumes an S3 bucket for files, and a model provider's key for the tutor. Other
choices are noted where they differ.

## What runs

```
browser ──https──▶ Caddy (ports 80, 443) ──▶ backend (FastAPI) ──▶ Postgres
                   certificates, compression     the app's pages      (a docker
                        │                        and its API, one      volume)
                        │                        origin
                        │                             ▲
                        │ /collaboration              ▼
                        └───────────────────▶ the documents' host (Hocuspocus)
                                              merges what people type in one
                                              file, and sends it to each other

                         the backend also calls: S3, the model providers,
                         your sign-in provider, and Zoom if set
```

All four run in Docker, started by `backend/cli/prod.sh` from
`backend/docker/prod.compose.yml`. The backend is built on the host from the
checkout. The frontend is built separately: it is static files in
`backend/static`. Caddy sends its scripts, styles and compilers
(`_app/immutable/`) from there, compressed when they were built, and the
backend serves the pages. The backend's own port, 8001, is published on the
host's loopback only. Postgres and the documents' host are published nowhere.

One backend process serves every workspace, and it must stay one: see
`WEB_CONCURRENCY` in `backend/.env.example`. There is one documents' host
beside it, and that must stay one too: with two, people in the same file might
not see each other type. It is there for typing together only: files and their
versions are the backend's. It has no disk of its own. It hands each file's
document to the backend a second after somebody typed, and all of them as it
stops. While it is away people type on, and their saves reach the backend, which
shows them each other's typing some seconds late. One thing waits until it is back:
what the tutor, a program or a restored version writes in a file that somebody has
open isn't on their screen, and what they type in that file is kept beside it.
[`hocuspocus/README.md`](hocuspocus/README.md) says what it is made of, and
[SYNCING.md](SYNCING.md) how it all fits together.

## What the host needs

- Linux on x86-64 or arm64, with Docker Engine and its Compose plugin (`docker
  compose version` answers), git, bash and curl. Your user should be in the
  `docker` group. Nothing else: Node and Python run in containers.
- Memory. Running takes well under 1 GB. Building the frontend takes about
  3 GB for a minute or two (with swap to spare, it can share a 4 to 6 GB host
  with what is running). With less, build the frontend elsewhere (see
  [Building the frontend elsewhere](#building-the-frontend-elsewhere)).
  Postgres is set up for a host of about 4 GB. For a bigger one, set
  `POSTGRES_SHARED_BUFFERS` (a quarter of the memory) and
  `POSTGRES_EFFECTIVE_CACHE_SIZE` (half of it) in `backend/.env`, as in `2GB`
  and `4GB` for 8 GB, and run `./backend/cli/prod.sh`. That matters once the
  database has outgrown memory; until then it changes little.
- Disk: about 6 GB for images and the build, more as the database, the files
  and the backups grow: 20 GB is comfortable, and `alert.sh` warns under 5 GB
  free ([Being told](#being-told)).
  `docker system df` shows what Docker holds, and `docker image prune` and
  `docker builder prune` free what is unused.
- A DNS name (`tutor.example.edu`) whose A record (and AAAA, if the host has
  IPv6) points at the host, and ports 80 and 443 reachable from the internet.
  Caddy gets its certificate from Let's Encrypt through them. Nothing else on
  the host may listen on 80 or 443: stop any earlier site there first
  (`sudo ss -ltnp | grep -E ':(80|443) '` shows what holds them).

## What the people using it need

A browser no older than Safari 16.4 (iPadOS 16.4 on an iPad), Firefox 128 or
Chrome 112. Older ones lack what the scripts, the styles (Tailwind 4) or
Python (Pyodide) are built on. Running C++ needs Safari 17.4 or Chrome 119,
and running Rust needs Firefox 145. These are read from the build and from
what those projects say they support, not tried in browsers that old.

The code editor (Monaco) is not supported on tablets and phones by the people
who make it. Try the app on the tablets a class will use before the class
does.

## Before you start: the services

- **An S3 bucket.** Private (block all public access), with versioning on, so
  that an overwritten or deleted object can be recovered. Browsers never reach
  it, so it needs no CORS rules. An IAM user for the backend, with only this
  policy (put your bucket and prefix in):

  ```json
  {
    "Version": "2012-10-17",
    "Statement": [
      { "Effect": "Allow", "Action": "s3:ListBucket", "Resource": "arn:aws:s3:::BUCKET" },
      {
        "Effect": "Allow",
        "Action": ["s3:GetObject", "s3:PutObject"],
        "Resource": "arn:aws:s3:::BUCKET/PREFIX*"
      }
    ]
  }
  ```

  The backend checks at start that it can reach the bucket, and does not
  start if it can't. Any service with S3's API works too (Cloudflare R2,
  MinIO): set `BLOB_S3_ENDPOINT_URL`. Without a bucket, files are kept in
  `backend/blobs` on the host, and `backup.sh` backs them up with the database
  ([Backups](#backups)).
- **A model provider's key**, at least one. With several, `TUTOR_MODEL` says
  which answers. See [TUTOR.md](TUTOR.md).
- **A sign-in provider.** Every provider signs in only people who already
  have an account, matched by email. For each one, register
  `https://<your name>/login/<provider>/callback` as its redirect URI, where
  `<provider>` is `github` or `microsoft`, or `mit` for the OpenID Connect
  provider set by `OIDC_*` (the path this app's first deployment registered,
  kept so that registration still holds). Any OpenID Connect provider works
  through `OIDC_*`, Google included (issuer `https://accounts.google.com`).
  An LMS can launch the app too: see [LTI.md](LTI.md).
- **Optional:** a Zoom Video SDK app's key and secret (a call beside a shared
  workspace), and a Desmos API key (graphs on the whiteboard).

## First deployment

### 1. Get the code

```bash
git clone https://github.com/mitmedialab/wsfs-aitutor.git ~/wsfs-aitutor
cd ~/wsfs-aitutor
```

### 2. Settings

```bash
cp backend/.env.example backend/.env
chmod 600 backend/.env
```

Then fill in `backend/.env`. Its comments say what each setting is. For
production:

| Setting | Value |
|---|---|
| `ENVIRONMENT` | `production` |
| `SITE_ADDRESS` | the host's DNS name: `tutor.example.edu` |
| `URL_BASE` | `https://tutor.example.edu` |
| `DB_PASSWORD` | a new one: `openssl rand -hex 24`. Set it before the first start: the database is made with it, and changing it here later changes nothing there |
| `JWT_SECRET_KEY` | a new one: `openssl rand -hex 32`. Changing it signs everybody out |
| `HOCUSPOCUS_SECRET` | a new one: `openssl rand -hex 32`. The backend and the documents' host know each other by it, and it signs what lets a browser into a file. Changing it later loses nothing: open pages ask again |
| `BLOB_S3_BUCKET`, `BLOB_S3_PREFIX`, `AWS_REGION`, `BLOB_S3_ACCESS_KEY_ID`, `BLOB_S3_SECRET_ACCESS_KEY` | the bucket, a prefix such as `blobs/`, its region, and the IAM user's keys |
| `CLAUDE_API_KEY`, `GEMINI_API_KEY`, `OPENAI_API_KEY`, `OPENROUTER_API_KEY` | the providers you use |
| `TUTOR_PREFILL_MODEL`, `TYPESAFE_API_KEY` | optional: a decider that guesses what else to send with each question ([TUTOR.md](TUTOR.md), "The prefill"). Unset, OpenRouter's Clef Flash whenever `OPENROUTER_API_KEY` is set, whichever model answers: it is sent each question and a few lines about what is on screen ([THIRD_PARTY.md](THIRD_PARTY.md) lists it all); `off` asks nobody, and sends small files, boards and documents by a fixed rule alone |
| `TUTOR_MOST_TOKENS_PER_ANSWER`, `TUTOR_MOST_ANSWERS_AT_ONCE`, `TUTOR_MOST_QUESTIONS_PER_HOUR`, `TUTOR_MOST_DOLLARS_PER_PERSON_PER_DAY`, `TUTOR_MOST_DOLLARS_PER_DAY` | optional: what the tutor may spend ([TUTOR.md](TUTOR.md), "What it may spend"). Whatever it says, set a spend limit in the console of each provider you use: only the provider counts what is billed |
| `OIDC_*`, `GITHUB_*`, `MICROSOFT_*` | the sign-in providers you use |
| `ZOOM_VIDEO_SDK_KEY`, `ZOOM_VIDEO_SDK_SECRET`, `DESMOS_API_KEY` | if you use them |

Leave `DB_HOST` as it is: inside Docker the backend reaches Postgres by its
own name. Leave `AGENT_LOGIN` empty unless you mean AI agents to sign in
([AGENT-LOGIN.md](AGENT-LOGIN.md)), and `WEB_CONCURRENCY` at 1.

`backend/.env` holds every secret the deployment has. It is ignored by git,
and is not copied into the backend's image.

### 3. Build the frontend

```bash
./backend/cli/build-frontend.sh
```

This builds in a Node container (so the host's own Node doesn't matter) and
puts the result in `backend/static`. It takes two or three minutes the first
time, most of it installing packages, which are then kept in a docker volume
for the next build. The first build also downloads Go (go1.22.12, checked
against its SHA-256) to build the Go kernel's interpreter
(`frontend/config/go-kernel/`), and keeps it in `frontend/.go-kernel/`; a
later build rebuilds the interpreter only when its sources change. It also
downloads the Rust toolchain (about 58 MB, from rust-playground-inbrowser at a
pinned commit, each file checked against its SHA-256: see
`frontend/config/rust-kernel/vite.js`) into `frontend/.rust-kernel/`, once,
and the 351 crates Rust programs may use (about 124 MB more, checked the
same way), which a browser fetches only when a program names one.

### 4. Start

```bash
./backend/cli/prod.sh
```

It refuses to start while `backend/.env` lacks what production needs, and
says what is missing, or while another program listens on port 80 or 443. Then
it builds the images of the backend and the documents' host, starts them, Postgres
and Caddy, and waits until the documents' host has had an answer from that backend
and the site answers. The backend brings the database up to date (its
migrations) every time it starts. The first start also has Caddy get the
certificate, which takes a few seconds once DNS and ports are right.

The containers restart by themselves after a crash or a reboot.

### 5. The first admin

Nobody can open the admin page yet, so make the first platform admin from
the host:

```bash
./backend/cli/platform-admin.sh you@example.edu
```

The email is the one your sign-in provider gives for you. Sign in at
`https://tutor.example.edu/login`, then open `/admin` to make courses and
add people. Platform admins can make other platform admins there.

### 6. Back it up

Set up the hourly backup, and its copy off this host: see [Backups](#backups).
Nothing does so until you do.

### 7. Hear about trouble

Set up the check that tells you, and one from outside this host: see [Being
told](#being-told).

### 8. Check it

```bash
./backend/cli/health.sh 1
```

reports the containers, errors in the backend's log, requests through
Caddy, and use, over the last hour. Then make a course, an activity, and
a student account for yourself, and in two browsers: open the activity, run
some code, ask the tutor a question, share the work and type in it from
the other browser.

## Updating

```bash
cd ~/wsfs-aitutor
git pull
./backend/cli/prod.sh              # the backend; the site is away for some seconds
./backend/cli/build-frontend.sh    # the pages, when frontend/ changed
```

In this order: a page of the last version works with the new backend, as every
page that was open does, and one of the new version may ask an older backend
for what it doesn't have.

`prod.sh` builds the new images while the old version serves, then replaces the
documents' host, which first gives the old backend all it has, and then the
backend: ten to twenty seconds in which requests fail, longer on a busy host,
which the app retries. What people type meanwhile stays in their page and is
saved after. An answer the tutor was writing is cut short: what it had written
is kept, marked as interrupted, and the student asks again. So update outside
class hours. It says that production is up, and keeps this version as one to go
back to, only once the new documents' host has heard from the new backend: up to
half a minute more.

When the new version changes the database, `prod.sh` takes a backup first
(`...-before-deploy.dump`), and stops if it can't. A changed
`backend/Caddyfile` restarts Caddy. Run again with nothing changed, `prod.sh`
replaces nothing.

A new frontend build is served at once. Pages already open are offered a
refresh, and until they take it the files of their own build stay, for a week.
Browsers keep the build's hashed files (`_app/immutable/`) for good, and ask
again for everything else, so no browser keeps a page from the build before
(`backend/utils/frontend.py`).

### Going back

When a new version turns out bad, or never answers:

```bash
./backend/cli/prod.sh --previous
```

starts the backend and the documents' host that ran before it, whose images are
kept on the host, in about half a minute. If the new version had changed the database, that is
undone first (its migrations' `downgrade`), after a backup
(`...-before-going-back.dump`). What people saved since the deploy is kept,
but for what only the new version knew how to store.

`prod.sh` stops waiting for a version that keeps exiting as it starts, shows
its log, and names this command. The site is down until you run it.

Then put the code back too, so that the next `prod.sh` doesn't start the bad
version again, and the pages, if you had built the new ones:

```bash
git checkout 'HEAD@{1}'                  # the commit before `git pull`; `git reflog` lists them
./backend/cli/build-frontend.sh          # when the new version changed frontend/
```

Until that build is done, the new version's pages can miss what the older
backend doesn't have: a notebook may not open, say. What is typed is saved.
Before the next update, `git checkout main` again.

A browser keeps what it hasn't sent yet in its own store (IndexedDB), and a newer
version of the pages may change that store's layout (`VERSION` in
`frontend/src/lib/wsfs/indexed.ts`). The older pages can't open a store the newer
ones made. So work that a computer hadn't sent when you went back stays on that
computer unread, and is sent once pages that know the layout are served again.
Nothing is deleted. Going back for good across such a change strands that work:
update forward instead.
(After two bad updates in a row, the commit before `git pull` is the first of
them: check out the last good one, from `git log`.)

If the downgrade fails, or the new version damaged what it touched, restore
the backup made just before the deploy ([Restoring one](#restoring-one); its
name ends in `-before-deploy`), then `./backend/cli/prod.sh --previous`. What
was saved since the deploy is then only in the dump `restore.sh` makes.

`docker image prune -a` deletes the kept images; without `-a` it doesn't.

### Building the frontend elsewhere

On a machine with Docker (or Node 24) and enough memory, in a checkout of
the same commit:

```bash
./backend/cli/build-frontend.sh --into ~/wsfs-static
rsync -a --delete ~/wsfs-static/ <you>@<host>:wsfs-aitutor/backend/static/
```

in place of `build-frontend.sh` on the host. Use the same `~/wsfs-static` each
time: it also holds the files that pages opened before the update still ask
for. Copy into the folder, as `rsync` does, rather than replacing it: the
running backend and Caddy keep serving the folder they started with.

## Backups

```bash
./backend/cli/backup.sh
```

writes a backup to `~/wsfs-aitutor-backups/`, and reads it back whole before
calling it one. Run it every hour. Add this with `crontab -e`:

```
17 * * * * mkdir -p ~/wsfs-aitutor-backups && cd ~/wsfs-aitutor && ./backend/cli/backup.sh >> ~/wsfs-aitutor-backups/backup.log 2>&1
```

It keeps every backup of the last day, and the last of each day for two weeks;
and for two weeks each one that `prod.sh` and `restore.sh` make before what
they do.
A term's work (a database of 1.2 GB, two million saves) took 10 seconds to
dump, while the app ran, and 89 MB. That was without the files' documents, which
make a dump half as large again, or twice as large where much is drawn on
whiteboards. Allow 8 GB for the backups of such a term.

**Get them off this host**, or one lost disk takes the work and its backups.
Name a command in `backend/.env`, and each backup is copied as it is made:

```sh
BACKUP_COPY_COMMAND='aws s3 sync "$BACKUP_DIR" s3://my-backups/wsfs/'
```

or `rsync -a "$BACKUP_DIR/" me@elsewhere:wsfs/`, or anything else. Give it a
bucket or an account that cannot delete what it was sent. The backups hold
every student's work: keep them where only those who may read it can, and
never commit one.

**Or have another computer fetch them,** such as a laptop. It needs SSH access
to the host with a key that asks nothing, and this script in its crontab, with
the host's name in place of `aitutor`:

```bash
#!/bin/bash
HOST=aitutor
KEEP="$HOME/wsfs-aitutor-backups"

mkdir -p "$KEEP" && chmod 700 "$KEEP"
ssh -o BatchMode=yes "$HOST" 'cd ~/wsfs-aitutor && ./backend/cli/backup.sh'; made=$?
# Copied even when the new backup failed: an earlier one may still be there.
rsync -a --exclude='*.partial' --exclude=.lock "$HOST:wsfs-aitutor-backups/" "$KEEP/"; copied=$?
[ "$made" -eq 0 ] && [ "$copied" -eq 0 ] || { echo "$(date) BACKUP FAILED (made: $made, copied: $copied)" >&2; exit 1; }
```

It copies the whole folder because the uploaded files are beside the dumps, and
only what is new. Nothing is deleted from the copy, so delete old dumps there
now and then. A laptop that is asleep or away makes no backup: keep the hourly
line above on the host too, and the script then brings all it missed.

**Be told when one fails.** `backup.sh` leaves with 1 and says why, to
`ALERT_WEBHOOK_URL` or `ALERT_COMMAND` too if `backend/.env` sets one.
`prod.sh` warns when none was made for a day, not counting those it makes itself.

| | In the backup? |
|---|---|
| The database: accounts, courses, all work and its history, chats, runs | yes |
| Uploaded files, with no bucket (`backend/blobs`) | yes, in `blobs/` beside the dumps, each once |
| Uploaded files, with a bucket | **no**: turn on the bucket's versioning |
| What the documents' host has in memory | **no**: what was typed in the last seconds. It is in the browsers it was typed in too |
| `backend/.env`: every key and password | **no**. Keep a copy where your other secrets are. A new host needs it |
| Caddy's certificate, logs | no. Caddy gets a new one |

### Restoring one

```bash
./backend/cli/restore.sh ~/wsfs-aitutor-backups/<the dump>
./backend/cli/prod.sh
```

It reads the dump whole first, says what it is about to replace, and asks. Then
it stops the documents' host, which stores what people have open, and the
backend, dumps the present database, restores the backup beside
it, and swaps the two only once the restore is complete: if anything fails,
the database is the one it was. Everything saved since the backup is lost from
the app, but is in the dump it made (`...-before-restore.dump`).

**On a new host,** do steps 1 to 3 of [First deployment](#first-deployment)
with the `backend/.env` you kept, copy the backups to it, and run the two
commands above in place of step 4. Each file's document is in the database, so
nothing else needs moving. A new `HOCUSPOCUS_SECRET` does as well as the old.
Then do steps 6 and 7 again: neither the crontab
nor what it runs came with the backup.

**Moving from a host that still runs,** stop its backend first
(`./backend/cli/prod-compose.sh stop app hocuspocus`), then back up there, so that
nothing is saved after the backup. Restore on the new host, point the DNS name at
it, and only then start (Caddy gets no certificate before). Don't start the old
one again: what somebody saved there would be on neither the new one nor in its
backups.

**On the same host,** people's browsers have what they typed, and that is newer
than the backup. As a file is opened, what was typed in it since comes back from
the browser it was typed in, so less is lost than the backup lacks. That can't be turned off: to be rid of
something that was typed, restore an earlier version from the file's History.
A file that nobody had opened yet when the backup was made has another document
from then on, and none of that comes back into it by itself. What a browser has of
it is in the History of whoever opens the file there, marked “kept here”.
A file made after the backup is gone, unless somebody has it open as the backend
comes back: their page makes it again as they see it, in the top level if its
folder is gone too. So ask people to leave their pages open.
The dump the restore made has everything that was stored.

**An alert as it starts again is expected, once.** What waited for the documents'
host when the backup was made waits again, and says how long it has: since then.
The host sees to it within half a minute. Until then `health.sh` may say `owed`, and
`alert.sh` may tell of files that have waited for hours, and at its next run that
all is well.

**Practice it** before the term, on another machine: a backup is only known to
be good once it has been restored. In its `backend/.env`, before `restore.sh`,
change

- `SITE_ADDRESS` and `URL_BASE` to a name of its own that points at it, for
  which your sign-in provider needs a redirect URI too;
- `BACKUP_COPY_COMMAND`, `ALERT_WEBHOOK_URL` and `ALERT_COMMAND` to nothing.

### Losing less than an hour

A lost disk loses what was saved since the last backup that left the host. To
lose less, choose one:

- **More often.** `*/10` in place of `17` above, with `KEEP_HOURS=6` in
  `backend/.env`. Nothing new to look after, and one core busy for some seconds
  every ten minutes.
- **A managed Postgres** with point-in-time recovery, if your cloud has one.
  It isn't set up here: `backend/docker/common.compose.yml` names the
  database's host, and `backup.sh` and `restore.sh` expect it in a container.
- **Postgres's own log** (its WAL), copied away every minute. The most to look
  after. Hourly dumps should go on beside it: they are easier to restore, and
  this can't be read by another version of Postgres. Set it up once:

  ```bash
  ./backend/cli/prod-compose.sh exec -u postgres db mkdir -p /var/lib/postgresql/data/archived
  ./backend/cli/prod-compose.sh exec db psql -U postgres \
      -c "alter system set archive_mode = on" -c "alter system set archive_timeout = 60" \
      -c "alter system set archive_command = 'gzip < %p > archived/%f.part && mv archived/%f.part archived/%f.gz'"
  ./backend/cli/prod-compose.sh restart db
  mkdir -p ~/wsfs-aitutor-wal/archived
  ```

  and in the crontab, a copy of the whole database each night to start from,
  the log since every minute, and your own command to take `~/wsfs-aitutor-wal`
  off the host:

  ```
  23 4 * * * cd ~/wsfs-aitutor && ./backend/cli/prod-compose.sh exec -T db pg_basebackup -U postgres -D - -Ft -X none -c fast | gzip > ~/wsfs-aitutor-wal/base-$(date +\%F).tar.gz
  * * * * * docker cp -q wsfs-aitutor-db:/var/lib/postgresql/data/archived/. ~/wsfs-aitutor-wal/archived/ && docker exec wsfs-aitutor-db find /var/lib/postgresql/data/archived -type f -mmin +120 -delete
  ```

  If the second line stops running, the log piles up on this disk. To restore,
  on a host whose database is empty or may be replaced, stop the documents' host
  with the rest: it has in memory what it merged and stored with the database as it
  was, and would go by that with one put back to an earlier moment.

  ```bash
  ./backend/cli/prod-compose.sh stop app hocuspocus db
  docker run --rm -v wsfs-aitutor_db_data:/data -v ~/wsfs-aitutor-wal:/wal:ro pgvector/pgvector:pg16 bash -c '
    set -e; find /data -mindepth 1 -delete
    tar -C /data -xzf "$(ls /wal/base-*.tar.gz | tail -n 1)"
    cp /wal/archived/*.gz /data/archived/
    echo "restore_command = '"'"'gunzip < archived/%f.gz > %p'"'"'" >> /data/postgresql.auto.conf
    touch /data/recovery.signal; chown -R postgres:postgres /data'
  ./backend/cli/prod.sh
  ```

## Being told

Nobody is told anything until you set this up.

1. In `backend/.env`, set `ALERT_WEBHOOK_URL` (a Slack or Teams incoming
   webhook, or anything that takes `{"text": "..."}`) or `ALERT_COMMAND` (gets
   the message on its standard input: `mail -s wsfs-aitutor you@example.edu`).
2. Add these with `crontab -e`:

   ```
   */5 * * * * cd ~/wsfs-aitutor && ./backend/cli/alert.sh >/dev/null 2>&1
   41 4 * * * cd ~/wsfs-aitutor && ./backend/cli/alert.sh --nightly >/dev/null 2>&1
   ```

   The first checks that the site answers over HTTPS, that the backend is ready,
   that the documents' host answers and reaches the backend, and has stored and
   merged what was typed or written two minutes ago, with nothing missing before
   it, the space left on each disk,
   the newest backup's age, and the requests and the tutor's answers that failed
   in the last ten minutes. The second adds
   what reads the whole database: whether every version of every file can still
   be read, and every stored file is there ([Damaged work](#damaged-work)). You
   hear when something goes wrong, every six hours while it stays so, and when
   it is over. What could not be sent is sent again at the next run. Its top
   lists the limits.
   Try it: `ALERT_MIN_FREE_DISK_MB=99999999 ./backend/cli/alert.sh`.
3. A host that is down tells nobody. Have a monitor somewhere else (any uptime
   service) ask `https://<your name>/readyz` every few minutes. It answers 503
   when the database can't be reached or written to, or a disk has less than
   `READY_MIN_FREE_DISK_MB` (1024) left: on a full disk every page still
   opens, and every save fails. It says nothing of the documents' host, which
   only `alert.sh` asks.

**To know that students are losing nothing,** watch these. `alert.sh` tells of the
first two, and `health.sh` shows all three:

- **The backend is ready.** A save it has answered is in the database. While it is
  away, what is typed is in people's browsers, and is sent again until it is stored.
- **The documents' host is well.** Its `not yet stored` is back at 0 seconds after
  people stop typing. What it holds longer is in its memory and in people's pages.
  What waits for it `at the backend` is stored already, and only late.
- **Saves come in** at last week's rate: people's own, which `health.sh` counts
  apart from the versions that the documents' host merged (`merges`). Those `kept
  beside` the file are stored too, and ordinary where people type together.
  `refused` ones are not: the end of what it prints says why.

**Docker starts a container again when it exits, not when it hangs.** One that runs
and doesn't answer is only marked `(unhealthy)` in `./backend/cli/prod-compose.sh ps`,
and stays so. `alert.sh` then says that it doesn't answer, and that Docker calls it
`running`: restart that one by hand
(`./backend/cli/prod-compose.sh restart hocuspocus`, or `restart app`). The
documents' host is also marked unhealthy while the backend doesn't answer it, or
some file has waited for five minutes: then its log says what to put right, and a
restart does nothing for it.

## Limits

What one person can take from everybody else is bounded by these. Each is
above what anybody's work needs:

- **A file** can be 64 MB (`MAX_BLOB_BYTES` in `backend/wsfs/backend.py`, and
  `MOST_TEXT` in `frontend/src/lib/wsfs/mutations.ts` for text).
- **A day's files.** One person can store 1 GB of new files, pictures and
  plots in a day (`DAILY_UPLOAD_MB`), and a guest, or somebody who may only
  read, 200 MB (`DAILY_UPLOAD_MB_GUESTS`); all the guests of one workspace
  together get what one person does. Past it the page says so, and nothing
  that was stored goes. 0 is no limit. The count is kept in memory: it starts
  again at midnight UTC, and when the backend restarts. Text people type is
  not counted: refusing a save would lose work.
- **A request.** Caddy refuses one over 70 MB where files are carried and
  over 2 MB anywhere else (`backend/Caddyfile`), and the backend reads no more
  than 1 MB from somebody who isn't signed in.
- **Memory.** The backend runs in about 200 MB. Saving a 60 MB text takes it
  to 500 MB while it lasts, and several at once add up. Nothing holds it back
  by default, and on a host that runs out Linux kills whatever is largest,
  which can be the database. On a host with 4 GB or less, set
  `BACKEND_MEMORY_LIMIT=2g` in `backend/.env`: then it is the backend that is
  stopped, and it is back in a few seconds. The documents' host ran in about
  100 MB with nothing open (not measured with a class in it), and holds every
  open file's document: `HOCUSPOCUS_MEMORY_LIMIT=512m` does the same for it,
  and people's pages bring back what it had not stored. A text file that people
  edit together has no size limit of its own. A very large one is in the host's
  memory while it is open, several times over for a moment at each store, and is
  sent whole to the backend at least every five seconds while people type.

## Day to day

`./backend/cli/prod-compose.sh` is `docker compose` for the production stack:
its file, its project and its settings. Use it, not a bare `docker compose`,
which would name the project after the folder and miss the database
password.

| To | Run |
|---|---|
| see the containers | `./backend/cli/prod-compose.sh ps` |
| follow the backend's log | `./backend/cli/prod-compose.sh logs -f app` |
| restart the backend | `./backend/cli/prod-compose.sh restart app` |
| restart the documents' host | `./backend/cli/prod-compose.sh restart hocuspocus`: open pages come back to it by themselves |
| open the database | `./backend/cli/prod-compose.sh exec db psql -U postgres` |
| see how it is doing | `./backend/cli/health.sh` (`--hourly`, `--sample`: see its top) |
| give somebody, or their school, all that is kept about them | `./backend/cli/export-person.sh their@email` (read only; a zip: every version of their files, their chats, runs and pictures) |
| delete somebody and their work | `./backend/cli/delete-people.sh their@email`: read [below](#deleting-somebodys-work) first |
| see how the tutor reads | `./backend/cli/tutor-reading.sh` (read only; [TUTOR.md](TUTOR.md), "How the tutor reads") |
| stop everything | `./backend/cli/prod-compose.sh stop` |

Never run `down -v`: `-v` deletes the database's volume. `prod-compose.sh`
refuses it.

Logs:

- the backend's, in `backend/backend_logs` (rolled at 50 MB, ten kept). Each
  line has its time (UTC) and its request's id; a deploy doesn't erase it.
  What is printed before the app starts, a failing migration for one, is only
  in Docker's own: `prod-compose.sh logs app`, which starts afresh with each
  deploy;
- the documents' host's, which says little but trouble, is in Docker's alone:
  `prod-compose.sh logs hocuspocus`;
- every request, in `backend/caddy_logs` (rolled at 100 MB, ten kept), under
  the same id (`request_id`). The browser gets it too, as `X-Request-Id`.

They hold no names, emails, tokens or anything people wrote, but they do hold
people's ids and IP addresses.

A computer whose clock is ahead makes the save log's main index grow to twice
its size, and harms nothing else. If the database seems large for its saves,
rebuild it between terms; the app can stay up: `REINDEX INDEX CONCURRENTLY
wsfs_text_content_pkey`, in `psql`.

### Deleting somebody's work

Nothing in the app does, and the database refuses to delete a user, a course,
an activity, a workspace or a file that holds any (`ON DELETE RESTRICT`),
rather than taking the work along. When somebody asks for theirs to be deleted,
take a backup and run
[`backend/cli/delete-people.sh`](backend/cli/delete-people.sh), which says at
its top what it deletes and what it leaves. It refuses somebody who also wrote
in another person's workspace. The backups still hold the work until they age
out, for two weeks, and any copies of them for as long as you keep those.

## Damaged work

A disk that goes bad, or a wrong repair by hand, can damage what is stored
without anybody noticing. This reads every version of every file, and says:

```bash
./backend/cli/prod-compose.sh run --rm --no-deps -T app python scripts/check_history.py
```

It only reads, and can run during class: a million versions take some three
minutes, half of which it rests. `alert.sh --nightly` runs it every night
([Being told](#being-told)); run it yourself after an update, and after
restoring a backup. The app itself reads past much of it: an old version whose
length is wrong is read from the other end of the file's history, and is an
error if that fails too.

When it finds something, delete nothing, and copy the newest backups
somewhere they won't be cleared away. Then, by what it says:

- **`its cached text is not what was last saved`.** Nothing is lost: that text
  is a copy. `DELETE FROM wsfs_text_cache WHERE entry_id = '<the file>'`.
- **`its history is damaged at <a change>`.** It says whether versions can't be
  read until it is put back, or may be shown wrong. Put back all of that file's
  changes from the last backup made before the damage: the ones that are well
  stay as they are. Restore it beside the real database, not over it. (A version
  from before versions said where they came from has no `origin`, and the database
  takes no change to such a row. So that check is off while this runs, for this
  alone: it is all done, or none of it. On `lock timeout`, a backup was being made:
  do it all again.)

  ```bash
  ./backend/cli/prod-compose.sh exec db createdb -U postgres wsfs_before
  ./backend/cli/prod-compose.sh exec -T db pg_restore -U postgres -d wsfs_before --no-owner < <the dump>
  {
    echo "SET LOCAL lock_timeout = '5s';"
    echo "ALTER TABLE wsfs_text_content DROP CONSTRAINT wsfs_text_content_says_where_it_came_from_check;"
    ./backend/cli/prod-compose.sh exec -T db psql -U postgres -d wsfs_before -At -c "SELECT format('UPDATE wsfs_text_content SET delta = %L, seed = %L, size = %L WHERE id = %L;', delta, seed, size, id) FROM wsfs_text_content WHERE entry_id = '<the file>'"
    echo "ALTER TABLE wsfs_text_content ADD CONSTRAINT wsfs_text_content_says_where_it_came_from_check CHECK (origin IS NOT NULL) NOT VALID;"
  } | ./backend/cli/prod-compose.sh exec -T db psql -U postgres -1 -v ON_ERROR_STOP=1 -f -
  ./backend/cli/prod-compose.sh exec db dropdb -U postgres wsfs_before
  ./backend/cli/prod-compose.sh restart app
  ```

  Then run the check again. If it still says so, the changes are right and the
  cached text is not: delete that, as above.
- **`the stored file <hash> is missing or damaged`.** Put it back under that
  name in `backend/blobs`, from the backup's `blobs` folder, or bring back the
  bucket's earlier version.
- **Many at once** is a disk giving up. Look for `invalid page` in the
  database's log, and move to another host before repairing anything.

**Checksums.** A database made since `--data-checksums` was added to
`backend/docker/common.compose.yml` has them: Postgres then refuses to read a
page that its disk changed. `./backend/cli/prod-compose.sh exec db psql -U
postgres -c 'show data_checksums'` says whether yours does. To turn them on for
one that doesn't, back it up, and outside class hours:

```bash
./backend/cli/prod-compose.sh stop app hocuspocus db
./backend/cli/prod-compose.sh run --rm --no-deps -u postgres db pg_checksums --enable --progress -D /var/lib/postgresql/data
./backend/cli/prod.sh
```

It rewrites every page once, and the app is down until it is done. An
interrupted run is simply run again. The documents' host is stopped too, as it is
whenever the database is stopped to be changed or replaced, so that it never goes
by what it has in memory of the one before. `prod.sh` starts it afresh if the
database started later than it did.

## When something is wrong

- **No certificate; the browser can't connect.** Caddy's log says why:
  `./backend/cli/prod-compose.sh logs caddy`. Usually the DNS name doesn't
  point at this host yet, or ports 80 and 443 don't reach it (a cloud
  provider's firewall, or another program holding them).
- **`prod.sh` says the backend answers but the site doesn't.** Caddy doesn't
  run, or has no certificate yet: its log, which `prod.sh` shows, says which. A
  changed `backend/Caddyfile` it can't read keeps it restarting.
- **`prod.sh` says the backend didn't answer.** It shows the backend's log.
  After an update, go back first ([Going back](#going-back)) and look for the
  cause after. When only `backend/.env` changed, put that right and run
  `prod.sh` again, not `--previous`. A migration that fails stops the start. Those before it stay
  done, and the next start goes on from there; going back undoes them. A bucket
  it can't reach also stops it: check the `BLOB_S3_*` settings and the IAM
  policy.
- **People in one file see each other's typing late,** their files say "Saved, not
  live", or `prod.sh` or `alert.sh` says the documents' host doesn't answer or is
  not well. What they type is saved
  all the same. In a file that the tutor or a program has written meanwhile, it is
  kept beside the file, which says it once the host is back.
  `./backend/cli/prod-compose.sh logs hocuspocus` says why: `backend: ...` lines
  are the backend not answering it (`backend-silent`), and `401` there means the
  two were started with different values of `HOCUSPOCUS_SECRET`
  (`backend-refuses`), which `prod.sh` puts right. `owed` is some file that it
  can't store or merge, and is said for up to 30 seconds after that is put right.
  It is also said of a file that is missing earlier characters, two entries below.
  With a proxy of your own in front of Caddy, check that it lets websockets
  through to `/collaboration`.
- **`alert.sh` says the documents' host has not been able to store open
  files,** or `health.sh` shows a "not yet stored" that lasts longer than some
  seconds. People see each other type, and their own saves reach the backend,
  but what the host merged is in its memory only. Its log says what the backend
  answers it. Don't restart it before that is put right unless people's pages
  are still open: they are what brings back what it holds.
- **`alert.sh` says files hold something typed after characters that the
  documents' host never got,** or `health.sh` shows some "missing earlier
  characters". Every save is stored, and is in the file's History. But what several
  people type in that file is no version until those characters come. The host's
  log names the file once, with the time at which this run of the host first
  saw it:

  ```bash
  ./backend/cli/prod-compose.sh logs -t hocuspocus | grep -E 'rests on characters that are missing|it is whole again'
  ```

  The file's id is the first 36 characters of the name in that line. These are the
  people who typed in it, and when each last did:

  ```sql
  SELECT u.email, max(t.timestamp) FROM (
      SELECT user_id, timestamp FROM wsfs_text_content WHERE entry_id = '<the file>'
      UNION ALL SELECT user_id, timestamp FROM wsfs_refused_text_content WHERE entry_id = '<the file>'
  ) t JOIN users u ON u.id = t.user_id GROUP BY u.email ORDER BY 2 DESC;
  ```

  If the host has not been restarted since that line (`docker inspect -f
  '{{.State.StartedAt}}'` on its container says when it started), the time in the
  log is when it began: ask whoever typed there at that time. If it has, the
  time is only when the host was started, and the file may have been like this
  long before: ask everybody the query lists. Each is to open the file again, in the
  same browser on the same computer: that browser has the characters, and hands
  them in by itself. The log then says `it is whole again`. If that browser's copy
  is gone, copy what the file should say into a new file and delete this one.
  Everything that was saved in it stays stored.
- **The build runs out of memory** (it stops with `Killed`, or exit 137).
  Stop what else is using memory, add swap, or build elsewhere.
- **Somebody's file says "Not saved" and stays so.** Nothing is lost: what
  they typed is in that browser, and each save that was refused is kept. The
  end of what `health.sh` prints says why writes were refused in the hours it
  covers (saves kept beside the file are not among them). Have them
  reload, and open the file.
- **People are turned away with "busy" (503).** The backend admits a set
  number of requests at once (`backend/utils/admission.py`); the app retries
  them. Of those, six may be opening an activity: the others who open one wait
  their turn, for up to 20 s.
  `health.sh` counts them. A save is also answered 503 when its workspace
  is held too long by a write ahead of it (`backend/wsfs/limits.py`: 10 s
  queued in the backend, 5 s waiting on the database's lock, 30 s for one
  statement, 15 s idle inside a write). The log line starts `503 POST
  /wsfs/workspaces/<id>/...` and says why: `the workspace is busy` (the
  database's lock or a statement ran out of time), `the workspace's earlier
  writes are still running` (queued 10 s in the backend), or `the
  workspace's connection was closed mid-write`. One now and then is a slow moment; many for one
  workspace point at a stuck write, and Postgres's `pg_stat_activity` shows
  which session holds it.
- **503, and the log says `no connection to the database`.** Postgres is
  down, starting, or out of connections or disk (`backend/database/away.py`).
  The backend keeps up to 50 connections open (`backend/database/root.py`) of
  the 100 Postgres allows; the rest are for psql, backups and migrations.
  The app retries by itself, and the backend needs no restart once Postgres
  is back. A restart of Postgres alone looks like this for a few seconds.
