# Deploying

How to run wsfs-aitutor for real people, on one Linux host with Docker. It
assumes Liveblocks for collaboration, an S3 bucket for files, and a model
provider's key for the tutor. Other choices are noted where they differ.

## What runs

```
browser ──https──▶ Caddy (ports 80, 443) ──▶ backend (FastAPI) ──▶ Postgres
                   certificates, compression     the app's pages      (a docker
                                                  and its API, one    volume)
                                                  origin
                         the backend also calls: Liveblocks, S3, the model
                         providers, your sign-in provider, and Zoom if set
```

All three run in Docker, started by `backend/cli/prod.sh` from
`backend/docker/prod.compose.yml`. The backend is built on the host from the
checkout. The frontend is built separately: it is static files in
`backend/static`, which the backend serves. The backend's own port, 8001, is
published on the host's loopback only. Postgres is published nowhere.

One backend process serves every workspace, and it must stay one: see
`WEB_CONCURRENCY` in `backend/.env.example`.

## What the host needs

- Linux on x86-64 or arm64, with Docker Engine and its Compose plugin (`docker
  compose version` answers), git and bash. Your user should be in the `docker`
  group. Nothing else: Node and Python run in containers.
- Memory. Running takes well under 1 GB. Building the frontend takes about
  3 GB for a minute or two (with swap to spare, it can share a 4 to 6 GB host
  with what is running). With less, build the frontend elsewhere (see
  [Building the frontend elsewhere](#building-the-frontend-elsewhere)).
- Disk: about 3.5 GB for images and the build, more as the database grows.
  `docker system df` shows what Docker holds, and `docker image prune` and
  `docker builder prune` free what is unused.
- A DNS name (`tutor.example.edu`) whose A record (and AAAA, if the host has
  IPv6) points at the host, and ports 80 and 443 reachable from the internet.
  Caddy gets its certificate from Let's Encrypt through them. Nothing else on
  the host may listen on 80 or 443: stop any earlier site there first
  (`sudo ss -ltnp | grep -E ':(80|443) '` shows what holds them).

## Before you start: the services

- **Liveblocks.** A project of its own for this deployment, not the one used
  in development, and its secret key (`sk_...`). See
  [COLLABORATION.md](COLLABORATION.md#liveblocks-hosted).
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
  `backend/blobs` on the host, and then that folder must be backed up too.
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
| `COLLABORATION`, `LIVEBLOCKS_SECRET_KEY` | `liveblocks`, and the project's secret key |
| `BLOB_S3_BUCKET`, `BLOB_S3_PREFIX`, `AWS_REGION`, `BLOB_S3_ACCESS_KEY_ID`, `BLOB_S3_SECRET_ACCESS_KEY` | the bucket, a prefix such as `blobs/`, its region, and the IAM user's keys |
| `CLAUDE_API_KEY`, `GEMINI_API_KEY`, `OPENAI_API_KEY`, `OPENROUTER_API_KEY` | the providers you use |
| `TUTOR_PREFILL_MODEL`, `TYPESAFE_API_KEY` | optional: a decider that guesses what else to send with each question ([TUTOR.md](TUTOR.md), "The prefill"). Unset, OpenRouter's Clef Flash whenever `OPENROUTER_API_KEY` is set, whichever model answers: it is sent each question and a few lines about what is on screen ([THIRD_PARTY.md](THIRD_PARTY.md) lists it all); `off` asks nobody, and sends small files, boards and documents by a fixed rule alone |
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
says what is missing, or while another program listens on port 80 or 443. Then it builds the backend's image, starts Postgres,
the backend and Caddy, and waits until the backend answers. The backend
brings the database up to date (its migrations) every time it starts. The
first start also has Caddy get the certificate, which takes a few seconds once
DNS and ports are right.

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

### 6. Check it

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
./backend/cli/backup.sh                  # before anything that migrates
git pull
./backend/cli/prod-compose.sh build app  # the slow part, while the old one serves
./backend/cli/build-frontend.sh          # when frontend/ changed
./backend/cli/prod.sh
```

The order keeps short the time in which the new frontend is served by the
old backend: `build-frontend.sh` puts the new pages in place at once, so the
backend's image is built first and `prod.sh` then only swaps it in. A changed
`backend/Caddyfile` is noticed by `prod.sh`, which restarts Caddy with it.

`prod.sh` rebuilds the backend's image and, when it changed, replaces its
container: a few seconds in which requests fail, which the app retries. A new frontend
build is served at once. Pages already open are offered a refresh. Browsers
keep the build's hashed files (`_app/immutable/`) for good, and ask again for
everything else, so no browser keeps a page from the build before
(`backend/utils/frontend.py`).

### Building the frontend elsewhere

On a machine with Docker (or Node 24) and enough memory, in a checkout of
the same commit:

```bash
./backend/cli/build-frontend.sh --into /tmp/wsfs-static
rsync -a --delete /tmp/wsfs-static/ <you>@<host>:wsfs-aitutor/backend/static/
```

then run `./backend/cli/prod.sh` on the host as usual. Copy into the folder,
as `rsync` does, rather than replacing it: the running backend keeps serving
the folder it started with.

## Backups

```bash
./backend/cli/backup.sh
```

dumps the database to `~/wsfs-aitutor-backups/` and keeps the newest 14.
(`BACKUP_DIR` and `KEEP` change both.) To run it every night, add this with
`crontab -e`:

```
0 3 * * * mkdir -p ~/wsfs-aitutor-backups && cd ~/wsfs-aitutor && ./backend/cli/backup.sh >> ~/wsfs-aitutor-backups/backup.log 2>&1
```

A dump holds every student's work. Keep the backups where the checkout's
files can't take them (they are outside it by default), copy them off the
host now and then, and never commit one. Files' bytes are in S3, not in the
dump: the bucket's versioning keeps those.

To restore one, stop the backend, restore, and start it again:

```bash
./backend/cli/prod-compose.sh stop app
./backend/cli/prod-compose.sh exec -T db pg_restore -U postgres -d postgres --clean --if-exists --no-owner < ~/wsfs-aitutor-backups/<the dump>
./backend/cli/prod.sh
```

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
| open the database | `./backend/cli/prod-compose.sh exec db psql -U postgres` |
| see how it is doing | `./backend/cli/health.sh` (`--hourly`, `--sample`: see its top) |
| see how the tutor reads | `./backend/cli/tutor-reading.sh` (read only; [TUTOR.md](TUTOR.md), "How the tutor reads") |
| stop everything | `./backend/cli/prod-compose.sh stop` |

Never run `down -v`: `-v` deletes the database's volume. `prod-compose.sh`
refuses it.

Logs are kept: Docker's own for each container (rolled at 50 MB, five
kept), which hold the backend's (`prod-compose.sh logs app`), and Caddy's
access log in `backend/caddy_logs` (rolled at 100 MB).

To change collaboration service later (to Y-Sweet, say), follow
[COLLABORATION.md](COLLABORATION.md#changing-service): it is more than a
setting.

## When something is wrong

- **No certificate; the browser can't connect.** Caddy's log says why:
  `./backend/cli/prod-compose.sh logs caddy`. Usually the DNS name doesn't
  point at this host yet, or ports 80 and 443 don't reach it (a cloud
  provider's firewall, or another program holding them).
- **`prod.sh` says the backend didn't answer.** It shows the backend's log.
  A migration that fails stops the start: restore the last backup, or fix
  the cause and run `prod.sh` again. A bucket it can't reach also stops it:
  check the `BLOB_S3_*` settings and the IAM policy.
- **The build runs out of memory** (it stops with `Killed`, or exit 137).
  Stop what else is using memory, add swap, or build elsewhere.
- **People are turned away with "busy" (503).** The backend admits a set
  number of requests at once (`backend/utils/admission.py`); the app retries
  them.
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
