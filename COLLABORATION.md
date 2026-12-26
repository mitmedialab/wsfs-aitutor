# Collaboration: which service carries the shared documents

Every text file open in a workspace is a [Yjs](https://yjs.dev) document,
shared through a **room** named by the file's id. Several tabs, several people,
and the server's own edits (the tutor's, a restored version) all go through it.
How the text gets from an editor into a room, the database and other screens is
in [SYNCING.md](SYNCING.md). Which service holds the rooms is a setting:

```sh
# backend/.env
COLLABORATION=none        # or y-sweet, or liveblocks
```

| | `none` (the default) | `y-sweet` | `liveblocks` |
|---|---|---|---|
| Runs | nothing extra | one container | a hosted service |
| Typing reaches others | at once (the backend tells each browser) | at once | at once |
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

On the production host, from the repository's root. `compose` below is
`docker compose` with production's file, project and settings (see
[DEPLOY.md](DEPLOY.md)); say so to the shell first:

```sh
compose() { ./backend/cli/prod-compose.sh "$@"; }
```

1. **Get the new service ready, and empty.** Use a Y-Sweet store with nothing in
   it, or a Liveblocks project never used with this database. A room the new
   service already holds for a file, from an earlier time on it, is brought to
   the file's text when the file is next opened, with a line in the log. An
   empty one leaves nothing to go wrong.
2. **Pick a time and tell everyone,** and ask them to close their tabs. A tab
   left open does no harm: when the app is back it reloads by itself, and what
   was typed in it meanwhile is saved ([below](#a-tab-left-open-through-the-change)).
3. **Stop the backend:** `compose stop app`. The database keeps running.
4. **Back up the database:** `./backend/cli/backup.sh`, which says where it
   put the dump (`~/wsfs-aitutor-backups/` unless `BACKUP_DIR` says otherwise).
5. **Check, with the old settings still in `backend/.env`:**

   ```sh
   compose run --rm --no-deps app python -m wsfs.collaboration.generation check
   ```

   It reads every room from the old service, ten at once, and prints the ids of
   the files whose room holds typing that was never saved, usually from a tab
   that crashed. (A tab still open that was typed in after step 3 lists its file
   too. It saves that by itself when the app is back.) When there are none it lists no ids and exits 0. If the
   service is away or says it is asked too much, it waits, for up to two
   minutes. If that isn't enough it says that nothing is known and exits 3:
   run it again. The unsaved
   typing in each file it lists is lost at the reset unless the file is opened
   once more first. To keep it, start the backend (`compose start app`), have
   the file's owner (or anyone it is shared with) open it until it shows as
   saved, then stop the backend and check again. To find a file's workspace:
   `SELECT workspace_id FROM wsfs_entries WHERE id = '<id>';`
6. **Reset the rooms:**

   ```sh
   compose run --rm --no-deps app python -m wsfs.collaboration.generation reset
   ```

   This forgets every room (`wsfs_rooms` and the backend's copies of them,
   `wsfs_room_copies`; `wsfs_local_rooms` too under `none`)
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
   one reaches the other.
10. **Later, delete the old service's rooms.** Nothing reads them any more. Keep
    them until you're sure you won't go back.

**To go back soon after,** before much has been saved: put the old settings
back, restore the backup (`./backend/cli/restore.sh <the dump>`), and start
(`./backend/cli/prod.sh`). The old rooms and their generation return together, so browsers' copies of them are good again. Anything saved since the
switch is lost. **To go back later,** follow the steps again in the other
direction.

**What is lost.** Only typing that is in a room and was never sent to the
backend: whatever the check in step 5 listed and you chose not to open.

**What a browser typed offline** and still held at the reset is sent when it
comes back, as saves. If nobody has written the file since, it is in the file.
If somebody has, it is in the file's history, marked "not accepted", where it
can be read and put back, and a message on the page says so. (Within one
service it would be merged: the browser's copy of the room does that, and a copy
of an old room is never read.)

### A tab left open through the change

Every page tells the backend, with each request, which generation of rooms it
was opened under. The backend answers a page of an earlier one 412 to anything
about a file or a room (`backend/utils/old_pages.py`), so it can neither save
over anybody nor put its old document into a new room. Told so, the page takes
no more keys, writes what was typed to its queue on the disk, and reloads
(`frontend/src/lib/workspace/old-page.ts`); the queue is sent as above.

**Rehearsed** from Liveblocks itself to a Y-Sweet server over TLS, back by the
backup, and back by the steps onto a project that still had the old rooms, with
browsers that held copies of the old rooms, one that had typed
offline, one tab open throughout, and typing in it while the app was stopped.
Every file had its text once in each of them, and nothing in the database but
the rooms had changed. The check read 1,000 rooms from Liveblocks in 18
seconds, and none was refused.

**In development** it is simpler to start from an empty database: `./dev.sh
down`, then remove `backend/docker/.local_db/` (or the `wsfs-aitutor_ai_tutor_db`
volume, with `AI_TUTOR_DB_DATA=ai_tutor_db`). The steps above also work, with
`compose` standing for `docker compose -f backend/docker/dev.compose.yml` after
`source backend/cli/instance.sh`.

## `none`: no service at all

The backend keeps the rooms in its own database, one row each in
`wsfs_local_rooms`. The browser reads and writes them over routes on the
backend (`/collaboration/rooms`), and one tab in each browser keeps one more
request open for all the rooms it has, `POST /collaboration/rooms/watch`. The
backend answers it as soon as one of those rooms changes, the server's own edits
(the tutor's, a restored version) included, and the tab then reads that room. Everything
works: opening, typing, saving, reloading, history, running, the tutor. Two
people in one file see each other's typing as they would over a socket, but
without cursors.

So when two people type at once, each in a browser of their own, each hears the
other within a round trip, well inside the half second a tab waits before saving,
and the last save holds both people's typing, as under `y-sweet` or `liveblocks`.

A second tab of the same browser has no watch of its own, because a browser
keeps only six connections to a server and every tab shares them. It reads its
rooms every two seconds, or every ten while it is hidden, and takes the watch
over when the first tab closes (`frontend/src/lib/workspace/collaboration/local.ts`).

The tab with the watch also reads each room every twenty seconds, in case a
change was missed. If the watch fails, as it does against a backend without that
route, the tab reads every room at once and then every two seconds until the watch answers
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

**In a deployment**, Y-Sweet runs on a server of its own. Everything it needs is
in [`backend/docker/y-sweet-server/`](backend/docker/y-sweet-server/): a compose
file with Y-Sweet and Caddy (for HTTPS), Caddy's settings, and an example
`.env`. That server needs Docker, a DNS name of its own that points at it
(`collab.example.edu` below), and ports 80 and 443 open to browsers and to the
app's host.

1. **Copy the folder there,** and nothing else of the repository.
2. **Make the keys:**

   ```sh
   docker run --rm ghcr.io/jamsocket/y-sweet@sha256:d61ba0fa5671cc522e3f4a4c0f6cafbccbfbe66561a9ddba40041e14a22bcff0 \
     y-sweet gen-auth --json
   ```

   It prints two, which are not interchangeable: Y-Sweet answers 401 to its own
   `private_key`. The `private_key` stays on the Y-Sweet server. The
   `server_token` is for the app.
3. **On the Y-Sweet server,** copy `.env.example` to `.env`, set
   `COLLAB_ADDRESS` and `Y_SWEET_PRIVATE_KEY` in it, `chmod 600 .env`, and start
   both with `docker compose up -d`. Caddy gets the certificate within a minute
   (`docker compose logs caddy`).
4. **Check it from the app's host.** The answer is `{"docId":"try"}`:

   ```sh
   curl -X POST https://collab.example.edu/doc/new \
     -H "Authorization: Bearer <server_token>" \
     -H "Content-Type: application/json" -d '{"docId":"try"}'
   ```

5. **Tell the backend,** in its `.env`. A database that has had files open under
   another service needs [the steps above](#the-steps) as well.

   ```sh
   COLLABORATION=y-sweet
   Y_SWEET_CONNECTION_STRING=yss://<server_token>@collab.example.edu
   Y_SWEET_STORE=
   ```

   `yss://` is HTTPS and `ys://` plain HTTP. `Y_SWEET_STORE` stays empty: it is
   for a Y-Sweet on the app's own host.

The compose file sets four things that matter, for whoever runs Y-Sweet some
other way (checked with 0.9.1):

- **`--url-prefix`**, the public `https://` address. The client tokens Y-Sweet
  issues name it, and the browser connects to whatever they name.
- **`--checkpoint-freq-seconds 1`**. Y-Sweet otherwise writes a room to its store
  every 10 seconds.
- **`stop_signal: SIGINT`** (`KillSignal=SIGINT` in a systemd unit). It writes
  its rooms out when it is stopped, but only for SIGINT. On the SIGTERM that
  `docker stop` and systemd send, it exits at once and loses what it had not
  written. That is put back ([below](#when-the-service-loses-something)), but
  is better not lost.
- **`--max-body-size 100000000`**. It otherwise refuses any update over 2 MB, and
  a larger file (the app takes 64 MB) can't be opened. What a browser hands over
  that is longer than the limit is refused, and reaches the room only by that
  browser's own connection.

These files have been tried with the app's backend and browsers on one machine,
over TLS with a certificate of Caddy's own: every browser check that concerns
rooms, and two people typing while Y-Sweet was killed, started again, and given
an empty store. No line was lost or doubled. What has not been tried is a server
elsewhere, with a public certificate.

**Looking after it.** The rooms need no backup: the app's database keeps a copy
of each and puts back what is missing. To update, change the image's digest here
and in `backend/docker/dev.compose.yml` together, run the browser checks, copy
the folder again and run `docker compose up -d`. While it restarts people go on
typing, and their files go on being saved. Watch the disk: nothing deletes a
room there. When it fills up, stop Y-Sweet, delete the `wsfs-y-sweet_rooms` volume,
and start it again: each room is put back when its file is next opened.

Only the backend holds the server token. A browser gets a client token for one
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

**Check your plan's limits before a class.** Every text file is a room, and the
rooms of the starter files each student is given are made ahead, whether or not
anybody opens them: ten files for each of 50 students are 500 rooms on the first
day. Plans limit how many rooms are used in a month, and tests count too, so
test in a project of its own.

**Plans also limit how many people can be in one room.** In the project this was
tried with it was 20. That matters for a file a whole class opens at once, and
not for students each in their own workspace. Whoever comes after the last place
is taken sees the file, and can type in it; the file's bar says "Not saved yet:
keep this page open". What they type is kept as a draft on the server, and goes
into the file, once, when somebody leaves. Look up your plan's number before a
class shares a file.

**What a class asks of it.** Thirty students who all opened the app and a file
within a minute made some five calls each to its API, 47 in the busiest second.
Half had their file live within 1.7 seconds and all within 3.6, and none was
refused.

## When the service loses something

**The file is what is durable; the service only carries it.** A service that is
restarted can come back with a room as it was some seconds ago, with an empty
one, or with none, and it tells nobody. Whoever opened the file next would be
shown an older text, and it would be stored over the newer one. So nobody joins
a room before the backend has made sure it holds everything its file says.

**On every save,** nothing extra is asked of the service. Five seconds after a
room's last save (and once a minute while people keep saving), the backend reads
the room and keeps its whole Yjs document in its own database, one row a room
(`wsfs_room_copies`). The first copy of a room is taken at once, with its first
save. A room nobody typed in has no copy: its first text is
built the same way each time, so it can be built again.

**On opening a file,** before the browser joins its room, it asks
`POST /wsfs/workspaces/{id}/rooms/{entry}/open`. The backend reads the room and
compares it with the copy and the file (`Keeper.check` in
`backend/wsfs/keeper.py`). This is one read of the room and three small queries
for each file opened, and none for a save. It never goes by what the backend
remembers of the room, unlike the same path without `/open`, which runs after
every save. Asking for a token (`GET /collaboration/token?room=`) checks as
well, for the tabs that reconnect by themselves after Y-Sweet was away. That
alone would not do: Liveblocks' browser client reuses a token it has.

| The room | What happens |
|---|---|
| Holds all the file says | Nothing. Anything more it holds is typing nobody stored, and the browser stores it. |
| Went back, is empty, or is gone | What it lacks is put back from the copy. |
| Can't be read by Y-Sweet, whose file for it is damaged | It goes on in a new room, filled as one that is gone. |
| Lacks text the copy had, and somebody took that text out | Nothing: a deletion is an edit like any other. |
| Lacks text the file has, the copy is older than the file, and the room holds everything the browser that made the last save said its document held | Nothing: the text was in the room, so somebody deleted it after that save. |
| Went back, and the copy is older than the file | Its text is compared with the file's versions, newest first. Text the file has had is brought to what the file says now. Text the file never had is added to it: when in doubt, both are kept. |
| Seems to have gone back, and somebody saved in the last five seconds | The opening waits up to about ten seconds for that person's tab to reconnect with all of it, then goes by the text as above. |
| Is behind a write from outside it | The write is carried in, as always. |

**Before anybody opens a file,** its room is filled ahead, so that the first to
open it doesn't wait for that: a starter file's when a workspace is given it,
and the files' that are added many at once. These wait in one queue for the
whole backend (`backend/wsfs/warming.py`), a few at a time and only while
next to nobody is waiting for an answer, or once they have waited a minute.
Opening a file never waits for the queue: its room is filled there and then.

**While the service is away,** a browser that can still reach the backend goes
on saving the file, and with each save the service has not confirmed it hands
over its document, which the backend adds to its copy. If the backend can't be
reached either, the browser goes on trying, and sends it again when a save that
waited has landed (`RoomStore` in `frontend/src/lib/workspace/room-store.ts`).
Every tab does so once as its connection drops, too, unless the room is as the
backend first filled it: the service may have lost the last changes it
confirmed, and the backend's copy is seconds behind. Whoever opens the file next finds what was typed,
though the tab that typed it is closed.

**Nothing is said twice.** What comes from the copy has the identities the
characters had, so a browser that kept its own copy of the room, or a tab that
slept through the restart, brings back the same characters and adds nothing.
A browser that typed with no connection and was then closed has its typing twice:
in its copy of the room, and as saves it still owes the file (or drafts, if it
had not heard of somebody's last write). On the next visit it
hands the server its copies first (`handOverUnsent` in
`frontend/src/lib/workspace/unsent-rooms.ts`, and `Rooms.open` for each file as it
is opened), and sends the saves after. The other way round, the server would find
the file ahead of its room, bring the room to the file's text in characters of its
own, and the browser's would stand beside them.
There are two exceptions. The first: the service confirms the last words of a room and then
loses them, within five seconds of their being saved and before the backend's
copy, and the tab that typed them is closed by then. The next person to open the file finds those words
(they are in the file), but as new characters. When the browser that typed them
opens the file again, they are there twice, in sight, and the version before is
in the file's history. With Y-Sweet's `--checkpoint-freq-seconds 1` that takes
a stop within a second of the last save. The second: with the service away, a
browser is cut off from the backend too just after a save lands and before its
document does, a fraction of a second later, and is still cut off more than five
seconds later, when somebody opens the file or something outside the room writes
it. (If neither happens, the backend leaves the room to that browser for two
minutes.) The backend then has the text alone and fills the room from it, and
what the browser brings back stands beside that.

The browser does its half in `Room.joinTheWhole`
(`frontend/src/lib/workspace/room.svelte.ts`): a write that lands while a file
is being opened makes it ask and join again before it stores anything, and a
room that stays empty under a file with text is not opened, and never stored.

**Losing the whole store** (a wiped disk, a deleted project) needs nothing done:
start the service again with an empty store, and each room is put back when its
file is next opened. Don't `reset` the rooms for this: a reset forgets the
copies too, and with them whatever was typed and not stored.

**One room Y-Sweet can't read** needs nothing done either. A power cut or a full
disk can leave a room's `data.ysweet` cut short, empty, or full of something
else, and Y-Sweet then answers 500 for that room for good. The backend looks
three times over two seconds, and only if other rooms can be read meanwhile, it
has the room go on in a new one, named `<the file's id>-<8 characters>`
(`other_name` in `wsfs_rooms`). It logs one line, `y-sweet can't read what it
stored of ...`. Tabs that were open follow by themselves. The damaged file is
left where it is, and nothing reads it any more: delete that folder, and the
empty ones of nearly the same name beside it, whenever you like. Don't put an
old copy of it back.

**While the service is down,** can read no room at all, or says it is asked too
much (429), whatever needs it is answered 503 with a line in the log, and no
room is made anew. The browser asks again until the service is back.

**What this relies on from the service**, whichever it is. Y-Sweet is tested on
all of it, by killing it, stopping it and removing its store. Liveblocks was
tried on it by hand in December 2026, with its connections cut and with rooms
deleted there, closed and in use; the test suite uses a stub of it
(`backend/wsfs/__tests__/lost_rooms.py`). The tests of what each service must do
(`backend/wsfs/__tests__/collaboration.py`) run on Liveblocks itself when
`LIVEBLOCKS_TEST_SECRET_KEY`, in `backend/.test.env`, is the key of a project for
testing.

1. It is a Yjs server: it merges updates, and keeps the client ids and clocks of
   the characters in them.
2. What the backend sent is there when the backend next reads the room. It may
   be there under another client id: Y-Sweet reads one into 32 bits, and pycrdt
   makes them of 53. So a copy is always of what was read, never of what was
   sent.
3. A browser that has synced has everything the room held when it joined.
4. A room it does not have reads as empty or as not found, never as some other
   text. Any other failure is an error, never an empty answer.
5. Y-Sweet alone: a room that anybody is in is held in memory, and can be read
   whatever becomes of its file.
6. Y-Sweet alone: it asks a tab for what it lacks before it confirms anything.
   A file closed while the service is away stays connected until all of it is
   confirmed, and leaves then (`collaboration/ysweet.ts`).
7. Liveblocks alone: with every change it sends everybody in the room, whoever
   made it, the hash of its document. A tab's typing is confirmed when that is
   the hash of the tab's own document (`collaboration/liveblocks.ts`). Their
   client works this out too, but only 200 ms after the last change, which is
   too late for a tab that is being closed.

It does not rely on the service keeping anything from one day to the next.
Under `none` the rooms are in the same database as the files, and typing is
committed there before the save that follows it, so a room can't be behind.

## In the browser, whatever the service

Six things about typing hold under every service, and are easy to break from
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
- **A caret stays by the letter its person has just typed.** Two people often
  type at one spot, most of all at the end of a file. A Yjs position is
  by the letter on its right unless told otherwise, so there each person's typing pushed the other's
  caret along, and "total = 1" beside "count = 2" was written
  "tcootuanlt  ==  12". Nothing was lost, and both lines were ruined.
  `EditorBinding` (`frontend/src/lib/editors/code/binding.ts`) keeps a caret by
  the letter on its left, and a selection to what was selected, so typing over
  it takes out nothing that somebody typed at its edges (`places.ts`). The text
  boxes of the other editors do the same (`showText` in
  `frontend/src/lib/documents/text-fields.ts`). One case is left, as in any
  shared editor: press Enter at the end of a line while somebody is still
  typing it, before their last letters have arrived, and their line may be cut
  there, its tail after what you type. Two keys pressed at one spot, neither
  seen by the other yet, have no right order. No letter is lost.

- **An open file comes to say what its room does, though nobody types.**
  Whoever makes an edit stores it, and that alone can leave the file short: a
  laptop that was offline sends the file as it had it, without what was typed
  elsewhere meanwhile, or the service is away and two people's saves take
  turns. The room ends up with everybody's lines and the file with some of
  them. So when the document and the file have both been still for two to four
  seconds, each browser with the file open and the service in reach compares
  them, and stores what the file lacks (`RoomStore.noteChange` in
  `room-store.ts`). It first makes sure that it has everything the file says.
  Until they agree, the toolbar says "Saving", then "Not saved yet", and not
  "Synced".
- **A tab closed without a network keeps the last words too.** Each browser
  keeps a copy of an open file's room in IndexedDB (`collaborator.ts`), which
  has nothing of what was typed just before a page goes. So what the service
  has not confirmed is also put in `localStorage` as the page goes, as a Yjs
  update, and read back when the file is next opened there. It merges once,
  whatever else has it.
- **The file has the last words when a page goes, not only the room.** A save
  that the server has not answered for goes with the page. Browsers differ in
  how far it got: Firefox can say that the page is hidden before it says that
  it goes, and the save made for the first is still being hashed at the second.
  So as the page goes that save is sent again, as the same transaction and in
  a request that outlives the page (`rescue.ts` in `frontend/src/lib/wsfs`).
  The server records it once, however many of the two arrive.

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

## When the service is away

Losing the service costs people each other's typing as it happens, and
nothing anybody typed. What happens depends on whether the file's room was
open by then.

- **A room that was open** goes on taking edits: its document is this
  browser's. Each is on this computer's disk at once (`y-indexeddb`, behind
  `persist` in `frontend/src/lib/workspace/collaborator.ts`), and is sent when
  the connection is back. A browser with no disk to offer costs the copy and
  nothing else.
- **A text file opened meanwhile** shows its text, and its room is asked for
  again every few seconds, up to fifteen, until it opens (`openWhenItCan` in
  `frontend/src/lib/workspace/rooms.ts`), for as long as the file is open.
  What is typed until then is in no room, so it is kept on the timer that
  otherwise saves (half a second after the last key, and at least every two
  while typing goes on): as a note on this computer's disk
  (`frontend/src/lib/wsfs/aside.ts`), and as a draft on the server. It goes
  into the room once, when the room opens, merged with whatever others wrote
  in between (`early-typing.ts`).
- **A whiteboard, notebook, deck, beat or settings file opened meanwhile** says
  "Opening…" until its room opens, which is asked for again in the same way.
  Its editor works on the room's text and on nothing else (`room?.ready` in
  `frontend/src/lib/workspace/FileView.svelte`), so there is nothing to type
  in until then.

The file's bar tells the person which it is. "Saved, not live" is a room
whose connection is away and whose file is up to date; "Not saved yet" is
text the server has not answered for (`frontend/src/lib/workspace/saved.ts`).

If the page goes first, what was typed is written to the file as it goes, on
top of what the file says by then. If the browser is killed, the next page to
open the workspace on that computer does it, and says "Recovered unsaved
work". On another computer it is in the file's history, as a draft.

## Another Yjs server (Hocuspocus, y-websocket, …)

A service is two small pieces, and three places that name it: `Kind` and
`from_environment` in `backend/wsfs/collaboration/__init__.py`, the token route in
`backend/routes/collaboration.py`, and the `switch` in
`frontend/src/lib/workspace/collaboration/index.ts`. Nothing else in the app knows
which one is in use. The pieces:

- **Backend:** a class with `create(room)`, `document(room) -> bytes` and
  `send(room, update)`, the `ICollaboration` protocol in
  `backend/wsfs/collaboration/protocol.py`. The keeper uses it to put a stored
  file's text into a room exactly once, and to read a room back.
  `liveblocks.py`, the shortest, is about 130 lines.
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
