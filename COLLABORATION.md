# Collaboration: which service carries the shared documents

Every text file open in a workspace is a [Yjs](https://yjs.dev) document,
shared through a **room** named by the file's id. Several tabs, several people,
and the server's own edits (the tutor's, a restored version) all go through it.
Which service holds the rooms is a setting:

```sh
# backend/.env
COLLABORATION=none        # or y-sweet, or liveblocks
```

| | `none` (the default) | `y-sweet` | `liveblocks` |
|---|---|---|---|
| Runs | nothing extra | one container | a hosted service |
| Typing reaches others | at once (the backend tells each tab) | at once | at once |
| Cursors on the whiteboard | no | yes | yes |
| For | development, trying it out | self-hosted deployments | hosted deployments |

The backend reads the setting in one place, `backend/wsfs/collaboration/__init__.py`.
The browser asks `GET /collaboration/token` which service is in use, and with
`?room=` for the token one room needs. It then joins with the matching module in
`frontend/src/lib/workspace/collaboration/`.

## Choose before the first file is opened

The database records which rooms have been created (`wsfs_rooms`), but not which
service they were created in. Changing `COLLABORATION` on a database that has
already been used leaves every file opened before the change without a room in
the new service, while the backend believes it has one. Under `none`, after a stack
had run under `y-sweet` on the same database, every save of those files answered
500. The other way round is worse: under `y-sweet`, after `none`, the first session
on such a file couldn't get a token for its room, and most of what was typed in it
was lost. The saved file kept only the last few characters. Later sessions saved
normally.

So keep one setting per database. To try another in development, start from an
empty database: `./dev.sh down`, then remove `backend/docker/.local_db/` (or the
`wsfs-aitutor_ai_tutor_db` volume, with `AI_TUTOR_DB_DATA=ai_tutor_db`). Nothing
here moves a deployment's rooms from one service to another.

## `none`: no service at all

The backend keeps the rooms in its own database, one row each in
`wsfs_local_rooms`. The browser reads and writes them over routes on the
backend (`/collaboration/rooms`), and keeps one more request open for all of
a tab's rooms, `POST /collaboration/rooms/watch`. The backend answers it as
soon as one of those rooms changes, the server's own edits (the tutor's, a
restored version) included, and the tab then reads that room. Everything
works: opening, typing, saving, reloading, history, running, the tutor. Two
people in one file see each other's typing as they would over a socket, but
without cursors.

So when two people type at once, each tab hears the other within a round trip,
well inside the half second a tab waits before saving, and the last save
holds both people's typing, as under `y-sweet` or `liveblocks`.

A tab also reads each room every twenty seconds, in case a change was missed.
If the watch fails, as it does against a backend without that route, the tab
reads every room at once and then every two seconds until the watch answers
again.

**The backend refuses `none` outside development and tests.** With
`ENVIRONMENT=production`, or with `ENVIRONMENT` unset, it stops at startup and
asks for a service. `none` is built for one process: the backend that holds a
tab's watch is the only one that can wake it, so with more than one backend
process (`WEB_CONCURRENCY`) a change made in another reaches the tab only at
its twenty-second read. Every keystroke is also a database transaction that
rewrites the room's whole document under a row lock, and there are no cursors.
A service is built for all three.

## `y-sweet`: self-hosted, open source

[Y-Sweet](https://github.com/jamsocket/y-sweet) is an open-source Yjs server: one
binary or one container, storing documents on disk or in S3.

**In development**, set `COLLABORATION=y-sweet` in `backend/.env` and run
`./dev.sh`. It starts a Y-Sweet container beside the backend (the `y-sweet`
compose profile in `backend/docker/dev.compose.yml`) and points the backend at
it. The browser connects to it directly on `http://localhost:8002`. Set
`Y_SWEET_PORT` if that port is taken; `Y_SWEET_URL_PREFIX` follows it.

**In a deployment**, run Y-Sweet yourself and give the backend its address:

1. Make a server key: `docker run --rm ghcr.io/jamsocket/y-sweet y-sweet gen-auth`.
2. Run the server with that key, a store that persists, and the public address
   browsers will reach it at:

   ```sh
   y-sweet serve /var/lib/y-sweet \
     --host 0.0.0.0 --port 8080 \
     --auth "$Y_SWEET_SERVER_KEY" \
     --url-prefix https://collab.example.edu
   ```

   Put TLS in front of it (Caddy, nginx), so browsers connect with `wss://`.
   `--url-prefix` is how Y-Sweet learns that address: the client tokens it
   issues name it, and the browser connects to whatever they name.
3. Tell the backend, in its `.env`:

   ```sh
   COLLABORATION=y-sweet
   Y_SWEET_CONNECTION_STRING=yss://<server key>@collab.example.edu
   ```

   `ys://` is plain HTTP and `yss://` is HTTPS. The part before `@` is the server
   key, so the backend can create rooms, read them, write to them, and issue
   client tokens. It can also reach Y-Sweet over an internal address
   (`ys://<key>@y-sweet:8080`), while browsers use the public one.

Only the backend holds the server key. A browser gets a client token for one
room, and only if it is subscribed to the workspace that file belongs to (see
`backend/routes/collaboration.py`).

## `liveblocks`: hosted

[Liveblocks](https://liveblocks.io) hosts the rooms. Set
`COLLABORATION=liveblocks` and `LIVEBLOCKS_SECRET_KEY` (a secret key, `sk_...`,
from the Liveblocks dashboard). The backend issues each browser an access token for
one room, with the same rule about who may have one.

## Another Yjs server (Hocuspocus, y-websocket, …)

A service is two small pieces, and nothing else in the app knows which one is in
use:

- **Backend:** a class with `create(room)`, `document(room) -> bytes` and
  `send(room, update)`, the `ICollaboration` protocol in
  `backend/wsfs/collaboration/protocol.py`. The keeper uses it to put a stored
  file's text into a room exactly once, and to read a room back.
  `ysweet.py` is about a hundred lines.
- **Browser:** an `Enter`: a function that joins one room with a Yjs provider
  and reports four things: synced, still holding changes the server has not
  confirmed (`ahead`), a promise for when it no longer is (`handedOver`), and
  a way to hear when that changes (`watch`). `ysweet.ts` is the shortest.

For [Hocuspocus](https://tiptap.dev/docs/hocuspocus), the browser's provider
already reports `unsyncedChanges`, which is `ahead`. The backend side needs a
way to read and write a document outside a websocket. Hocuspocus has no
document API of its own, so that means a small server extension (or a shared
database) to provide one.

Whatever the service, the shared-room tests run against it:
`backend/wsfs/__tests__/keeper.py` (against a stub of the service), and the
contract test in `backend/wsfs/__tests__/collaboration.py`, which can run
against a real server (`Y_SWEET_TEST_CONNECTION_STRING=ys://127.0.0.1:8080`
for Y-Sweet).
