# Collaboration: which service carries the shared documents

Every text file open in a workspace is a [Yjs](https://yjs.dev) document,
and it is in the database. While people have the file open, a **room** named by
the file's id carries what each types to the others as they type, and their
carets. That is all a room is for: a file is opened, saved, and hears what
others saved without it. How the text gets from an editor to the database and to
other screens is in [SYNCING.md](SYNCING.md). Which service holds the rooms is a
setting:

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

The rooms are not moved, because nothing is only in them: each file's Yjs
document is in the database. A browser has it before it joins a room, and brings
the room what it lacks. Those are the same characters as in the old room, and as
in the copies that browsers keep, so nothing is there twice.

On the production host, from the repository's root:

1. **Get the new service ready.** A Y-Sweet store or a Liveblocks project of its
   own. One that was used with this database before will do: what it lacks,
   browsers bring as they open each file. One that this database's files were
   never open in, but older rooms of the same names are, has to be emptied first:
   their characters are others, and each text would be there twice.
2. **Switch the settings** in `backend/.env`: `COLLABORATION`, and what the new
   service needs (see its section below).
3. **Start:** `./backend/cli/prod.sh`.
4. **Try it.** Open a file in two windows: its text appears once, and typing in
   one reaches the other.
5. **Later, delete the old service's rooms.** Nothing reads them any more.

To go back, do the same in the other direction.

**What was typed and not saved** as the backend stopped is in the browser it was
typed in, and is saved when that browser opens the workspace again. Only what
somebody typed in the last second or two before their computer was lost is in
the old room and nowhere else.

**A tab left open through the change** does no harm. Every page tells the
backend, with each request, which service it joined. The backend answers a page
that joined another one 412 to anything about a file or a room
(`backend/utils/old_pages.py`). Told so, the page takes no more keys, writes what
was typed to this computer's disk, and reloads
(`frontend/src/lib/workspace/old-page.ts`).

**In development** it is the same: change `backend/.env`, and run `./dev.sh` again.

## `none`: no service at all

The backend keeps the rooms itself, in memory
(`backend/wsfs/collaboration/local.py`). The browser reads and writes them over
routes on the backend (`/collaboration/rooms`), and one tab in each browser keeps
one more request open for all the rooms it has, `POST /collaboration/rooms/watch`.
The backend answers it as soon as one of those rooms changes, and the tab then
reads that room. Everything works: opening, typing, saving, reloading, history,
running, the tutor. Two people in one file see each other's typing as they would
over a socket, but without cursors. A backend that is started again has no rooms,
and the browsers fill them again.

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
asks for a service. `none` is built for one process: with more than one
(`WEB_CONCURRENCY`) each has rooms of its own, and people whose requests reach
different ones see each other's typing only as it is saved. There are no cursors
either. A service is built for both.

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
  written. Browsers put that back ([below](#when-the-service-loses-something)),
  but it is better not lost.
- **`--max-body-size 100000000`**. It otherwise refuses any update over 2 MB, and
  people in a larger file (the app takes 64 MB) see each other's typing only as
  it is saved.

These files have been tried with the app's backend and browsers on one machine,
over TLS with a certificate of Caddy's own: every browser check that concerns
rooms, and two people typing while Y-Sweet was killed, started again, and given
an empty store. No line was lost or doubled. What has not been tried is a server
elsewhere, with a public certificate.

**Looking after it.** The rooms need no backup: the app's database has the document
of each, and browsers bring back what is missing. To update, change the image's digest here
and in `backend/docker/dev.compose.yml` together, run the browser checks, copy
the folder again and run `docker compose up -d`. While it restarts people go on
typing, and their files go on being saved. Watch the disk: nothing deletes a
room there. When it fills up, stop Y-Sweet, delete the `wsfs-y-sweet_rooms` volume,
and start it again: each room is put back when its file is next opened.

Only the backend holds the server token. A browser gets a client token for one
room, and only if its person may open the workspace that file belongs to
(see `backend/routes/collaboration.py` and [FILESYSTEMS.md](FILESYSTEMS.md)).
Somebody who may only read it gets a `read-only` token. The backend also
refuses their saves, and under `none` their updates.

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

**Check your plan's limits before a class.** Every text file somebody opens is a
room: 50 students who each open ten files are 500. Plans limit how many rooms
are used in a month, and tests count too, so test in a project of its own.

**Plans also limit how many people can be in one room.** In the project this was
tried with it was 20. That matters for a file a whole class opens at once, and
not for students each in their own workspace. Whoever comes after the last place
is taken sees the file, types in it, and has it saved as ever, and sees what the
others type as it is saved, a second or so later. The file's bar says "Saved, not
live", and they are let in when somebody leaves. Look up your plan's number before a
class shares a file.

**What a class asks of it.** Thirty students who all opened the app and a file
within a minute made some five calls each to its API, 47 in the busiest second.
Half had their file live within 1.7 seconds and all within 3.6, and none was
refused.

## When the service loses something

**The database has every file's document; the service only carries it.** A
service that is restarted can come back with a room as it was some seconds ago,
with an empty one, or with none, and it tells nobody. Nobody needs to know:

- **Opening a file asks the service nothing.** The backend answers with the
  file's document (`POST /wsfs/workspaces/{id}/documents/{entry}`), and the
  editor is bound to that. The room is joined afterwards.
- **A browser that joins a room brings it what it lacks,** as every Yjs provider
  does, and takes what it lacks itself. Everybody's copy began as the document in
  the database, with the same identities for the same characters. So a tab that
  slept through the restart brings back the same ones and adds nothing, and a
  deletion comes back as a deletion.
- **A save asks the service nothing either.** It goes into the document, whatever
  the room holds, and every browser that has the workspace open is told what was
  added (the file stream), in the room or not. So somebody who may only read, and
  is alone in a room that came back older, sees what the file says.
- **What a room holds and the document doesn't** was typed and not saved yet. The
  browser that has it saves it, and so does anybody else who may write and has
  the file open.

**Losing the whole store** (a wiped disk, a deleted project) needs nothing done:
start the service again with an empty store.

**One room Y-Sweet can't read** needs nothing done either. A power cut or a full
disk can leave a room's `data.ysweet` cut short, empty, or full of something
else, and Y-Sweet then answers 500 for that room for good. The backend finds out
as it asks for a token for somebody. It looks
three times over two seconds, and only if other rooms can be read meanwhile, it
has the room go on in a new one, named `<the file's id>-<8 characters>`
(`wsfs_room_names`). It logs one line, `y-sweet can't read what it
stored of ...`. Tabs that were open follow by themselves. The damaged file is
left where it is, and nothing reads it any more: delete that folder, and the
empty ones of nearly the same name beside it, whenever you like. Don't put an
old copy of it back.

**While the service is down,** can read no room at all, or says it is asked too
much (429), asking for a token is answered 503 with a line in the log, and no
room is made anew. The browser asks again until the service is back.

**One thing reads a room.** When a program or the tutor is about to change an open
file, the backend asks the service what its room holds (`read_rooms` in
`backend/wsfs/main.py`), so that a classmate's last keys, not saved yet, are not
in the way. It waits a second at most, and goes on without.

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
2. It keeps those ids whole. Y-Sweet reads one into 32 bits, where pycrdt makes
   them of 53, so the backend makes its own of 32 (`open_document` in
   `backend/wsfs/documents.py`).
3. A browser that says it has synced has everything the room held when it joined,
   and the room has what the browser held.
4. A room it does not have reads as empty or as not found, never as some other
   text. Any other failure is an error, never an empty answer.
5. Y-Sweet alone: a room that anybody is in is held in memory, and can be read
   whatever becomes of its file.

It does not rely on the service keeping anything from one day to the next.

## In the browser, whatever the service

Five things about typing hold under every service, and are easy to break from
outside the room code:

- **An editor is watched from the moment it exists.** A text file's editor is
  shown at once, on the file's text, and can be typed in once the file's document
  is here: at once where this computer has it already, or a round trip later.
  What the person types is noticed by `UserEdits`
  (`frontend/src/lib/workspace/edits.ts`), and being noticed is what marks the
  file as typed in and saves it. `Editor.svelte` hands the editor to its watcher
  before it binds it or anybody can type.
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
- **An open file comes to say what its editors do, though nobody types.**
  Whoever makes an edit saves it, and that alone can leave the file short: a page
  may die with its typing in the room and in no save. So when the document and
  the file have both been still for two to four seconds, each browser with the
  file open compares them, and saves what the file lacks (`RoomStore.noteChange`
  in `room-store.ts`). Until they agree, the toolbar says "Saving", then "Not
  saved yet", and not "Synced".
- **The file has the last words when a page goes, not only the room.** What the
  server has not answered for is sent once more as the page goes, in a request
  that outlives it, and is noted in `localStorage`, since IndexedDB can't be
  relied on by then (`rescue` in `frontend/src/lib/wsfs/rescue.ts`). The next
  page to open the workspace in that browser sends it again. It is in the file
  once, however many of these arrive.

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

Losing the service costs people each other's typing as it happens, and their
carets. A file opens, takes what is typed, is saved, and shows what others saved,
since all of that is between the browser and the backend. Joining the room is
tried again until it works (`frontend/src/lib/workspace/collaborator.ts`).

**When the backend is away too,** a file that was open goes on taking edits. Each
is on this computer's disk at once (`y-indexeddb`, behind `persist` in
`collaborator.ts`), and is saved when the backend is back. A browser with no disk
to offer costs the copy and nothing else. A file opened meanwhile opens from this
computer's own copy of its document, when it has one. When it has none:

- **A code or text file** shows its text, if the page has read it, to be read. It
  can be typed in once its document has come, which is asked for until it does.
- **A new file, or one that is empty,** needs no document, and is typed in at once.
- **A whiteboard, notebook, deck, beat or settings file** says "Opening…". Its
  editor works on the document's text and on nothing else (`room?.ready` in
  `frontend/src/lib/workspace/FileView.svelte`).

The file's bar tells the person which it is. "Saved, not live" is a file that is
up to date and whose room can't be reached; "Not saved yet" is text the server
has not answered for (`frontend/src/lib/workspace/saved.ts`).

If the page goes first, what was typed is saved as it goes, and once more by the
next page to open the workspace on that computer. If the browser is killed, that
page sends the saves that were waiting, and what was typed in the last two
seconds is saved when somebody opens the file there again.

## Another Yjs server (Hocuspocus, y-websocket, …)

A service is two small pieces, and three places that name it: `Kind` and
`from_environment` in `backend/wsfs/collaboration/__init__.py`, the token route in
`backend/routes/collaboration.py`, and the `switch` in
`frontend/src/lib/workspace/collaboration/index.ts`. Nothing else in the app knows
which one is in use. The pieces:

- **Backend:** a class with `token(room, user=, writable=)` and
  `document(room) -> bytes`, the `ICollaboration` protocol in
  `backend/wsfs/collaboration/protocol.py`: letting a browser into a room, and
  saying what the room holds. `liveblocks.py`, the shortest, is about 110 lines.
- **Browser:** an `Enter`: a function that joins a document to one room with a
  Yjs provider, sending nothing for somebody who may only read, and says whether
  it is synced. `ysweet.ts` is the shortest.

For [Hocuspocus](https://tiptap.dev/docs/hocuspocus), the backend side needs a
way to read a document outside a websocket. Hocuspocus has no document API of
its own, so that means a small server extension (or a shared database) to
provide one. Without one, `document` may answer that the room is empty: then
only a program's write made in a line somebody else is typing is the worse for it.

Whatever the service, the shared-room tests run against it:
`backend/wsfs/__tests__/lost_rooms.py` (against a stub of the service), and the
contract test in `backend/wsfs/__tests__/collaboration.py`, which can run
against a real server (`Y_SWEET_TEST_CONNECTION_STRING=ys://127.0.0.1:8080`
for Y-Sweet).
