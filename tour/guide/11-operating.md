# Running the host in production
<!-- nav: Running it -->

There is one more container than there was: `hocuspocus`, beside the backend, the database and Caddy. Browsers reach it through Caddy at `/collaboration`. The backend reaches it by its name on Docker's network. It has no disk of its own, so there is nothing in it to back up.

This chapter is an outline. [DEPLOY.md](DEPLOY.md) has the procedures, and is the page to have open when you do one.

## Four settings

| Setting | Who reads it | What it is |
|---|---|---|
| `HOCUSPOCUS_SECRET` | backend and host | Signs the pages' tokens, and proves the two services to each other. |
| `HOCUSPOCUS_URL` | backend | Where the backend finds the host, to hint that something waits. |
| `HOCUSPOCUS_PUBLIC_URL` | backend, for the pages | The websocket's address, which a page gets with its token. |
| `BACKEND_URL` | host | Where the host finds the backend. |

`HOCUSPOCUS_SECRET` is the only one you choose. If the two services have different values of it, nobody can join a file, and typing travels by way of saves.

## /health: is it keeping up?

The host answers `GET /health` with a page of numbers, and 200 or 503. This decides which:

```snippet
file: hocuspocus/src/documents.ts
from: say(): Health {
to: /** Store everything, for as long as
mark: const isSilent =
mark: const isOwed =
mark: const why =
```

There are four things it may be behind with. Each has a count, and how many seconds the oldest has waited:

| Field | What is waiting | While all is well |
|---|---|---|
| `unstored` | Documents whose latest typing the backend hasn't been given. | Some, for a few seconds, while people type. |
| `unmerged` | Open documents with a write from outside that isn't merged into them. | One, for about a second, after a tutor's or a program's write. |
| `waiting` | Documents that the *backend* says have something waiting. The host asks every 30 seconds. | As above. |
| `incomplete` | Documents that hold an update whose earlier characters never came. | None. |

It is 503 whenever `why` isn't null. There are three reasons:

- **`backend-refuses`.** The backend answered 401: the two secrets differ.
- **`backend-silent`.** The backend hasn't answered since the host started, or not for 90 seconds.
- **`owed`.** One of the four things above has waited for 300 seconds.

**A 503 is a mark, and nothing acts on it.** Docker shows the container as `unhealthy` and doesn't start it again. That is meant: in all three cases the fault is somewhere else, and a restart would throw away the one copy of whatever isn't stored.

The backend's own `/readyz` says nothing of the host. An outside monitor that asks only `/readyz` won't notice that the host is down.

## alert.sh: who gets told

`backend/cli/alert.sh` runs from cron every five minutes, and once a night with `--nightly`. It is silent until you give it a place to write to (`ALERT_WEBHOOK_URL` or `ALERT_COMMAND`) and add the two lines to crontab. **Nothing in the app does this for you.**

Here is what it asks about the host. It warns after two minutes, sooner than `/health` turns 503:

```snippet
file: backend/cli/alert.sh
from: if ! said="$(documents_say)"; then
to: # --- Disks, and backups
mark: late="$(limit ALERT_UNSTORED_SECONDS 120)"
mark: if [ "$oldest" -ge "$late" ]; then
```

The other checks are not about the host: that the site answers over HTTPS, that the backend is ready, free disk space, the newest backup's age, failed requests, and failed tutor answers. The nightly run also reads every version of every file (`scripts/check_history.py`) and looks for every stored blob.

You hear once when something goes wrong, every six hours while it stays so, and once when it is over.

To look for yourself, run `./backend/cli/health.sh`. Besides the host's numbers, it counts people's saves, the host's `merges`, the saves kept beside, and the ones `refused`, with the reasons. **`refused` is the one to look into.** Saves kept beside are ordinary where people type together.

## Updating

```run
git pull
./backend/cli/prod.sh              # the backend and the host
./backend/cli/build-frontend.sh    # the pages, when frontend/ changed
```

The order inside `prod.sh` matters now. The host is replaced *first*, while the old backend still runs, because it stores what is open as it stops. The new one starts and waits for a backend:

```snippet
file: backend/cli/prod.sh
from: # A database that started after the documents' host may be another one
to: # Docker never sets these back
mark: up -d --no-build --no-deps hocuspocus
mark: up -d --no-build app db caddy
```

Requests fail for ten to twenty seconds. What people type meanwhile stays in their pages and is saved after. An answer that the tutor is writing is cut short, so update outside class hours.

The new version counts as good only once the new host has had an answer from the new backend. If it never does, `./backend/cli/prod.sh --previous` goes back to both of the images that ran before ([Going back](DEPLOY.md#going-back)).

**This branch's own first deployment is different.** Its migration drops the tables of the design before this one, and doesn't copy what is in them:

```snippet
file: backend/alembic/versions/0001_documents_a_file_people_type_in_has_its_document.py
from: The tables of rooms go at once
to: Revision ID
```

Files and their histories aren't touched. Read that docstring again if any deployment holds work by the time you merge.

## Restoring a backup

```run
./backend/cli/restore.sh ~/wsfs-aitutor-backups/<the dump>
./backend/cli/prod.sh
```

`restore.sh` stops the host first, then the backend. It dumps the present database, restores the backup beside it, and swaps the two only when the restore is complete. The host has to stop for a reason of its own: it holds in memory what it stored in the database that you are replacing.

Three things to know before you need them:

1. **Ask people to leave their pages open.** A page that was open brings back what the backup lacks ([When things go wrong](#failures) shows how).
2. **One alert is expected** as it starts again. What was waiting when the backup was made waits again, and its age is counted from then.
3. **It isn't perfect.** A file that was first opened after the backup gets another document, and a write that waited when the backup was made can end up in the file twice. [Known limits](#limits) has the list.

The procedure is in [Restoring one](DEPLOY.md#restoring-one), with how to practice it on another machine.

## When it goes wrong

[When something is wrong](DEPLOY.md#when-something-is-wrong) goes from what you see to what to do. For the host, the short version is:

| What you see | What to do |
|---|---|
| The host doesn't answer, and Docker says `running` | Restart it by hand: `./backend/cli/prod-compose.sh restart hocuspocus`. It hangs, and Docker starts again only what has exited. |
| `backend-refuses` | Run `prod.sh`, which starts both with the same secret. |
| `backend-silent` | Look at the backend. The host is only the one that noticed. |
| `unstored` grows | Read the host's log. **Don't restart it while the backend refuses its stores**: pages have most of what it holds, but perhaps not all. |
| `incomplete` | Find out who typed there, and have them open the file in the same browser. DEPLOY.md has the query. |
