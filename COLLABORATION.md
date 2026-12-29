# Collaboration: how people type in one file together

**wsfs has the files, and the documents' host has the typing.** wsfs, the part of
the backend in `backend/wsfs/`, controls the file system and its versions:
creating, renaming, moving and deleting files, what each version says, and
snapshots. The host controls live collaboration and nothing else. A version is what
one client could see at that moment, and the host is one more client of wsfs: it
submits the text it merged, and wsfs decides whether the file says that. wsfs works
without it.

Every text file open in a workspace is a [Yjs](https://yjs.dev) document. While
people have the file open, each browser is connected to the **documents' host**, a
small Node service in [`hocuspocus/`](hocuspocus) built on
[Hocuspocus](https://tiptap.dev/docs/hocuspocus). It merges what they type, sends
it to the others at once with everybody's carets, and hands the document to the
backend to keep. There is one host beside one backend, in development and in a
deployment alike, and nothing to choose.

This page is about who may join, what the host carries, and what people see when
it is away. How the text gets from an editor to the database and to other screens,
and what must stay true of that, is in [SYNCING.md](SYNCING.md).

| | |
|---|---|
| [`hocuspocus/`](hocuspocus/README.md) | the host: what is in it, its settings, its tests |
| `backend/wsfs/host.py` | what the backend tells it, and the tokens that let a browser in |
| `backend/routes/internal_documents.py` | what it asks of the backend |
| `backend/routes/collaboration.py` | `GET /collaboration/token` |
| `frontend/src/lib/workspace/collaboration/` | the browser's connection to it |

## Running it

**In development** `./dev.sh` starts it with the backend, on port 1234. The
frontend's dev server passes the websocket at `/collaboration` on to it
(`frontend/vite.config.ts`). There is nothing to set.

**In a deployment** `prod.sh` starts it beside the backend, and Caddy passes
`/collaboration` on to it. It needs one setting in `backend/.env`,
`HOCUSPOCUS_SECRET`. The backend and the host show it to each other, and it signs
people's tokens. If browsers are to reach the host at another address than the
app's, `HOCUSPOCUS_PUBLIC_URL` says which. [DEPLOY.md](DEPLOY.md) has the rest.

**Run one of it.** With two, people in one file might each be in another copy of
the document, and not see each other type.

**It needs no backup.** It isn't used for versioning, and has no disk of its own.
Its working state is each document's bytes, which it hands to the backend a second
after people stop typing, and every five seconds while they don't. They are in
Postgres with the rest (`wsfs_documents`).

**How it is doing** is at `GET /health`: the documents open, the connections to
them, and how many documents are owed something, each with the seconds that the
oldest has been:

- `unstored`: it says something that the backend wasn't given yet.
- `unmerged`: a write from outside isn't merged into it yet.
- `waiting`: the backend lists it as having something to merge.
- `incomplete`: something was typed in it after characters that the host never got.

`why` is null when all is well. Otherwise it is `backend-refuses` (the two have
different secrets), `backend-silent`, or `owed` (one of the four has lasted five
minutes), and the answer is a 503. `health.sh` shows all of it. `alert.sh` tells
somebody when one of the four goes on for two minutes, or when the backend refuses
the host or is silent ([DEPLOY.md](DEPLOY.md#when-something-is-wrong)).

**There is no size limit on a file that people edit together.** A very large one
costs memory in the host while it is open, and all of it is sent at each store. What
was ever typed and deleted in it is never trimmed from its document.

## Rooms, and who may join one

A room is one file's document, named `{file}-{document}`. A browser that opens a
file asks the backend for a token to that one room, `GET
/collaboration/token?room=`. The backend gives one only to somebody who may open
the workspace the file belongs to (`may_enter` in `routes/collaboration.py`, and
[FILESYSTEMS.md](FILESYSTEMS.md)). The token says who they are, whether they may
type, and until when. The host checks it by itself (`hocuspocus/src/token.ts`), so
a browser can come back while the backend restarts. What somebody who may only
read sends is not taken in, and the backend refuses their saves too.

All of a page's files share one websocket
(`frontend/src/lib/workspace/collaboration/hocuspocus.ts`).

**Access is asked about again and again.**

- A token runs out (`TOKEN_SECONDS` in `backend/wsfs/host.py`: ten minutes), and
  the host closes its connection to that file then. The browser asks for the next
  one at once, and is back in the room if its person may still be there. So nobody
  who may no longer be there stays longer than that, even if the host was never
  told to put them out.
- Somebody whose access changes while they have the workspace open (taken out of
  the course, a guest link turned off, an activity made read-only) is put out of
  all its rooms at the next heartbeat of their file stream, within 15 seconds
  (`stream_events` in `backend/wsfs/main.py`). They come back with a token that
  says what they may do now, or not at all.

## What the host carries

Three things: what people type, what was written into the file from outside, and
where people are.

- **What people type** is merged in the document and handed to the backend. Only
  the text is kept. Anything else that a browser puts in a document (a picture, a
  format, a list of another name) is taken out for everybody (`#tidy` in
  `hocuspocus/src/documents.ts`). Once people pause, the text becomes a version if
  the file says something else. It has no author, and History shows it as "merged
  typing": it was on nobody's screen.
- **What the tutor, a program or a restore wrote** is a version of the file already.
  The host merges it into the document, once, and then everybody's editor shows it
  ([SYNCING.md](SYNCING.md#a-write-from-outside)).
- **Where they are** is passed on and never stored: [below](#who-else-is-in-a-file-carets-and-cursors).

## Typing, in the browser

Five things about typing are easy to break from outside the room code:

- **An editor is watched from the moment it exists.** A text file's editor is
  shown at once, on the file's text, and can be typed in once the file's document
  is here: at once where this computer has it already, or a round trip later.
  What the person types is noticed by `UserEdits`
  (`frontend/src/lib/workspace/edits.ts`), and being noticed is what marks the
  file as typed in and saves it. `Editor.svelte` hands the editor to its watcher
  before it binds it or anybody can type.
- **Ctrl+Z in a shared file takes back this editor's own edits, where they
  are now.** Monaco's own undo holds offsets, and everybody else's edits reach
  the editor off its stack, so once anybody types above the caret it undoes
  the wrong characters. Ctrl+Z, Ctrl+Y and Ctrl+Shift+Z go instead to a
  `Y.UndoManager` that tracks only the editor's own binding
  (`frontend/src/lib/editors/code/undo.ts`). Nobody else's edit, and no tidy or
  settle, is undone by it, and what a tidy took out never comes back by it.
- **A caret stays by the letter its person has just typed.** Two people often
  type at one spot, most of all at the end of a file. A Yjs position is
  by the letter on its right unless told otherwise, so there each person's typing would push the other's
  caret along, and "total = 1" beside "count = 2" would be written
  "tcootuanlt  ==  12": nothing lost, and both lines ruined.
  `EditorBinding` (`frontend/src/lib/editors/code/binding.ts`) keeps a caret by
  the letter on its left, and a selection to what was selected, so typing over
  it takes out nothing that somebody typed at its edges (`places.ts`). The text
  boxes of the other editors do the same (`showText` in
  `frontend/src/lib/documents/text-fields.ts`). One case is left, as in any
  shared editor: press Enter at the end of a line while somebody is still
  typing it, before their last letters have arrived, and their line may be cut
  there, its tail after what you type. Two keys pressed at one spot, neither
  seen by the other yet, have no right order. No letter is lost.
- **An open file comes to say what its editors do, though nobody types.** While
  the host is there it sees to that: what everybody typed is in the file a second
  after they pause. While it is away, each browser with the file open
  looks two to four seconds after the last change, and saves what the backend
  isn't known to have (`RoomStore.look` in `room-store.ts`). That covers a page that died with
  its typing in no save.
- **The file has the last words when a page goes.** What the server has not
  answered for is sent once more as the page goes, in a request that outlives it,
  and is noted in `localStorage`, since IndexedDB can't be relied on by then
  (`rescue` in `frontend/src/lib/wsfs/rescue.ts`). The next page to open the
  workspace in that browser sends it again. It is in the file once, however many of
  these arrive.

## Who else is in a file: carets and cursors

Everybody with a file open sees where the others are in it. In the code editor
that is each other person's caret, and what they have selected, in their color;
the name they gave is beside the caret. On the whiteboard it is their cursor.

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
(see [FILESYSTEMS.md](FILESYSTEMS.md)).

Somebody who closes the file, or whose tab closes, is gone from everybody's
editor at once. A tab that crashes is gone once its presence has not been renewed
for thirty seconds. A page that the browser kept, and that is come back to, puts
its person back. `e2e/browser/code-cursors.mjs` checks carets in two tabs, and the
tests in `presence.ts` the rest.

## When the host is away

It costs people each other's typing as it happens, and their carets. A file opens,
takes what is typed, is saved, and shows what others saved, since all of that is
between the browser and the backend. Joining is tried again until it works, at
least every quarter of a minute or so. The host then takes in what was saved
meanwhile, and each browser brings what it has. Nothing is there twice.

**One thing waits for it: the sight of a write from outside,** in a file that has
been open in an editor. The write itself doesn't wait. The file says it at once, and the
tutor is told that it was written. But an editor that has the file
open shows it only once the host is back and has merged it. What people save in that
file meanwhile is kept, beside the file, and what they typed is in the file with the
write once the host has merged both.

**When the backend is away and the host isn't,** people in one file go on seeing
each other type, until their tokens run out: ten minutes at the most. They are let
in again once the backend answers. The host keeps what it couldn't store, and
tries again. Saves wait in each browser.

**When both are away,** a file that was open goes on taking edits. Each
is on this computer's disk at once (`y-indexeddb`, behind `persist` in
`collaborator.ts`), and is saved when the backend is back. A browser with no disk
to offer costs the copy and nothing else.

A file opened while the backend is away opens from this computer's own copy of its
document, when it has one. When it has none:

- **A file that nobody has opened yet** can be typed in at once, if the page has
  read its text: its document begins with that text, and the browser knows what it
  is called ([SYNCING.md](SYNCING.md#opening-a-file)).
- **Any other code or text file** shows its text, if the page has read it, to be
  read. It can be typed in once its document has come, which is asked for until it
  does.
- **A whiteboard, notebook, deck, beat or settings file** says "Opening…". Its
  editor works on the document's text and on nothing else (`room?.ready` in
  `frontend/src/lib/workspace/FileView.svelte`).

The file's bar tells the person which it is. "Saved, not live" is a file that is
saved and whose room can't be reached; "Not saved yet" is text the server
has not answered for; and "Not all in the file" tells somebody who may only read
that some of what they see was never saved (`frontend/src/lib/workspace/saved.ts`).

If the page goes first, what was typed is saved as it goes, and once more by the
next page to open the workspace on that computer. If the browser is killed, that
page sends the saves that were waiting, and what was typed in the last two
seconds is saved when somebody opens the file there again.

## When the host loses something

It may stop at any moment. What it had not handed over is in the browsers that
have the file open, and every save is in the database with the characters it
brought. As it starts again, a browser that joins brings what the host lacks and
takes what it lacks itself. Everybody's characters are the same ones, so nothing is
said twice, and a deletion comes back as a deletion.

What only the host had is lost with it: typing that no save carried and no open
page still has. A page saves within two seconds, so that is what somebody typed
just before their computer was lost too.

**Stopped in the ordinary way** (`docker stop`, an update), it stores all it has
first, for twenty seconds at most.

## A page left open through an update

Each request a page makes says what its shared documents go through
(`openedUnder` in `frontend/src/lib/api.ts`). The backend answers a page that says
anything but `hocuspocus` 412 to whatever it asks about a file or a room
(`backend/utils/old_pages.py`). Told so, the page takes no more keys, writes what
was typed to this computer's disk, and reloads
(`frontend/src/lib/workspace/old-page.ts`).
