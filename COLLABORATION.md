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
| Others' carets and selections in code | no | yes | yes |
| Others' cursors on the whiteboard | no | yes | yes |
| For | development, trying it out | self-hosted deployments | hosted deployments |

The backend reads the setting in one place, `backend/wsfs/collaboration/__init__.py`.
The browser asks `GET /collaboration/token` which service is in use, and with
`?room=` for the token one room needs. It then joins with the matching module in
`frontend/src/lib/workspace/collaboration/`.

## Changing service

Pick a service before the first file is opened, and keep it. Changing it later
is a planned outage of a few minutes, following the steps below. It is not a
setting to flip on a running deployment, and the backend won't let it be one:
once files have been opened, it refuses to start under another service than
theirs, and says why.

**Why.** Each file's room lives in one service. The database remembers which
rooms it has made (`wsfs_rooms`), but not where. Each browser also keeps its own
copy of every room it has opened, and merges that copy back in when the file
opens again. Change `COLLABORATION` and nothing else, and those three disagree:

- Under `none`, after a stack had run under `y-sweet` on the same database, every
  save of an already-opened file answered 500.
- Under `y-sweet`, after `none`, the first session on such a file couldn't get a
  token for its room. Most of what was typed in it was lost.
- With the rooms cleared by hand, a browser returning with its copy of an old
  room merged it into the new one, and the file said everything twice.

**What moves is the stored files**, each at its latest saved version. Rooms
are not moved: each is made again from its file the first time someone opens it.
History and everything else in the database are untouched.

### The steps

On the production host, from the repository's root, with
`compose` standing for `./backend/cli/prod-compose.sh` (`docker compose` with
production's file, project and settings; see [DEPLOY.md](DEPLOY.md)):

1. **Get the new service ready, and empty.** Use a Y-Sweet store with nothing in
   it, or a Liveblocks project never used with this database. If the new service
   already holds a room for a file (from an earlier time on it), the file's text
   goes into it a second time. Switching back to a service you used before also
   needs a fresh store or project.
2. **Pick a time and tell everyone.** At that time, everyone closes their tabs.
   A tab left open keeps editing the old room until it is reloaded, and its
   saves and other people's overwrite each other.
3. **Stop the backend:** `compose stop app`. The database keeps running.
4. **Back up the database:** `./backend/cli/backup.sh`, which says where it
   put the dump (`~/wsfs-aitutor-backups/` unless `BACKUP_DIR` says otherwise).
5. **Check, with the old settings still in `backend/.env`:**

   ```sh
   compose run --rm --no-deps app python -m wsfs.collaboration.generation check
   ```

   It reads every room from the old service and prints the ids of the files
   whose room holds typing that was never saved, usually from a tab that
   crashed. When there are none it lists no ids and exits 0. The unsaved
   typing in each file it lists is lost at the reset unless the file is opened
   once more first. To keep it, start the backend (`compose start app`), have
   the file's owner (or anyone it is shared with) open it until it shows as
   saved, then stop the backend and check again. To find a file's workspace:
   `SELECT workspace_id FROM wsfs_entries WHERE id = '<id>';`
6. **Reset the rooms:**

   ```sh
   compose run --rm --no-deps app python -m wsfs.collaboration.generation reset
   ```

   This forgets every room (`wsfs_rooms`, and `wsfs_local_rooms` under `none`)
   and starts a new **generation** of rooms, in one transaction. Browsers learn
   the generation when a page loads, and keep copies of the current one's rooms
   only. A copy of an old room is never read again, so it cannot be merged into
   a new one.
7. **Switch the settings** in `backend/.env`: `COLLABORATION`, and what the new
   service needs (see its section below).
8. **Start:** `./backend/cli/prod.sh`. The first start after a reset claims the
   service it is given; the next start under any other is refused until the
   next reset.
9. **Try it.** Open a file in two windows: its text appears once, and typing in
   one reaches the other. Everyone else reloads, or simply opens the app again.
10. **Later, delete the old service's rooms.** Nothing reads them any more. Keep
    them until you're sure you won't go back. Going back (with another reset)
    is safe: a file whose old room is still there is brought to the file's
    text when it's next opened, not added to it.

**To go back soon after,** before much has been saved: stop the backend, restore
the backup
(`compose exec -T db pg_restore --clean --if-exists -U postgres -d postgres < <the dump>`),
put the old settings back, and start. The old rooms and their generation return
together, so browsers' copies of them are good again. Anything saved since the
switch is lost. **To go back later,** follow the steps again in the other
direction. Step 1 still applies: delete the old service's rooms first, or start
in a fresh store or project.

**What is lost.** Only typing that never reached the server: whatever the check
in step 5 listed and you chose not to open, and whatever a browser typed while
offline and still held at the reset. That stays in the browser's old copy,
which is never read again.

**In development** it is simpler to start from an empty database: `./dev.sh
down`, then remove `backend/docker/.local_db/` (or the `wsfs-aitutor_ai_tutor_db`
volume, with `AI_TUTOR_DB_DATA=ai_tutor_db`). The steps above also work, with
`compose` standing for `docker compose -f backend/docker/dev.compose.yml` after
`source backend/cli/instance.sh`.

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
room, and only if its person may open the workspace that file belongs to
(see `backend/routes/collaboration.py` and [FILESYSTEMS.md](FILESYSTEMS.md)).
Somebody who may only read it gets a `read-only` token. The backend also
refuses them the room's stored text and updates.

The rule is checked when a token is issued, not while it is used. Somebody
who loses the workspace (taken out of the course, or let in by a guest link
that was then turned off) is refused the next token and every request to the
backend, but keeps a room they are already connected to until the service
expires its token. The file stream is checked again every heartbeat, and
ends when its person may no longer be in the workspace.

## `liveblocks`: hosted

[Liveblocks](https://liveblocks.io) hosts the rooms. Set
`COLLABORATION=liveblocks` and `LIVEBLOCKS_SECRET_KEY` (a secret key, `sk_...`,
from the Liveblocks dashboard). The backend issues each browser an access token for
one room, with the same rule about who may have one. A reader's token has
`room:read` and presence, and no write.

## In the browser, whatever the service

Two things about typing hold under every service, and are easy to break from
outside the room code:

- **An editor is watched from the moment it exists.** A text file's editor is
  shown at once, on the file's text, while its room is still opening, and is
  bound to the room once it has opened. What the person types is noticed by
  `UserEdits` (`frontend/src/lib/workspace/edits.ts`), and being noticed is
  what marks the file as typed in and stores it. Typing done before the room
  is joined is carried into it when it is (`carryIn` in `room-text.ts`):
  merged with anything that reached the room meanwhile, and never added
  twice. `Editor.svelte` hands the editor to its watcher before it binds it
  or anybody can type. Handed over a second later, as it used to be, typing
  in the first editor on a page went into the room, ran, and was never
  stored: the server kept the old text.
- **Ctrl+Z in a shared file takes back this editor's own edits, where they
  are now.** Monaco's own undo holds offsets, and everybody else's edits reach
  the editor off its stack, so after anybody typed above the caret it undid
  the wrong characters. Ctrl+Z, Ctrl+Y and Ctrl+Shift+Z go instead to a
  `Y.UndoManager` that tracks only the editor's own binding
  (`frontend/src/lib/editors/code/undo.ts`). Nobody else's edit, and no tidy or
  settle, is undone by it, and what a tidy took out never comes back by it.

## Who else is in a file: carets and cursors

Under `y-sweet` and `liveblocks`, everybody with a file open sees where the
others are in it. In the code editor that is each other person's caret, and
what they have selected, in their color; the name they gave is beside the
caret. On the whiteboard it is their cursor. Under `none` there is neither,
since nothing carries them.

They travel in the room's Yjs **awareness**, which the provider keeps and
nothing stores. A code editor (`frontend/src/lib/editors/code/presence.ts`)
puts two fields in it, the ones y-monaco and y-codemirror use. `selection` is
the caret and the selection's start as Yjs relative positions, so a caret
stays by its character whatever anybody types before it. `user` is
`{ name, color }`. The board puts in a field of its own
(`whiteboard/binding.ts`). A person's color comes from their Yjs client id in
the room (`frontend/src/lib/editors/people.ts`), so every member draws them
in the same one, on the board and in its text alike.

**The name is the one the person gave**, not their account's. The call asks
for one before joining, and this browser remembers it
(`frontend/src/lib/call/name.svelte.ts`). Until somebody gives one, their
caret is drawn by its color alone. An email is never sent: it would reach
everybody in the room, a guest included, whom the owner's email is kept from
(see [FILESYSTEMS.md](FILESYSTEMS.md)). It would also pass through the
collaboration service, which is told nothing about who anybody is.

A reconnect brings a new awareness, and the editor follows it without binding
its text again. Somebody who closes the file, or whose tab closes, is gone
from everybody's editor at once, under either service. A tab that crashes
instead is gone once the service notices: under Y-Sweet, within the thirty
seconds an awareness waits. `e2e/browser/code-cursors.mjs` checks this
in two tabs, and the tests in `presence.ts` the rest.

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
  confirmed (`ahead`), a promise for when it no longer is (`waitForHandOver`), and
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
